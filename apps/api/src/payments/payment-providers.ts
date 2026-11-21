import { createHmac, timingSafeEqual } from "node:crypto";
import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { decimalToMinorUnits, minorUnitsToDecimal, normalizedProviderAmount } from "./money";

export type Provider = "PAYSTACK" | "FLUTTERWAVE";
export type ProviderInitialization = { checkoutUrl: string; providerTransactionId?: string };
export type VerifiedPayment = {
  status: "SUCCESSFUL" | "FAILED" | "PROCESSING";
  reference: string;
  transactionId?: string;
  amountMinor: number;
  currency: string;
};
export type WebhookPayment = { eventType: string; reference: string | null; transactionId: string | null; eventKey: string };

export class PaymentProviderAdapter {
  constructor(readonly provider: Provider) {}

  private secret() {
    const name = this.provider === "PAYSTACK" ? "PAYSTACK_SECRET_KEY" : "FLUTTERWAVE_SECRET_KEY";
    const secret = process.env[name]?.trim();
    if (!secret) throw new ServiceUnavailableException(`${this.provider} is not configured.`);
    return secret;
  }

  isConfigured() {
    const name = this.provider === "PAYSTACK" ? "PAYSTACK_SECRET_KEY" : "FLUTTERWAVE_SECRET_KEY";
    return Boolean(process.env[name]?.trim());
  }

