import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { NotificationDeliveryStatus, PaymentStatus, Prisma, RefundStatus } from "@prisma/client";
import { AuditService } from "../common/audit.service";
import { PrismaService } from "../prisma/prisma.service";
import { decimalToMinorUnits, minorUnitsToDecimal, normalizedProviderAmount } from "./money";
import { PaymentProviderAdapter, Provider, providerFrom, providerSupportsCurrency } from "./payment-providers";
import { queueCustomerNotification } from "./notification-queue";
import Redis from "ioredis";
import { REDIS } from "../redis/redis.module";

const customerVisiblePaymentStatuses = [PaymentStatus.INITIATED, PaymentStatus.PROCESSING, PaymentStatus.SUCCESSFUL, PaymentStatus.PAID, PaymentStatus.FAILED, PaymentStatus.CANCELLED, PaymentStatus.EXPIRED, PaymentStatus.REFUND_PENDING, PaymentStatus.REFUNDED, PaymentStatus.PARTIALLY_REFUNDED, PaymentStatus.DISPUTED];

@Injectable()
export class PaymentsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, @Inject(REDIS) private readonly redis: Redis) {}

  async start(userId: string, shipmentId: string, providerName: string, idempotencyKey?: string) {
    await this.throttle(userId, "checkout", 5, 600);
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
    const reference = `TRM-${randomUUID().replaceAll("-", "")}`;
    let payment;
    try {
      payment = await this.prisma.$transaction(async (tx) => {
        const paid = await tx.payment.findFirst({ where: { shipmentId, status: { in: [PaymentStatus.SUCCESSFUL, PaymentStatus.PAID] } } });
        if (paid) throw new ConflictException("This shipment has already been paid.");
        const active = await tx.payment.findFirst({ where: { shipmentId, status: { in: [PaymentStatus.INITIATED, PaymentStatus.PENDING, PaymentStatus.PROCESSING] }, expiresAt: { gt: new Date() } } });
        if (active) return active;
        const created = await tx.payment.create({ data: { shipmentId, provider, providerReference: reference, amount, currency, status: PaymentStatus.INITIATED, idempotencyKey, expiresAt: new Date(Date.now() + 30 * 60_000) } });
        await tx.paymentEvent.create({ data: { paymentId: created.id, actorUserId: userId, eventType: "CHECKOUT_CREATED", toStatus: PaymentStatus.INITIATED, reference } });
        return created;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      if (payment.status !== PaymentStatus.INITIATED || payment.providerReference !== reference) return paymentResponse(payment);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") throw new ConflictException("A checkout was started at the same time. Refresh your payment history and try again.");
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const duplicate = await this.prisma.payment.findUnique({ where: { idempotencyKey } });
        if (duplicate?.shipmentId === shipmentId) return paymentResponse(duplicate);
        throw new ConflictException("That idempotency key is already in use.");
      }
      throw error;
    }
    try {
      const initialized = await new PaymentProviderAdapter(provider).initialize({ email: shipment.customer.user.email, reference, amountMinor, currency, paymentId: payment.id });
      const updated = await this.prisma.payment.update({ where: { id: payment.id }, data: { checkoutUrl: initialized.checkoutUrl, providerTransactionId: initialized.providerTransactionId ?? null, status: PaymentStatus.PENDING } });
      await this.prisma.paymentEvent.create({ data: { paymentId: payment.id, actorUserId: userId, eventType: "CHECKOUT_REDIRECT_READY", fromStatus: PaymentStatus.INITIATED, toStatus: PaymentStatus.PENDING, reference } });
      return paymentResponse(updated);
    } catch (error) {
      const definiteFailure = error instanceof ServiceUnavailableException;
      const nextStatus = definiteFailure ? PaymentStatus.FAILED : PaymentStatus.PROCESSING;
      const updated = await this.prisma.$transaction(async (tx) => {
        await tx.payment.updateMany({ where: { id: payment.id, status: PaymentStatus.INITIATED }, data: { status: nextStatus } });
        await tx.paymentEvent.create({ data: { paymentId: payment.id, actorUserId: userId, eventType: definiteFailure ? "CHECKOUT_INITIALIZATION_FAILED" : "CHECKOUT_INITIALIZATION_UNCONFIRMED", fromStatus: PaymentStatus.INITIATED, toStatus: nextStatus, reference, metadata: { errorName: error instanceof Error ? error.name : "UnknownError" } } });
        return tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
      });
      if (definiteFailure) throw error;
      return { ...paymentResponse(updated), message: "Checkout could not be confirmed yet. Check payment history before starting another payment." };
    }
  }

  async listMine(userId: string) {
    const payments = await this.prisma.payment.findMany({ where: { shipment: { customer: { userId } }, status: { in: customerVisiblePaymentStatuses } }, orderBy: { createdAt: "desc" }, take: 50, select: { id: true, provider: true, providerReference: true, amount: true, currency: true, status: true, checkoutUrl: true, expiresAt: true, verifiedAt: true, createdAt: true, shipment: { select: { shipmentNumber: true } }, refunds: { select: { amount: true, status: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 5 } } });
    return payments.map((payment) => ({ ...payment, checkoutUrl: payment.status === PaymentStatus.PENDING && (!payment.expiresAt || payment.expiresAt > new Date()) ? payment.checkoutUrl : null }));
  }

  async verifyForCustomer(userId: string, reference: string, providerTransactionId?: string) {
    await this.throttle(userId, "verify", 20, 60);
    let payment = await this.prisma.payment.findFirst({ where: { providerReference: reference, shipment: { customer: { userId } } } });
    if (!payment) throw new NotFoundException("Payment was not found.");
    if (payment.provider === "FLUTTERWAVE" && providerTransactionId) {
      if (!/^\d{1,20}$/.test(providerTransactionId) || (payment.providerTransactionId && payment.providerTransactionId !== providerTransactionId)) throw new BadRequestException("Invalid provider transaction reference.");
      if (!payment.providerTransactionId) {
        await this.prisma.payment.updateMany({ where: { id: payment.id, providerTransactionId: null }, data: { providerTransactionId } });
        payment = await this.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      }
    }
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
        const shipment = await tx.shipment.findUniqueOrThrow({ where: { id: payment.shipmentId! }, select: { customer: { select: { userId: true, user: { select: { email: true, phone: true, phoneVerifiedAt: true } } } } } });
        const userId = shipment.customer.userId;
        const message = `Payment ${payment.currency} ${payment.amount.toString()} for your shipment was confirmed.`;
        await queueCustomerNotification(tx, { userId, shipmentId: payment.shipmentId, eventKey: `payment:${payment.id}:successful`, templateKey: "PAYMENT_SUCCESSFUL", title: "Payment confirmed", body: message, category: "payment" });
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
    const leaseExpiredBefore = new Date(now.getTime() - Number(process.env.PAYMENT_WORKER_LEASE_MS ?? 60_000));
    const claim = await this.prisma.paymentWebhookEvent.updateMany({ where: { id: eventId, OR: [{ status: NotificationDeliveryStatus.QUEUED, availableAt: { lte: now } }, { status: NotificationDeliveryStatus.PROCESSING, OR: [{ lockedAt: null }, { lockedAt: { lte: leaseExpiredBefore } }] }] }, data: { status: NotificationDeliveryStatus.PROCESSING, lockedAt: now, attempts: { increment: 1 } } });
    if (!claim.count) return;
    try {
      const payment = event.paymentReference ? await this.prisma.payment.findUnique({ where: { providerReference: event.paymentReference } }) : null;
      if (!payment || payment.provider !== event.provider) throw new Error("PaymentReferenceNotFound");
      if (event.provider === "FLUTTERWAVE" && event.providerTransactionId && /^\d{1,20}$/.test(event.providerTransactionId) && !payment.providerTransactionId) {
        await this.prisma.payment.updateMany({ where: { id: payment.id, providerTransactionId: null }, data: { providerTransactionId: event.providerTransactionId } });
      }
      await this.verifyPayment(payment.id, "SIGNED_WEBHOOK");
      await this.prisma.paymentWebhookEvent.update({ where: { id: event.id }, data: { status: NotificationDeliveryStatus.SENT, processedAt: new Date(), lockedAt: null } });
    } catch (error) {
      const attempts = event.attempts + 1;
      const dead = attempts >= 8;
      await this.prisma.paymentWebhookEvent.update({ where: { id: event.id }, data: { status: dead ? NotificationDeliveryStatus.DEAD_LETTER : NotificationDeliveryStatus.QUEUED, lockedAt: null, availableAt: new Date(Date.now() + Math.min(15 * 60_000, 1000 * 2 ** Math.min(attempts, 10))), lastError: (error instanceof Error ? error.name : "UnknownError").slice(0, 120) } });
    }
  }

  async adminList() {
    return this.prisma.payment.findMany({ orderBy: { createdAt: "desc" }, take: 200, select: { id: true, provider: true, providerReference: true, providerTransactionId: true, amount: true, currency: true, status: true, createdAt: true, verifiedAt: true, shipment: { select: { shipmentNumber: true, customer: { select: { displayName: true } } } }, refunds: { select: { id: true, amount: true, status: true, reason: true, createdAt: true, requestedByUserId: true, providerReference: true } } } });
  }

  async integrationsSummary() {
    const currencies = (process.env.PAYMENT_SUPPORTED_CURRENCIES ?? "GHS").split(",").map((value) => value.trim().toUpperCase()).filter(Boolean);
    let paymentWorkerLastSeen: string | null = null;
    let notificationWorkerLastSeen: string | null = null;
    try {
      [paymentWorkerLastSeen, notificationWorkerLastSeen] = await Promise.all([this.redis.get("trueman:health:payment-worker"), this.redis.get("trueman:health:notification-worker")]);
    } catch { /* Redis health will be visible as no recent heartbeat. */ }
    return {
      payments: ["PAYSTACK", "FLUTTERWAVE"].map((provider) => ({
        provider,
        apiCredentialsConfigured: Boolean(process.env[`${provider}_SECRET_KEY`]?.trim()),
        webhookSecretConfigured: Boolean((provider === "PAYSTACK" ? process.env.PAYSTACK_WEBHOOK_SECRET || process.env.PAYSTACK_SECRET_KEY : process.env.FLUTTERWAVE_WEBHOOK_SECRET)?.trim()),
        supportedCurrencies: provider === "PAYSTACK" ? currencies.filter((currency) => currency === "GHS") : currencies,
      })),
      notifications: {
        email: { enabled: Boolean(process.env.RESEND_API_KEY?.trim() || process.env.SMTP_HOST?.trim()), provider: process.env.RESEND_API_KEY?.trim() ? "RESEND" : process.env.SMTP_HOST?.trim() ? "SMTP" : null },
        whatsapp: { enabled: Boolean(process.env.WHATSAPP_ACCESS_TOKEN?.trim() && process.env.WHATSAPP_PHONE_NUMBER_ID?.trim() && process.env.WHATSAPP_API_VERSION?.trim() && process.env.WHATSAPP_ACCOUNT_TEMPLATE?.trim()) },
      },
      workers: { payments: { running: Boolean(paymentWorkerLastSeen), lastSeen: paymentWorkerLastSeen }, notifications: { running: Boolean(notificationWorkerLastSeen), lastSeen: notificationWorkerLastSeen } },
      supportedCurrencies: currencies,
      observedAt: new Date().toISOString(),
    };
  }

  async listReconciliationRuns() {
    return this.prisma.reconciliationRun.findMany({ orderBy: { startedAt: "desc" }, take: 30, include: { items: { orderBy: { createdAt: "desc" }, take: 100 } } });
  }

  async reconcile(actorUserId: string, providerName: string) {
    await this.throttle(actorUserId, "reconcile", 2, 900);
    const provider = providerFrom(providerName);
    if (!new PaymentProviderAdapter(provider).isConfigured()) throw new ServiceUnavailableException(`${provider} is not configured.`);
    const run = await this.prisma.reconciliationRun.create({ data: { provider, startedByUserId: actorUserId } });
    const payments = await this.prisma.payment.findMany({
      where: { provider, providerReference: { not: null }, status: { in: [PaymentStatus.PENDING, PaymentStatus.PROCESSING, PaymentStatus.SUCCESSFUL, PaymentStatus.PAID, PaymentStatus.REFUND_PENDING] } },
      orderBy: { createdAt: "desc" }, take: 200,
    });
    let matched = 0;
    let discrepancies = 0;
    let errorCount = 0;
    for (const payment of payments) {
      const expectedAmount = decimalToMinorUnits(payment.amount);
      try {
        const actual = await new PaymentProviderAdapter(provider).verify(payment.providerReference!, payment.providerTransactionId);
        const exact = actual.reference === payment.providerReference && actual.amountMinor === expectedAmount && actual.currency === payment.currency.toUpperCase();
        const result = exact && (actual.status === "SUCCESSFUL" ? ([PaymentStatus.SUCCESSFUL, PaymentStatus.PAID, PaymentStatus.REFUND_PENDING] as PaymentStatus[]).includes(payment.status) : true) ? "MATCHED" : "DISCREPANCY";
        if (result === "MATCHED") matched += 1; else discrepancies += 1;
        await this.prisma.reconciliationItem.create({ data: { runId: run.id, paymentId: payment.id, result, expectedAmount: payment.amount, providerAmount: actual.amountMinor >= 0 ? minorUnitsToDecimal(actual.amountMinor) : null, expectedCurrency: payment.currency.toUpperCase(), providerCurrency: actual.currency, reference: actual.reference.slice(0, 128) } });
      } catch {
        errorCount += 1;
        await this.prisma.reconciliationItem.create({ data: { runId: run.id, paymentId: payment.id, result: "ERROR", expectedAmount: payment.amount, expectedCurrency: payment.currency.toUpperCase(), reference: payment.providerReference } });
      }
    }
    return this.prisma.reconciliationRun.update({ where: { id: run.id }, data: { status: "COMPLETED", completedAt: new Date(), checked: payments.length, matched, discrepancies, errorCount } });
  }

  async receipt(userId: string, paymentId: string) {
    const payment = await this.prisma.payment.findFirst({ where: { id: paymentId, shipment: { customer: { userId } } }, include: { shipment: { select: { shipmentNumber: true, quote: { select: { quoteNumber: true } } } } } });
    if (!payment) throw new NotFoundException("Payment was not found.");
    if (!([PaymentStatus.SUCCESSFUL, PaymentStatus.PAID, PaymentStatus.REFUNDED, PaymentStatus.PARTIALLY_REFUNDED] as PaymentStatus[]).includes(payment.status)) throw new ConflictException("A receipt is available after payment has been confirmed.");
    return pdfDocument(["Trueman Logistics - Payment receipt", `Payment reference: ${payment.providerReference ?? payment.id}`, `Provider: ${payment.provider}`, `Shipment: ${payment.shipment?.shipmentNumber ?? "Shipment unavailable"}`, `Quotation: ${payment.shipment?.quote?.quoteNumber ?? "Not recorded"}`, `Amount paid: ${payment.currency} ${payment.amount.toFixed(2)}`, `Payment status: ${payment.status}`, `Confirmed: ${payment.verifiedAt?.toISOString() ?? "Verification time unavailable"}`, `Issued: ${new Date().toISOString()}`]);
  }

  async quotationPdf(userId: string, quoteId: string) {
    const quote = await this.prisma.quote.findFirst({ where: { id: quoteId, customer: { userId } }, select: { quoteNumber: true, status: true, mode: true, originCountryCode: true, destinationCountryCode: true, destinationCity: true, currency: true, subtotal: true, handlingFee: true, totalAmount: true, validUntil: true, createdAt: true } });
    if (!quote) throw new NotFoundException("Quotation was not found.");
    return pdfDocument(["Trueman Logistics - Quotation", `Quotation: ${quote.quoteNumber}`, `Status: ${quote.status}`, `Shipping method: ${quote.mode}`, `Origin: ${quote.originCountryCode}`, `Destination: ${quote.destinationCity}, ${quote.destinationCountryCode}`, `Subtotal: ${quote.currency} ${quote.subtotal.toFixed(2)}`, `Handling fee: ${quote.currency} ${quote.handlingFee.toFixed(2)}`, `Total: ${quote.currency} ${quote.totalAmount.toFixed(2)}`, `Valid until: ${quote.validUntil.toISOString()}`, `Issued: ${quote.createdAt.toISOString()}`]);
  }

  async requestRefund(actorUserId: string, paymentId: string, amount: string, reason: string, idempotencyKey: string) {
    await this.throttle(actorUserId, "refund-request", 10, 3600);
    const existing = await this.prisma.refund.findUnique({ where: { idempotencyKey } });
    if (existing) {
      if (existing.paymentId !== paymentId) throw new ConflictException("That idempotency key is already in use.");
      return existing;
    }
    const amountMinor = decimalToMinorUnits(amount);
    let refund;
    try {
      refund = await this.prisma.$transaction(async (tx) => {
        const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: { refunds: true } });
        if (!payment || !([PaymentStatus.SUCCESSFUL, PaymentStatus.PAID, PaymentStatus.PARTIALLY_REFUNDED] as PaymentStatus[]).includes(payment.status)) throw new ConflictException("Only verified payments can be refunded.");
        const alreadyCommitted = payment.refunds.filter((r) => ([RefundStatus.REQUESTED, RefundStatus.APPROVED, RefundStatus.PROCESSING, RefundStatus.SUCCESSFUL] as RefundStatus[]).includes(r.status)).reduce((sum, item) => sum + decimalToMinorUnits(item.amount), 0);
        if (alreadyCommitted + amountMinor > decimalToMinorUnits(payment.amount)) throw new BadRequestException("Refund amount exceeds the remaining payment balance.");
        return tx.refund.create({ data: { paymentId, amount: minorUnitsToDecimal(amountMinor), currency: payment.currency, reason, idempotencyKey, requestedByUserId: actorUserId } });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const duplicate = await this.prisma.refund.findUnique({ where: { idempotencyKey } });
        if (duplicate?.paymentId === paymentId) return duplicate;
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") throw new ConflictException("Another refund request changed the payment balance. Reload and retry.");
      throw error;
    }
    await this.audit.record({ actorUserId, action: "PAYMENT_REFUND_REQUESTED", targetType: "Refund", targetId: refund.id, outcome: "SUCCESS", metadata: { paymentId } });
    return refund;
  }

  async refreshRefundStatus(actorUserId: string, refundId: string) {
    await this.throttle(actorUserId, "refund-refresh", 30, 3600);
    const refund = await this.prisma.refund.findUnique({ where: { id: refundId }, include: { payment: true } });
    if (!refund || !refund.providerReference || !([RefundStatus.PROCESSING, RefundStatus.APPROVED] as RefundStatus[]).includes(refund.status)) throw new ConflictException("Refund is not awaiting provider settlement.");
    const provider = providerFrom(refund.payment.provider);
    const status = await fetchRefundStatus(provider, refund.providerReference);
    if (!status) throw new ServiceUnavailableException("Refund status is temporarily unavailable.");
    const expected = decimalToMinorUnits(refund.amount);
    if (status.amountMinor !== expected) throw new ConflictException("Provider refund amount does not match the requested amount; finance review is required.");
    const nextStatus = status.status === "SUCCESSFUL" ? RefundStatus.SUCCESSFUL : status.status === "FAILED" ? RefundStatus.FAILED : RefundStatus.PROCESSING;
    await this.prisma.$transaction(async (tx) => {
      await tx.refund.update({ where: { id: refund.id }, data: { status: nextStatus, processedAt: nextStatus === RefundStatus.SUCCESSFUL || nextStatus === RefundStatus.FAILED ? new Date() : null } });
      const committed = await tx.refund.findMany({ where: { paymentId: refund.paymentId, status: RefundStatus.SUCCESSFUL }, select: { amount: true } });
      const refundedMinor = committed.reduce((sum, item) => sum + decimalToMinorUnits(item.amount), 0);
      const paymentStatus = refundedMinor >= decimalToMinorUnits(refund.payment.amount) ? PaymentStatus.REFUNDED : refundedMinor > 0 ? PaymentStatus.PARTIALLY_REFUNDED : nextStatus === RefundStatus.FAILED ? PaymentStatus.SUCCESSFUL : PaymentStatus.REFUND_PENDING;
      await tx.payment.update({ where: { id: refund.paymentId }, data: { status: paymentStatus } });
      await tx.paymentEvent.create({ data: { paymentId: refund.paymentId, actorUserId, eventType: `REFUND_${nextStatus}`, fromStatus: refund.payment.status, toStatus: paymentStatus, reference: refund.providerReference, metadata: { refundId: refund.id } } });
    });
    return { id: refund.id, status: nextStatus };
  }

  async approveRefund(actorUserId: string, refundId: string) {
    await this.throttle(actorUserId, "refund-approve", 10, 3600);
    const refund = await this.prisma.refund.findUnique({ where: { id: refundId }, include: { payment: true } });
    if (!refund || refund.status !== RefundStatus.REQUESTED) throw new ConflictException("Refund request is not awaiting approval.");
    if (refund.requestedByUserId === actorUserId) throw new ForbiddenException("A different finance user must approve this refund.");
    if (!refund.payment.providerTransactionId) throw new ConflictException("The provider transaction is not available for refund.");
    const provider = providerFrom(refund.payment.provider);
    const pending = await this.prisma.refund.updateMany({ where: { id: refundId, status: RefundStatus.REQUESTED }, data: { status: RefundStatus.APPROVED, approvedByUserId: actorUserId, approvedAt: new Date() } });
    if (!pending.count) throw new ConflictException("Refund request has already changed.");
    try {
      const ref = await requestProviderRefund(provider, refund.payment.providerTransactionId, decimalToMinorUnits(refund.amount), refund.id);
      await this.prisma.$transaction(async (tx) => {
        await tx.refund.update({ where: { id: refundId }, data: { status: RefundStatus.PROCESSING, providerReference: ref } });
        await tx.payment.update({ where: { id: refund.paymentId }, data: { status: PaymentStatus.REFUND_PENDING } });
        await tx.paymentEvent.create({ data: { paymentId: refund.paymentId, actorUserId, eventType: "REFUND_SUBMITTED_TO_PROVIDER", fromStatus: refund.payment.status, toStatus: PaymentStatus.REFUND_PENDING, reference: ref, metadata: { refundId } } });
      });
      await this.audit.record({ actorUserId, action: "PAYMENT_REFUND_APPROVED", targetType: "Refund", targetId: refundId, outcome: "SUCCESS", metadata: { paymentId: refund.paymentId } });
      return { id: refundId, status: RefundStatus.PROCESSING, message: "Refund submitted to provider; settlement is not yet confirmed." };
    } catch {
      await this.prisma.refund.updateMany({ where: { id: refundId, status: RefundStatus.APPROVED }, data: { status: RefundStatus.PROCESSING } });
      await this.prisma.payment.updateMany({ where: { id: refund.paymentId, status: { not: PaymentStatus.REFUNDED } }, data: { status: PaymentStatus.REFUND_PENDING } });
      throw new ServiceUnavailableException("The refund request could not be confirmed. Finance must check the provider dashboard before retrying.");
    }
  }

  async notificationList(userId: string) {
    const preference = await this.prisma.notificationPreference.findUnique({ where: { userId }, select: { inAppEnabled: true } });
    if (preference?.inAppEnabled === false) return [];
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

  async recordWhatsAppConsent(userId: string, enabled: boolean) {
    if (enabled) {
      const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { phone: true, phoneVerifiedAt: true } });
      if (!user?.phone || !user.phoneVerifiedAt) throw new BadRequestException("Verify a mobile number before opting into WhatsApp updates.");
    }
    return this.prisma.notificationPreference.upsert({ where: { userId }, create: { userId, whatsappEnabled: enabled, whatsappConsentedAt: enabled ? new Date() : null }, update: { whatsappEnabled: enabled, whatsappConsentedAt: enabled ? new Date() : null } });
  }

  private async throttle(userId: string, action: string, limit: number, seconds: number) {
    const actorDigest = createHash("sha256").update(userId).digest("hex");
    try {
      const count = Number(await this.redis.eval("local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]); end; return n", 1, `rl:payments:${action}:${actorDigest}`, String(seconds)));
      if (count > limit) throw new HttpException("Too many payment requests. Please wait and try again.", HttpStatus.TOO_MANY_REQUESTS);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException("Payment protection is temporarily unavailable. Please retry shortly.");
    }
  }
}

