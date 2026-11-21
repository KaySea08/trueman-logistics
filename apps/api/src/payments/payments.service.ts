import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { NotificationDeliveryStatus, PaymentStatus, Prisma, RefundStatus } from "@prisma/client";
import { AuditService } from "../common/audit.service";
import { PrismaService } from "../prisma/prisma.service";
import { decimalToMinorUnits, minorUnitsToDecimal } from "./money";
import { PaymentProviderAdapter, Provider, providerFrom, providerSupportsCurrency } from "./payment-providers";

const customerVisiblePaymentStatuses = [PaymentStatus.INITIATED, PaymentStatus.PROCESSING, PaymentStatus.SUCCESSFUL, PaymentStatus.PAID, PaymentStatus.FAILED, PaymentStatus.CANCELLED, PaymentStatus.EXPIRED, PaymentStatus.REFUND_PENDING, PaymentStatus.REFUNDED, PaymentStatus.PARTIALLY_REFUNDED, PaymentStatus.DISPUTED];

@Injectable()
export class PaymentsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async start(userId: string, shipmentId: string, providerName: string, idempotencyKey?: string) {
    const provider = providerFrom(providerName);
    if (!idempotencyKey || !/^[\w.:=-]{8,128}$/.test(idempotencyKey)) throw new BadRequestException("Provide a valid Idempotency-Key header.");
    const existing = await this.prisma.payment.findUnique({ where: { idempotencyKey } });
    if (existing) {
      const owner = existing.shipmentId ? await this.prisma.shipment.findFirst({ where: { id: existing.shipmentId, customer: { userId } }, select: { id: true } }) : null;
      if (!owner) throw new ConflictException("That idempotency key is already in use.");
      return paymentResponse(existing);
    }
    const shipment = await this.prisma.shipment.findFirst({
      where: { id: shipmentId, customer: { userId }, quote: { status: "ACCEPTED" } },
      include: { customer: { include: { user: { select: { email: true } } } }, quote: { select: { status: true, totalAmount: true, currency: true } } },
    });
    if (!shipment || !shipment.quote || !shipment.quotedAmount) throw new NotFoundException("Payable shipment was not found.");
    if (shipment.reviewStatus !== "APPROVED") throw new ConflictException("Payment is available after the shipment request is approved.");
    const amount = shipment.quotedAmount.toString();
    const amountMinor = decimalToMinorUnits(amount);
    const currency = shipment.currency.toUpperCase();
    if (!providerSupportsCurrency(provider, currency)) throw new BadRequestException("This payment provider is not enabled for the shipment currency.");
    if (!shipment.customer.user.email) throw new ConflictException("Add a verified email address before starting payment.");
    const paid = await this.prisma.payment.findFirst({ where: { shipmentId, status: { in: [PaymentStatus.SUCCESSFUL, PaymentStatus.PAID] } } });
    if (paid) throw new ConflictException("This shipment has already been paid.");
    const active = await this.prisma.payment.findFirst({ where: { shipmentId, status: { in: [PaymentStatus.INITIATED, PaymentStatus.PENDING, PaymentStatus.PROCESSING] }, expiresAt: { gt: new Date() } } });
    if (active) return paymentResponse(active);