  async initialize(input: { email: string; reference: string; amountMinor: number; currency: string; paymentId: string }): Promise<ProviderInitialization> {
    const secret = this.secret();
    const webUrl = (process.env.WEB_PUBLIC_URL ?? "http://localhost:5173").replace(/\/+$/, "");
    const callbackUrl = `${webUrl}/dashboard?payment_ref=${encodeURIComponent(input.reference)}`;
    if (this.provider === "PAYSTACK") {
      const response = await fetch("https://api.paystack.co/transaction/initialize", {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          email: input.email,
          amount: input.amountMinor,
          currency: input.currency,
          reference: input.reference,
          callback_url: callbackUrl,
          channels: ["card", "mobile_money"],
          metadata: { payment_id: input.paymentId },
        }),
        signal: AbortSignal.timeout(12000),
      });
      const payload = await response.json().catch(() => ({})) as { status?: boolean; data?: { authorization_url?: string; reference?: string } };
      if (!response.ok || !payload.status || !payload.data?.authorization_url || payload.data.reference !== input.reference)
        throw new Error("PaystackInitializationFailed");
      return { checkoutUrl: checkoutUrl(this.provider, payload.data.authorization_url) };
    }

    const response = await fetch("https://api.flutterwave.com/v3/payments", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        tx_ref: input.reference,
        amount: minorUnitsToDecimal(input.amountMinor),
        currency: input.currency,
        redirect_url: callbackUrl,
        payment_options: "card, mobilemoneyghana",
        customer: { email: input.email },
        meta: { payment_id: input.paymentId },
      }),
      signal: AbortSignal.timeout(12000),
    });
    const payload = await response.json().catch(() => ({})) as { status?: string; data?: { link?: string; id?: string | number } };
    if (!response.ok || payload.status !== "success" || !payload.data?.link)
      throw new Error("FlutterwaveInitializationFailed");
    return { checkoutUrl: checkoutUrl(this.provider, payload.data.link) };
  }

  async verify(reference: string, providerTransactionId?: string | null): Promise<VerifiedPayment> {
    const secret = this.secret();
    if (this.provider === "PAYSTACK") {
      const response = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
        headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(12000),
      });
      const payload = await response.json().catch(() => ({})) as { status?: boolean; data?: { status?: string; reference?: string; id?: number | string; amount?: number; currency?: string } };
      const data = payload.data;
      if (!response.ok || !payload.status || !data) throw new Error("PaystackVerificationFailed");
      return {
        status: data.status === "success" ? "SUCCESSFUL" : ["failed", "abandoned", "reversed"].includes(data.status ?? "") ? "FAILED" : "PROCESSING",
        reference: data.reference ?? "",
        transactionId: data.id == null ? undefined : String(data.id),
        amountMinor: Number.isSafeInteger(data.amount) ? Number(data.amount) : -1,
        currency: (data.currency ?? "").toUpperCase(),
      };
    }
    if (!providerTransactionId || !/^\d{1,20}$/.test(providerTransactionId)) throw new Error("FlutterwaveTransactionIdMissing");
    const response = await fetch(`https://api.flutterwave.com/v3/transactions/${encodeURIComponent(providerTransactionId)}/verify`, {
      headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(12000),
    });
    const payload = await response.json().catch(() => ({})) as { status?: string; data?: { status?: string; tx_ref?: string; id?: number | string; amount?: string | number; currency?: string } };
    const data = payload.data;
    if (!response.ok || payload.status !== "success" || !data) throw new Error("FlutterwaveVerificationFailed");
    return {
      status: data.status === "successful" ? "SUCCESSFUL" : ["failed", "cancelled"].includes(data.status ?? "") ? "FAILED" : "PROCESSING",
      reference: data.tx_ref ?? "",
      transactionId: data.id == null ? undefined : String(data.id),
      amountMinor: normalizedProviderAmount(data.amount) ?? -1,
      currency: (data.currency ?? "").toUpperCase(),
    };
  }

  verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: Buffer) {
    const getHeader = (key: string) => {
      const value = headers[key];
      return Array.isArray(value) ? value[0] : value;
    };
    if (this.provider === "FLUTTERWAVE") {
      const signature = getHeader("verif-hash");
      const secretHash = process.env.FLUTTERWAVE_WEBHOOK_SECRET?.trim();
      return Boolean(signature && secretHash && safeTextEqual(signature, secretHash));
    }

    const secret = this.secret();
    const modern = getHeader("paystack-signature");
    const legacy = getHeader("x-paystack-signature");
    if (modern) {
      const entries = modern.split(",").map((part) => part.trim().split("=", 2) as [string, string]);
      const timestamp = entries.find(([key]) => key === "t")?.[1];
      const signatures = entries.filter(([key]) => key === "v1").map(([, value]) => value.split(":").at(-1) ?? "");
      const seconds = Number(timestamp);
      if (!Number.isFinite(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return false;
      const signingSecret = process.env.PAYSTACK_WEBHOOK_SECRET?.trim() || secret;
      const digest = createHmac("sha512", signingSecret).update(`${timestamp}.`).update(rawBody).digest("hex");
      return signatures.some((signature) => safeHexEqual(signature, digest));
    }
    if (legacy) return safeHexEqual(legacy, createHmac("sha512", secret).update(rawBody).digest("hex"));
    return false;
  }

  normalizeWebhook(body: any, rawBody: Buffer): WebhookPayment {
    const eventType = String(body?.event ?? body?.event_type ?? "unknown").slice(0, 80);
    const data = body?.data ?? {};
    const reference = this.provider === "PAYSTACK" ? data.reference : data.tx_ref;
    const transactionId = data.id == null ? null : String(data.id);
    const digest = createHmac("sha256", "trueman-webhook-event-v1").update(rawBody).digest("hex");
    return {
      eventType,
      reference: typeof reference === "string" ? reference.slice(0, 128) : null,
      transactionId: transactionId?.slice(0, 128) ?? null,
      eventKey: `${this.provider.toLowerCase()}:${digest}`,
    };
  }
}

function safeTextEqual(value: string, expected: string) {
  const left = Buffer.from(value);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function safeHexEqual(value: string, expected: string) {
  if (!/^[0-9a-f]{128}$/i.test(value)) return false;
  const left = Buffer.from(value, "hex");
  const right = Buffer.from(expected, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function providerFrom(value: string): Provider {
  const provider = value.toUpperCase();
  if (provider !== "PAYSTACK" && provider !== "FLUTTERWAVE") throw new BadRequestException("Unsupported payment provider.");
  return provider;
}

export function providerSupportsCurrency(provider: Provider, currency: string) {
  const twoDecimalCurrencies = new Set(["GHS", "USD", "EUR", "GBP", "NGN", "KES", "ZAR", "CAD", "AUD", "CHF", "CNY"]);
  if (!twoDecimalCurrencies.has(currency.toUpperCase())) return false;
  const configured = (process.env.PAYMENT_SUPPORTED_CURRENCIES ?? "GHS").split(",").map((part) => part.trim().toUpperCase()).filter(Boolean);
  return configured.includes(currency.toUpperCase()) && (provider === "FLUTTERWAVE" || currency.toUpperCase() === "GHS");
}

function checkoutUrl(provider: Provider, value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error("ProviderCheckoutUrlInvalid"); }
  const host = provider === "PAYSTACK" ? "checkout.paystack.com" : "checkout.flutterwave.com";
  if (url.protocol !== "https:" || url.hostname !== host || url.username || url.password || url.port) throw new Error("ProviderCheckoutUrlInvalid");
  return url.toString();
}
