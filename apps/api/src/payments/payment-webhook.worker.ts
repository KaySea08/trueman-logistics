import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { NotificationDeliveryStatus } from "@prisma/client";
import Redis from "ioredis";
import { PrismaService } from "../prisma/prisma.service";
import { PaymentsService } from "./payments.service";
import { REDIS } from "../redis/redis.module";
import { describeWorkerError, PollBackoff } from "../common/worker-resilience";

@Injectable()
export class PaymentWebhookWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentWebhookWorker.name);
  private active = false;
  private timer: NodeJS.Timeout | null = null;
  onModuleInit() { if (process.env.PAYMENT_WORKER_ENABLED !== "true") return; this.active = true; void this.run(); }
  onModuleDestroy() { this.active = false; if (this.timer) clearTimeout(this.timer); }
  private async run() {
    const pollMs = Number(process.env.PAYMENT_WORKER_POLL_MS ?? 1000);
    const backoff = new PollBackoff({ baseMs: pollMs });
    let delayMs = pollMs;
    while (this.active) {
      try {
        const now = new Date();
        await this.redis.set("trueman:health:payment-worker", now.toISOString(), "EX", 30);
        const expired = new Date(now.getTime() - Number(process.env.PAYMENT_WORKER_LEASE_MS ?? 60_000));
        const events = await this.prisma.paymentWebhookEvent.findMany({ where: { OR: [{ status: NotificationDeliveryStatus.QUEUED, availableAt: { lte: now } }, { status: NotificationDeliveryStatus.PROCESSING, OR: [{ lockedAt: null }, { lockedAt: { lte: expired } }] }] }, orderBy: { createdAt: "asc" }, take: 20, select: { id: true } });
        await Promise.all(events.map(({ id }) => this.payments.processWebhookEvent(id)));
        if (backoff.success()) this.logger.log("Payment webhook worker recovered");
        delayMs = pollMs;
        if (events.length) continue;
      } catch (error) {
        delayMs = backoff.failure();
        if (backoff.shouldLog()) this.logger.error(`Payment webhook worker poll failed (${backoff.consecutiveFailures} consecutive, retry in ${delayMs}ms): ${describeWorkerError(error)}`);
      }
      await new Promise<void>((resolve) => { this.timer = setTimeout(() => { this.timer = null; resolve(); }, delayMs); });
    }
  }
  constructor(private readonly prisma: PrismaService, private readonly payments: PaymentsService, @Inject(REDIS) private readonly redis: Redis) {}
}