    const reference = `TRM-${randomUUID().replaceAll("-", "")}`;
    const payment = await this.prisma.payment.create({ data: { shipmentId, provider, providerReference: reference, amount, currency, status: PaymentStatus.INITIATED, idempotencyKey, expiresAt: new Date(Date.now() + 30 * 60_000) } });
    await this.prisma.paymentEvent.create({ data: { paymentId: payment.id, actorUserId: userId, eventType: "CHECKOUT_CREATED", toStatus: PaymentStatus.INITIATED, reference } });
    try {
      const initialized = await new PaymentProviderAdapter(provider).initialize({ email: shipment.customer.user.email, reference, amountMinor, currency, paymentId: payment.id });
      const updated = await this.prisma.payment.update({ where: { id: payment.id }, data: { checkoutUrl: initialized.checkoutUrl, providerTransactionId: initialized.providerTransactionId ?? null, status: PaymentStatus.PENDING } });
      await this.prisma.paymentEvent.create({ data: { paymentId: payment.id, actorUserId: userId, eventType: "CHECKOUT_REDIRECT_READY", fromStatus: PaymentStatus.INITIATED, toStatus: PaymentStatus.PENDING, reference } });
      return paymentResponse(updated);
    } catch (error) {
      await this.prisma.$transaction(async (tx) => {
        await tx.payment.updateMany({ where: { id: payment.id, status: PaymentStatus.INITIATED }, data: { status: PaymentStatus.FAILED } });
        await tx.paymentEvent.create({ data: { paymentId: payment.id, actorUserId: userId, eventType: "CHECKOUT_INITIALIZATION_FAILED", fromStatus: PaymentStatus.INITIATED, toStatus: PaymentStatus.FAILED, reference, metadata: { errorName: error instanceof Error ? error.name : "UnknownError" } } });
      });
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException("The payment provider could not start checkout. Please retry with a new request.");
    }
  }

  async listMine(userId: string) {
    const payments = await this.prisma.payment.findMany({ where: { shipment: { customer: { userId } }, status: { in: customerVisiblePaymentStatuses } }, orderBy: { createdAt: "desc" }, take: 50, select: { id: true, provider: true, providerReference: true, amount: true, currency: true, status: true, checkoutUrl: true, expiresAt: true, verifiedAt: true, createdAt: true, shipment: { select: { shipmentNumber: true } }, refunds: { select: { amount: true, status: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 5 } } });
    return payments.map((payment) => ({ ...payment, checkoutUrl: payment.status === PaymentStatus.PENDING && (!payment.expiresAt || payment.expiresAt > new Date()) ? payment.checkoutUrl : null }));
  }

  async verifyForCustomer(userId: string, reference: string) {
    const payment = await this.prisma.payment.findFirst({ where: { providerReference: reference, shipment: { customer: { userId } } } });
    if (!payment) throw new NotFoundException("Payment was not found.");
    return this.verifyPayment(payment.id, "CUSTOMER_VERIFICATION", userId);
  }

  async webhook(providerName: string, headers: Record<string, string | string[] | undefined>, rawBody: Buffer, body: unknown) {
    const provider = providerFrom(providerName);
    if (!rawBody?.length || rawBody.length > 256 * 1024) throw new BadRequestException("Invalid webhook body.");
    const adapter = new PaymentProviderAdapter(provider);
    if (!adapter.verifyWebhook(headers, rawBody)) throw new ForbiddenException("Webhook signature verification failed.");
    const normalized = adapter.normalizeWebhook(body, rawBody);
    const payloadDigest = createHash("sha256").update(rawBody).digest("hex");
    await this.prisma.paymentWebhookEvent.upsert({ where: { eventKey: normalized.eventKey }, create: { provider, eventKey: normalized.eventKey, eventType: normalized.eventType, paymentReference: normalized.reference, providerTransactionId: normalized.transactionId, payloadDigest }, update: {} });
    return { accepted: true };
  }

  async verifyPayment(paymentId: string, eventType: string, actorUserId?: string) {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment?.providerReference) throw new NotFoundException("Payment was not found.");
    if (([PaymentStatus.REFUNDED, PaymentStatus.PARTIALLY_REFUNDED, PaymentStatus.DISPUTED] as PaymentStatus[]).includes(payment.status)) return paymentResponse(payment);
    let verified;
    try {
      verified = await new PaymentProviderAdapter(providerFrom(payment.provider)).verify(payment.providerReference, payment.providerTransactionId);
    } catch {
      throw new ServiceUnavailableException("Payment verification is temporarily unavailable.");
    }
    const expectedAmount = decimalToMinorUnits(payment.amount);
    const exactMatch = verified.reference === payment.providerReference && verified.amountMinor === expectedAmount && verified.currency === payment.currency.toUpperCase();
    let nextStatus = payment.status;
    if (!exactMatch) nextStatus = PaymentStatus.DISPUTED;
    else if (verified.status === "SUCCESSFUL") nextStatus = PaymentStatus.SUCCESSFUL;
    else if (verified.status === "FAILED") nextStatus = PaymentStatus.FAILED;
    else nextStatus = PaymentStatus.PROCESSING;
    if (payment.status === PaymentStatus.SUCCESSFUL || payment.status === PaymentStatus.PAID) {
      if (nextStatus !== PaymentStatus.SUCCESSFUL) nextStatus = PaymentStatus.DISPUTED;
    }
    const result = await this.prisma.$transaction(async (tx) => {
      const update = await tx.payment.updateMany({ where: { id: payment.id, status: payment.status }, data: { status: nextStatus, providerTransactionId: verified.transactionId ?? payment.providerTransactionId, verifiedAt: exactMatch && verified.status === "SUCCESSFUL" ? new Date() : payment.verifiedAt } });
      if (!update.count) return tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
      await tx.paymentEvent.create({ data: { paymentId: payment.id, actorUserId, eventType: exactMatch ? eventType : "PROVIDER_AMOUNT_OR_REFERENCE_MISMATCH", fromStatus: payment.status, toStatus: nextStatus, reference: payment.providerReference, metadata: { expectedAmountMinor: expectedAmount, actualAmountMinor: verified.amountMinor, expectedCurrency: payment.currency.toUpperCase(), actualCurrency: verified.currency, providerStatus: verified.status } } });
      if (nextStatus === PaymentStatus.SUCCESSFUL) {
        await tx.notification.upsert({ where: { eventKey: `payment:${payment.id}:successful` }, create: { userId: (await tx.shipment.findUniqueOrThrow({ where: { id: payment.shipmentId! }, select: { customer: { select: { userId: true } } } })).customer.userId, shipmentId: payment.shipmentId, eventKey: `payment:${payment.id}:successful`, channel: "IN_APP", destinationDigest: "IN_APP", templateKey: "PAYMENT_SUCCESSFUL", title: "Payment confirmed", body: `Payment ${payment.currency} ${payment.amount.toString()} for your shipment was confirmed.`, status: "SENT" }, update: {} });
      }
      return tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
    });
    if (nextStatus === PaymentStatus.DISPUTED) await this.audit.record({ actorUserId, action: "PAYMENT_VERIFICATION_MISMATCH", targetType: "Payment", targetId: payment.id, outcome: "DENIED", metadata: { provider: payment.provider } });
    return paymentResponse(result);
  }

  async processWebhookEvent(eventId: string) {
    const event = await this.prisma.paymentWebhookEvent.findUnique({ where: { id: eventId } });
    if (!event) return;
    const now = new Date();
    const claim = await this.prisma.paymentWebhookEvent.updateMany({ where: { id: eventId, status: NotificationDeliveryStatus.QUEUED, availableAt: { lte: now } }, data: { status: NotificationDeliveryStatus.PROCESSING, lockedAt: now, attempts: { increment: 1 } } });
    if (!claim.count) return;
    try {
      const payment = event.paymentReference ? await this.prisma.payment.findUnique({ where: { providerReference: event.paymentReference } }) : null;
      if (!payment || payment.provider !== event.provider) throw new Error("PaymentReferenceNotFound");
      await this.verifyPayment(payment.id, "SIGNED_WEBHOOK");
      await this.prisma.paymentWebhookEvent.update({ where: { id: event.id }, data: { status: NotificationDeliveryStatus.SENT, processedAt: new Date(), lockedAt: null } });
    } catch (error) {
      const attempts = event.attempts + 1;
      const dead = attempts >= 8;
      await this.prisma.paymentWebhookEvent.update({ where: { id: event.id }, data: { status: dead ? NotificationDeliveryStatus.DEAD_LETTER : NotificationDeliveryStatus.QUEUED, lockedAt: null, availableAt: new Date(Date.now() + Math.min(15 * 60_000, 1000 * 2 ** Math.min(attempts, 10))), lastError: (error instanceof Error ? error.name : "UnknownError").slice(0, 120) } });
    }
  }

  async adminList() {
    return this.prisma.payment.findMany({ orderBy: { createdAt: "desc" }, take: 200, select: { id: true, provider: true, providerReference: true, providerTransactionId: true, amount: true, currency: true, status: true, createdAt: true, verifiedAt: true, shipment: { select: { shipmentNumber: true, customer: { select: { displayName: true, user: { select: { email: true } } } } } }, refunds: { select: { id: true, amount: true, status: true, reason: true, createdAt: true } } } });
  }

  async requestRefund(actorUserId: string, paymentId: string, amount: string, reason: string, idempotencyKey: string) {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId }, include: { refunds: true } });
    if (!payment || !([PaymentStatus.SUCCESSFUL, PaymentStatus.PAID, PaymentStatus.PARTIALLY_REFUNDED] as PaymentStatus[]).includes(payment.status)) throw new ConflictException("Only verified payments can be refunded.");
    const amountMinor = decimalToMinorUnits(amount);
    const alreadyCommitted = payment.refunds.filter((r) => ([RefundStatus.REQUESTED, RefundStatus.APPROVED, RefundStatus.PROCESSING, RefundStatus.SUCCESSFUL] as RefundStatus[]).includes(r.status)).reduce((sum, refund) => sum + decimalToMinorUnits(refund.amount), 0);
    if (alreadyCommitted + amountMinor > decimalToMinorUnits(payment.amount)) throw new BadRequestException("Refund amount exceeds the remaining payment balance.");
    const refund = await this.prisma.refund.create({ data: { paymentId, amount: minorUnitsToDecimal(amountMinor), currency: payment.currency, reason, idempotencyKey, requestedByUserId: actorUserId } });
    await this.audit.record({ actorUserId, action: "PAYMENT_REFUND_REQUESTED", targetType: "Refund", targetId: refund.id, outcome: "SUCCESS", metadata: { paymentId } });
    return refund;
  }

  async approveRefund(actorUserId: string, refundId: string) {
    const refund = await this.prisma.refund.findUnique({ where: { id: refundId }, include: { payment: true } });
    if (!refund || refund.status !== RefundStatus.REQUESTED) throw new ConflictException("Refund request is not awaiting approval.");
    if (refund.requestedByUserId === actorUserId) throw new ForbiddenException("A different finance user must approve this refund.");
    if (!refund.payment.providerTransactionId) throw new ConflictException("The provider transaction is not available for refund.");
    const provider = providerFrom(refund.payment.provider);
    const pending = await this.prisma.refund.updateMany({ where: { id: refundId, status: RefundStatus.REQUESTED }, data: { status: RefundStatus.APPROVED, approvedByUserId: actorUserId, approvedAt: new Date() } });
    if (!pending.count) throw new ConflictException("Refund request has already changed.");
    try {
      const ref = await requestProviderRefund(provider, refund.payment.providerTransactionId, decimalToMinorUnits(refund.amount));
      await this.prisma.$transaction(async (tx) => {
        await tx.refund.update({ where: { id: refundId }, data: { status: RefundStatus.PROCESSING, providerReference: ref } });
        await tx.payment.update({ where: { id: refund.paymentId }, data: { status: PaymentStatus.REFUND_PENDING } });
        await tx.paymentEvent.create({ data: { paymentId: refund.paymentId, actorUserId, eventType: "REFUND_SUBMITTED_TO_PROVIDER", fromStatus: refund.payment.status, toStatus: PaymentStatus.REFUND_PENDING, reference: ref, metadata: { refundId } } });
      });
      await this.audit.record({ actorUserId, action: "PAYMENT_REFUND_APPROVED", targetType: "Refund", targetId: refundId, outcome: "SUCCESS", metadata: { paymentId: refund.paymentId } });
      return { id: refundId, status: RefundStatus.PROCESSING, message: "Refund submitted to provider; settlement is not yet confirmed." };
    } catch {
      await this.prisma.refund.updateMany({ where: { id: refundId, status: RefundStatus.APPROVED }, data: { status: RefundStatus.FAILED } });
      throw new ServiceUnavailableException("The provider could not accept the refund. Review provider status before retrying.");
    }
  }

  async notificationList(userId: string) {
    return this.prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 100, select: { id: true, title: true, body: true, readAt: true, createdAt: true, shipment: { select: { shipmentNumber: true } } } });
  }

  async markNotificationRead(userId: string, id: string) {
    const result = await this.prisma.notification.updateMany({ where: { id, userId }, data: { readAt: new Date() } });
    if (!result.count) throw new NotFoundException("Notification was not found.");
    return { updated: true };
  }

  async preferences(userId: string) {
    return this.prisma.notificationPreference.upsert({ where: { userId }, create: { userId }, update: {}, select: { emailEnabled: true, whatsappEnabled: true, inAppEnabled: true, shipmentUpdates: true, paymentUpdates: true, serviceAnnouncements: true, whatsappConsentedAt: true, updatedAt: true } });
  }

  async updatePreferences(userId: string, input: { emailEnabled?: boolean; whatsappEnabled?: boolean; inAppEnabled?: boolean; shipmentUpdates?: boolean; paymentUpdates?: boolean; serviceAnnouncements?: boolean }) {
    const existing = await this.prisma.notificationPreference.findUnique({ where: { userId } });
    if (input.whatsappEnabled && !existing?.whatsappConsentedAt) throw new BadRequestException("WhatsApp delivery requires explicit opt-in consent.");
    return this.prisma.notificationPreference.upsert({ where: { userId }, create: { userId, ...input }, update: input });
  }
}