function paymentResponse(payment: { id: string; provider: string; providerReference: string | null; amount: Prisma.Decimal; currency: string; status: PaymentStatus; checkoutUrl: string | null; expiresAt: Date | null; verifiedAt: Date | null; createdAt: Date }) {
  return { id: payment.id, provider: payment.provider, reference: payment.providerReference, amount: payment.amount, currency: payment.currency, status: payment.status, checkoutUrl: payment.status === PaymentStatus.PENDING ? payment.checkoutUrl : null, expiresAt: payment.expiresAt, verifiedAt: payment.verifiedAt, createdAt: payment.createdAt };
}

async function requestProviderRefund(provider: Provider, transactionId: string, amountMinor: number, refundId: string) {
  const base = provider === "PAYSTACK" ? "https://api.paystack.co/refund" : `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/refund`;
  const token = process.env[provider === "PAYSTACK" ? "PAYSTACK_SECRET_KEY" : "FLUTTERWAVE_SECRET_KEY"]?.trim();
  if (!token) throw new ServiceUnavailableException("Payment provider is not configured.");
  const body = provider === "PAYSTACK" ? { transaction: transactionId, amount: amountMinor, reference: `TRMREF-${refundId}` } : { amount: minorUnitsToDecimal(amountMinor), comments: `Trueman refund ${refundId}` };
  const response = await fetch(base, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(12000) });
  const payload: any = await response.json().catch(() => ({}));
  const ok = response.ok && (provider === "PAYSTACK" ? payload.status === true : payload.status === "success");
  if (!ok) throw new Error("ProviderRefundRejected");
  return String(payload.data?.id ?? payload.data?.reference ?? transactionId).slice(0, 128);
}

