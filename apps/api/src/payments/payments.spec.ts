import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { decimalToMinorUnits, minorUnitsToDecimal } from "./money";
import { PaymentProviderAdapter } from "./payment-providers";
import { pdfDocument } from "./payments.service";

test("currency conversion is exact to two decimal places", () => {
  assert.equal(decimalToMinorUnits("125.40"), 12540);
  assert.equal(decimalToMinorUnits("0.01"), 1);
  assert.equal(minorUnitsToDecimal(12540), "125.40");
  assert.equal(minorUnitsToDecimal(1), "0.01");
});

test("currency conversion rejects unsupported precision and unsafe values", () => {
  assert.throws(() => decimalToMinorUnits("1.001"));
  assert.throws(() => decimalToMinorUnits("-1.00"));
  assert.throws(() => decimalToMinorUnits("0.00"));
  assert.throws(() => decimalToMinorUnits("99999999999.00"));
});

test("Paystack legacy signatures are checked with constant-time safe comparison", () => {
  const prior = process.env.PAYSTACK_SECRET_KEY;
  process.env.PAYSTACK_SECRET_KEY = "test-secret";
  try {
    const rawBody = Buffer.from('{"event":"charge.success"}');
    const signature = createHmac("sha512", "test-secret").update(rawBody).digest("hex");
    const adapter = new PaymentProviderAdapter("PAYSTACK");
    assert.equal(adapter.verifyWebhook({ "x-paystack-signature": signature }, rawBody), true);
    assert.equal(adapter.verifyWebhook({ "x-paystack-signature": "bad" }, rawBody), false);
  } finally {
    if (prior === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = prior;
  }
});

test("Paystack timestamped signatures reject stale deliveries", () => {
  const priorKey = process.env.PAYSTACK_SECRET_KEY;
  const priorHook = process.env.PAYSTACK_WEBHOOK_SECRET;
  process.env.PAYSTACK_SECRET_KEY = "api-secret";
  process.env.PAYSTACK_WEBHOOK_SECRET = "webhook-secret";
  try {
    const rawBody = Buffer.from('{"event":"charge.success"}');
    const timestamp = Math.floor(Date.now() / 1000);
    const digest = createHmac("sha512", "webhook-secret").update(`${timestamp}.`).update(rawBody).digest("hex");
    const adapter = new PaymentProviderAdapter("PAYSTACK");
    assert.equal(adapter.verifyWebhook({ "paystack-signature": `t=${timestamp},v1=key:${digest}` }, rawBody), true);
    assert.equal(adapter.verifyWebhook({ "paystack-signature": `t=${timestamp - 301},v1=key:${digest}` }, rawBody), false);
  } finally {
    if (priorKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = priorKey;
    if (priorHook === undefined) delete process.env.PAYSTACK_WEBHOOK_SECRET;
    else process.env.PAYSTACK_WEBHOOK_SECRET = priorHook;
  }
});

test("PDF output has a valid header, cross-reference table, and safely escaped content", () => {
  const document = pdfDocument(["Quotation (TRM-1)", "Destination: Accra"]);
  const content = document.toString("ascii");
  assert.ok(content.startsWith("%PDF-1.4"));
  assert.ok(content.includes("xref\n0 6\n"));
  assert.ok(content.includes("(Quotation \\(TRM-1\\)) Tj"));
  assert.ok(content.endsWith("%%EOF"));
});
