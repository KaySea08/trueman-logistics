import { FormEvent, useCallback, useEffect, useState } from "react";
import { AlertTriangle, ArrowUpRight, CheckCircle2, CircleDashed, CreditCard, RefreshCw, RotateCw } from "lucide-react";
import { apiFetch } from "../api/client";

type Provider = "PAYSTACK" | "FLUTTERWAVE";
type IntegrationSummary = {
  payments: { provider: Provider; apiCredentialsConfigured: boolean; webhookSecretConfigured: boolean; supportedCurrencies: string[] }[];
  notifications: { email: { enabled: boolean; provider: string | null }; whatsapp: { enabled: boolean } };
  workers: { payments: { running: boolean; lastSeen: string | null }; notifications: { running: boolean; lastSeen: string | null } };
  supportedCurrencies: string[];
  observedAt: string;
};
type PaymentRow = {
  id: string; provider: string; providerReference: string | null; amount: string; currency: string; status: string;
  createdAt: string; verifiedAt: string | null; shipment: { shipmentNumber: string; customer: { displayName: string } } | null;
  refunds: { id: string; amount: string; status: string; reason: string; createdAt: string; requestedByUserId: string; providerReference: string | null }[];
};
type ReconciliationRun = { id: string; provider: string; status: string; startedAt: string; completedAt: string | null; checked: number; matched: number; discrepancies: number; errorCount: number };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(path, init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof body.message === "string" ? body.message : "The finance data could not be loaded.");
  return body as T;
}

function human(value: string) { return value.replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (letter: string) => letter.toUpperCase()); }
function date(value: string) { return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value)); }