async function fetchRefundStatus(provider: Provider, refundReference: string) {
  const token = process.env[provider === "PAYSTACK" ? "PAYSTACK_SECRET_KEY" : "FLUTTERWAVE_SECRET_KEY"]?.trim();
  if (!token) throw new ServiceUnavailableException("Payment provider is not configured.");
  const url = provider === "PAYSTACK" ? `https://api.paystack.co/refund/${encodeURIComponent(refundReference)}` : `https://api.flutterwave.com/v3/refunds/${encodeURIComponent(refundReference)}`;
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(12_000) });
  const payload: any = await response.json().catch(() => ({}));
  if (!response.ok || (provider === "PAYSTACK" ? payload.status !== true : payload.status !== "success") || !payload.data) throw new Error("ProviderRefundStatusUnavailable");
  const data = payload.data;
  const state = String(data.status ?? "").toLowerCase();
  const amountMinor = provider === "PAYSTACK" ? (Number.isSafeInteger(data.amount) ? Number(data.amount) : -1) : normalizedProviderAmount(data.amount_refunded ?? data.amount) ?? -1;
  return { status: ["processed", "successful", "completed"].includes(state) ? "SUCCESSFUL" : state === "failed" ? "FAILED" : "PROCESSING", amountMinor } as const;
}

