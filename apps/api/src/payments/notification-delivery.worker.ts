import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { NotificationDeliveryStatus } from "@prisma/client";
import Redis from "ioredis";
import { MailService } from "../mail/mail.service";
import { PrismaService } from "../prisma/prisma.service";
import { REDIS } from "../redis/redis.module";
import { describeWorkerError, PollBackoff } from "../common/worker-resilience";

@Injectable()
export class NotificationDeliveryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationDeliveryWorker.name);
  private active = false;
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly prisma: PrismaService, private readonly mail: MailService, @Inject(REDIS) private readonly redis: Redis) {}
  onModuleInit() { if (process.env.NOTIFICATION_WORKER_ENABLED !== "true") return; this.active = true; void this.run(); }
  onModuleDestroy() { this.active = false; if (this.timer) clearTimeout(this.timer); }
  private async run() {
    const pollMs = Number(process.env.NOTIFICATION_WORKER_POLL_MS ?? 1000);
    const backoff = new PollBackoff({ baseMs: pollMs });
    let delayMs = pollMs;
    while (this.active) {
      try {
        const now = new Date();
        await this.redis.set("trueman:health:notification-worker", now.toISOString(), "EX", 30);
        const leaseExpiredBefore = new Date(now.getTime() - Number(process.env.NOTIFICATION_WORKER_LEASE_MS ?? 60_000));
        const events = await this.prisma.notificationDelivery.findMany({
          where: { OR: [{ status: NotificationDeliveryStatus.QUEUED, availableAt: { lte: now } }, { status: NotificationDeliveryStatus.PROCESSING, OR: [{ lockedAt: null }, { lockedAt: { lte: leaseExpiredBefore } }] }] },
          orderBy: { createdAt: "asc" }, take: 20,
          select: { id: true },
        });
        await Promise.all(events.map(({ id }) => this.deliver(id)));
        if (backoff.success()) this.logger.log("Notification worker recovered");
        delayMs = pollMs;
        if (events.length) continue;
      } catch (error) {
        delayMs = backoff.failure();
        if (backoff.shouldLog()) this.logger.error(`Notification worker poll failed (${backoff.consecutiveFailures} consecutive, retry in ${delayMs}ms): ${describeWorkerError(error)}`);
      }
      await new Promise<void>((resolve) => { this.timer = setTimeout(() => { this.timer = null; resolve(); }, delayMs); });
    }
  }
  private async deliver(id: string) {
    const now = new Date();
    const leaseExpiredBefore = new Date(now.getTime() - Number(process.env.NOTIFICATION_WORKER_LEASE_MS ?? 60_000));
    const claimed = await this.prisma.notificationDelivery.updateMany({ where: { id, OR: [{ status: NotificationDeliveryStatus.QUEUED, availableAt: { lte: now } }, { status: NotificationDeliveryStatus.PROCESSING, OR: [{ lockedAt: null }, { lockedAt: { lte: leaseExpiredBefore } }] }] }, data: { status: NotificationDeliveryStatus.PROCESSING, lockedAt: now, attempts: { increment: 1 } } });
    if (!claimed.count) return;
    const delivery = await this.prisma.notificationDelivery.findUnique({ where: { id }, include: { notification: { include: { user: { include: { notificationPreference: true } } } } } });
    try {
      if (!delivery?.notification.user) throw new Error("NotificationUserMissing");
      const { user } = delivery.notification;
      const preference = user.notificationPreference;
      const isPaymentUpdate = delivery.notification.templateKey.startsWith("PAYMENT_");
      if (isPaymentUpdate && preference?.paymentUpdates === false) throw new Error("AccountUpdatesOptedOut");
      if (!isPaymentUpdate && preference?.shipmentUpdates === false) throw new Error("AccountUpdatesOptedOut");
      let providerMessageId: string | null = null;
      if (delivery.channel === "EMAIL") {
        if (preference?.emailEnabled === false) throw new Error("EmailDeliveryOptedOut");
        if (!user.email) throw new Error("EmailAddressMissing");
        providerMessageId = await this.mail.sendAccountNotification(user.email, delivery.notification.title ?? "Trueman Logistics update", delivery.notification.body ?? "You have an account update.", delivery.eventKey);
      } else if (delivery.channel === "WHATSAPP") {
        if (!preference?.whatsappEnabled || !preference.whatsappConsentedAt || !user.phoneVerifiedAt) throw new Error("WhatsAppConsentRequired");
        providerMessageId = await this.sendWhatsApp(user.phone ?? "", delivery.notification.body ?? "You have an account update.");
      } else throw new Error("UnsupportedNotificationChannel");
      await this.prisma.notificationDelivery.update({ where: { id }, data: { status: NotificationDeliveryStatus.SENT, providerMessageId, deliveredAt: new Date(), lockedAt: null, lastError: null } });
    } catch (error) {
      const attempts = delivery?.attempts ?? 1;
      const permanent = error instanceof Error && ["EmailDeliveryOptedOut", "WhatsAppConsentRequired", "AccountUpdatesOptedOut", "EmailAddressMissing", "UnsupportedNotificationChannel"].includes(error.message);
      const deadLetter = permanent || attempts >= 8;
      await this.prisma.notificationDelivery.updateMany({ where: { id, status: NotificationDeliveryStatus.PROCESSING }, data: { status: deadLetter ? NotificationDeliveryStatus.DEAD_LETTER : NotificationDeliveryStatus.QUEUED, availableAt: new Date(Date.now() + Math.min(15 * 60_000, 1000 * 2 ** Math.min(attempts, 10))), lockedAt: null, lastError: (error instanceof Error ? error.name : "UnknownError").slice(0, 120) } });
      if (deadLetter) this.logger.warn(`Notification delivery ${id} moved to dead letter.`);
    }
  }
  private async sendWhatsApp(to: string, body: string) {
    const token = process.env.WHATSAPP_ACCESS_TOKEN?.trim();
    const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
    const apiVersion = process.env.WHATSAPP_API_VERSION?.trim();
    const templateName = process.env.WHATSAPP_ACCOUNT_TEMPLATE?.trim();
    const language = process.env.WHATSAPP_TEMPLATE_LANGUAGE?.trim() ?? "en";
    if (!token || !phoneId || !apiVersion || !templateName) throw new Error("WhatsAppProviderNotConfigured");
    if (!/^v\d+\.\d+$/.test(apiVersion) || !/^\d{5,30}$/.test(phoneId) || !/^\+?[1-9]\d{7,14}$/.test(to)) throw new Error("WhatsAppConfigurationInvalid");
    const response = await fetch(`https://graph.facebook.com/${apiVersion}/${phoneId}/messages`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: to.replace(/^\+/, ""), type: "template", template: { name: templateName, language: { code: language }, components: [{ type: "body", parameters: [{ type: "text", text: body.slice(0, 1024) }] }] } }),
      signal: AbortSignal.timeout(12_000),
    });
    const payload = await response.json().catch(() => ({})) as { messages?: { id?: string }[] };
    if (!response.ok) throw new Error("WhatsAppDeliveryFailed");
    return payload.messages?.[0]?.id ?? null;
  }
}