export default function AdminFinance({ canManage }: { canManage: boolean }) {
  const [integrations, setIntegrations] = useState<IntegrationSummary | null>(null);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [runs, setRuns] = useState<ReconciliationRun[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [currentUserId, setCurrentUserId] = useState("");
  const [refundPayment, setRefundPayment] = useState<PaymentRow | null>(null);
  const [refundAmount, setRefundAmount] = useState("");
  const [refundReason, setRefundReason] = useState("");
  const [refundKey, setRefundKey] = useState("");

  const load = useCallback(async () => {
    setBusy(true); setError("");
    try {
      const [summary, paymentRows, reconciliationRuns] = await Promise.all([
        request<IntegrationSummary>("/admin/finance/integrations"),
        request<PaymentRow[]>("/admin/finance/payments"),
        request<ReconciliationRun[]>("/admin/finance/reconciliations"),
      ]);
      setIntegrations(summary); setPayments(paymentRows); setRuns(reconciliationRuns);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Finance data could not be loaded."); }
    finally { setBusy(false); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => { void request<{ id: string }>("/auth/me").then((user) => setCurrentUserId(user.id)).catch(() => undefined); }, []);

  async function reconcile(provider: Provider) {
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await request<ReconciliationRun>(`/admin/finance/reconciliations/${provider.toLowerCase()}/run`, { method: "POST" });
      setNotice(`${provider} reconciliation finished: ${result.matched} matched, ${result.discrepancies} discrepancies, ${result.errorCount} errors.`);
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Reconciliation could not start."); }
    finally { setBusy(false); }
  }

  async function submitRefund(event: FormEvent) {
    event.preventDefault();
    if (!refundPayment) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await request("/admin/finance/refunds", { method: "POST", body: JSON.stringify({ paymentId: refundPayment.id, amount: refundAmount, reason: refundReason, idempotencyKey: refundKey }) });
      setNotice("Refund request recorded. A different finance user must approve it.");
      setRefundPayment(null); setRefundAmount(""); setRefundReason(""); setRefundKey("");
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Refund request could not be recorded."); }
    finally { setBusy(false); }
  }

  async function refundAction(id: string, action: "approve" | "refresh") {
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await request<{ status: string; message?: string }>(`/admin/finance/refunds/${encodeURIComponent(id)}/${action}`, { method: "POST" });
      setNotice(result.message ?? `Refund status is now ${human(result.status)}.`);
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Refund action could not be completed."); }
    finally { setBusy(false); }
  }

  return <div className="admin-finance-workspace">
    <div className="admin-panel admin-finance-overview">
      <div className="admin-panel-heading">
        <div><h2>Payment integrations</h2><p>Configuration status from the running API. Secret values are never displayed.</p></div>
        <button className="admin-refresh" type="button" disabled={busy} onClick={() => void load()}><RefreshCw size={15} className={busy ? "spin" : ""} /> Refresh</button>
      </div>
      {error && <p className="admin-banner-error" role="alert"><AlertTriangle size={16} />{error}</p>}
      {notice && <p className="admin-finance-notice" role="status"><CheckCircle2 size={16} />{notice}</p>}
      {integrations && <>
        <div className="admin-integration-grid">
          {integrations.payments.map((item) => <article className="admin-integration-item" key={item.provider}>
            <div className="admin-integration-title"><span className="admin-integration-icon"><CreditCard size={17} /></span><h3>{human(item.provider)}</h3></div>
            <dl>
              <div><dt>API credentials</dt><dd className={item.apiCredentialsConfigured ? "configured" : "not-configured"}>{item.apiCredentialsConfigured ? "Configured" : "Not configured"}</dd></div>
              <div><dt>Webhook secret</dt><dd className={item.webhookSecretConfigured ? "configured" : "not-configured"}>{item.webhookSecretConfigured ? "Configured" : "Not configured"}</dd></div>
              <div><dt>Currencies</dt><dd>{item.supportedCurrencies.join(", ") || "None enabled"}</dd></div>
            </dl>
            <button type="button" disabled={!canManage || !item.apiCredentialsConfigured || busy} onClick={() => void reconcile(item.provider)}><RotateCw size={14} /> Run reconciliation</button>
          </article>)}
        </div>
        <div className="admin-channel-status">
          <div><b>Email notifications</b><span>{integrations.notifications.email.enabled ? `${integrations.notifications.email.provider} configured` : "Not configured"}</span></div>
          <div><b>WhatsApp notifications</b><span>{integrations.notifications.whatsapp.enabled ? "Configured" : "Not configured"}</span></div>
          <div><b>Payment worker</b><span>{integrations.workers.payments.running ? "Running" : "No recent heartbeat"}</span></div>
          <div><b>Notification worker</b><span>{integrations.workers.notifications.running ? "Running" : "No recent heartbeat"}</span></div>
        </div>
        <p className="admin-finance-observed">Configuration snapshot · {date(integrations.observedAt)}</p>
      </>}
    </div>

    <div className="admin-panel">
      <div className="admin-panel-heading"><div><h2>Payment register</h2><p>Recent customer payments and refund workflow status.</p></div><span className="admin-result-count">{payments.length} shown</span></div>
      {refundPayment && <form className="admin-refund-form" onSubmit={(event) => void submitRefund(event)}>
        <h3>Request refund · {refundPayment.shipment?.shipmentNumber ?? "Payment"}</h3>
        <label>Amount ({refundPayment.currency})<input required inputMode="decimal" pattern="[0-9]+(\.[0-9]{1,2})?" value={refundAmount} onChange={(event) => setRefundAmount(event.target.value)} /></label>
        <label>Reason<textarea required minLength={5} maxLength={500} value={refundReason} onChange={(event) => setRefundReason(event.target.value)} /></label>
        <div><button type="submit" disabled={busy}>Record request</button><button type="button" onClick={() => setRefundPayment(null)}>Cancel</button></div>
      </form>}
      <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Shipment / customer</th><th>Provider reference</th><th>Provider</th><th>Amount</th><th>Status</th><th>Created</th><th>Refunds</th></tr></thead><tbody>
        {payments.map((payment) => <tr key={payment.id}><td><b>{payment.shipment?.shipmentNumber ?? "Unlinked"}</b><small>{payment.shipment?.customer.displayName ?? "Customer unavailable"}</small>{canManage && ["SUCCESSFUL", "PAID", "PARTIALLY_REFUNDED"].includes(payment.status) && <button type="button" className="admin-table-action" onClick={() => { setRefundPayment(payment); setRefundAmount(""); setRefundReason(""); setRefundKey(crypto.randomUUID()); }}>Request refund</button>}</td><td>{payment.providerReference ?? "—"}</td><td>{human(payment.provider)}</td><td>{new Intl.NumberFormat("en", { style: "currency", currency: payment.currency }).format(Number(payment.amount))}</td><td><span className={`admin-finance-status ${["SUCCESSFUL", "PAID"].includes(payment.status) ? "good" : ["FAILED", "DISPUTED"].includes(payment.status) ? "bad" : "pending"}`}>{human(payment.status)}</span></td><td>{date(payment.createdAt)}</td><td>{payment.refunds.length ? payment.refunds.map((refund) => <span key={refund.id} className="admin-refund-entry"><span className="admin-refund-status">{human(refund.status)} · {payment.currency} {refund.amount}</span>{refund.status === "REQUESTED" && <button type="button" disabled={!canManage || currentUserId === refund.requestedByUserId || busy} onClick={() => void refundAction(refund.id, "approve")}>{currentUserId === refund.requestedByUserId ? "Awaiting another approver" : "Approve & submit"}</button>}{refund.status === "PROCESSING" && refund.providerReference && <button type="button" disabled={!canManage || busy} onClick={() => void refundAction(refund.id, "refresh")}>Check provider status</button>}{refund.status === "PROCESSING" && !refund.providerReference && <small>Check provider dashboard before retrying.</small>}</span>) : "—"}</td></tr>)}
        {!payments.length && <tr><td className="admin-empty" colSpan={7}>{busy ? "Loading payment records…" : "No payment records are available."}</td></tr>}
      </tbody></table></div>
    </div>

    <div className="admin-panel">
      <div className="admin-panel-heading"><div><h2>Reconciliation history</h2><p>Provider verification compares the saved reference, amount, currency, and settlement state.</p></div><span className="admin-result-count">{runs.length} recent</span></div>
      <div className="admin-reconciliation-list">{runs.map((run) => <article key={run.id}><span className="admin-reconciliation-icon">{run.discrepancies || run.errorCount ? <AlertTriangle size={17} /> : run.status === "COMPLETED" ? <CheckCircle2 size={17} /> : <CircleDashed size={17} />}</span><div><b>{human(run.provider)} reconciliation</b><small>{date(run.startedAt)} · {run.checked} checked · {run.matched} matched · {run.discrepancies} discrepancies · {run.errorCount} errors</small></div><span className="admin-finance-status pending">{human(run.status)}</span></article>)}{!runs.length && <p className="admin-empty">No reconciliation runs yet.</p>}</div>
    </div>
    {!canManage && <p className="admin-finance-readonly"><ArrowUpRight size={14} /> Finance changes are restricted to users with finance management permission.</p>}
  </div>;
}