export function pdfDocument(lines: string[]) {
  const safe = lines.flatMap((line) => {
    const ascii = line.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7E]/g, "?");
    const words = ascii.split(/\s+/);
    const wrapped: string[] = [];
    let current = "";
    for (const word of words) {
      if (current && `${current} ${word}`.length > 78) { wrapped.push(current); current = word; }
      else current = current ? `${current} ${word}` : word;
    }
    wrapped.push(current);
    return wrapped.map((value) => value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)"));
  });
  const operations = ["BT", "/F1 15 Tf", "50 790 Td", ...safe.flatMap((line, index) => [index === 0 ? `(${line}) Tj` : `0 -30 Td (${line}) Tj`, ...(index === 0 ? ["/F1 11 Tf"] : [])]), "ET"].join("\n");
  const stream = Buffer.from(operations, "ascii");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream.toString("ascii")}\nendstream`,
  ];
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "ascii")];
  const offsets = [0];
  let offset = chunks[0].length;
  objects.forEach((object, index) => {
    offsets.push(offset);
    const chunk = Buffer.from(`${index + 1} 0 obj\n${object}\nendobj\n`, "ascii");
    chunks.push(chunk);
    offset += chunk.length;
  });
  const xrefOffset = offset;
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.slice(1).map((value) => `${String(value).padStart(10, "0")} 00000 n \n`), `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`].join("");
  chunks.push(Buffer.from(xref, "ascii"));
  return Buffer.concat(chunks);
}