function paymentResponse(payment: { id: string; provider: string; providerReference: string | null; amount: Prisma.Decimal; currency: string; status: PaymentStatus; checkoutUrl: string | null; expiresAt: Date | null; verifiedAt: Date | null; createdAt: Date }) {
  return { id: payment.id, provider: payment.provider, reference: payment.providerReference, amount: payment.amount, currency: payment.currency, status: payment.status, checkoutUrl: payment.status === PaymentStatus.PENDING ? payment.checkoutUrl : null, expiresAt: payment.expiresAt, verifiedAt: payment.verifiedAt, createdAt: payment.createdAt };
}

async function requestProviderRefund(provider: Provider, transactionId: string, amountMinor: number) {
  const base = provider === "PAYSTACK" ? "https://api.paystack.co/refund" : `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/refund`;
  const token = process.env[provider === "PAYSTACK" ? "PAYSTACK_SECRET_KEY" : "FLUTTERWAVE_SECRET_KEY"]?.trim();
  if (!token) throw new ServiceUnavailableException("Payment provider is not configured.");
  const body = provider === "PAYSTACK" ? { transaction: transactionId, amount: amountMinor } : { amount: minorUnitsToDecimal(amountMinor) };
  const response = await fetch(base, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(12000) });
  const payload: any = await response.json().catch(() => ({}));
  const ok = response.ok && (provider === "PAYSTACK" ? payload.status === true : payload.status === "success");
  if (!ok) throw new Error("ProviderRefundRejected");
  return String(payload.data?.id ?? payload.data?.reference ?? transactionId).slice(0, 128);
}
