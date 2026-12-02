import { Fragment, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  FileText,
  LogOut,
  CreditCard,
  Bell,
  PackageCheck,
  RefreshCw,
  Truck,
  X,
} from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { apiRequest, ApiError, API_BASE_URL } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import Brand from "./Brand";
import { useModalFocus } from "../hooks/useModalFocus";

const API_ERROR_TEXT = "We couldn't load this information. Please try again.";

type DashboardPage = "shipments" | "quotes" | "payments" | "updates";
const dashboardPages: {
  id: DashboardPage;
  anchor: string;
  label: string;
  title: string;
  summary: string;
}[] = [
  { id: "shipments", anchor: "active-shipments", label: "Shipments", title: "Shipments", summary: "Tracking and movement for shipments linked to your account." },
  { id: "quotes", anchor: "outstanding-quotes", label: "Quotes", title: "Quotes", summary: "Quotation requests and quotes awaiting your decision." },
  { id: "payments", anchor: "payment-history", label: "Payments", title: "Payments", summary: "Approved shipment balances and payment activity." },
  { id: "updates", anchor: "notification-inbox", label: "Updates", title: "Updates", summary: "Payment and shipment notices, and your notification preferences." },
];

function pageFromHash(hash: string): DashboardPage {
  return dashboardPages.find((item) => `#${item.anchor}` === hash)?.id ?? "shipments";
}

type Address = {
  kind: string;
  city: string;
  countryCode: string;
};

type ShipmentEvent = {
  status: string;
  locationLabel: string | null;
  occurredAt: string;
};

type CustomerShipment = {
  id: string;
  shipmentNumber: string;
  status: string;
  reviewStatus: string;
  currency: string;
  quotedAmount: string | null;
  quote: { status: string } | null;
  payments: { status: string }[];
  mode: string;
  updatedAt: string;
  estimatedDelivery: string | null;
  addresses: Address[];
  events: ShipmentEvent[];
};

type CustomerPayment = {
  id: string;
  provider: string;
  reference: string | null;
  providerTransactionId?: string | null;
  amount: string;
  currency: string;
  status: string;
  checkoutUrl: string | null;
  expiresAt: string | null;
  createdAt: string;
  message?: string;
  shipment: { shipmentNumber: string } | null;
};

type CustomerNotification = {
  id: string;
  title: string | null;
  body: string | null;
  readAt: string | null;
  createdAt: string;
  shipment: { shipmentNumber: string } | null;
};

type NotificationPreferences = {
  emailEnabled: boolean;
  whatsappEnabled: boolean;
  inAppEnabled: boolean;
  shipmentUpdates: boolean;
  paymentUpdates: boolean;
  whatsappConsentedAt: string | null;
};

type CustomerQuote = {
  id: string;
  quoteNumber: string;
  status: string;
  mode: string;
  destinationCountryCode: string;
  destinationCity: string;
  currency: string;
  totalAmount: string;
  validUntil: string;
  createdAt: string;
};

type CustomerQuoteRequest = {
  id: string;
  requestNumber: string;
  mode: string;
  destinationCountryCode: string;
  destinationCity: string;
  status: string;
  createdAt: string;
};

type QuoteAcceptance = {
  message: string;
  trackingReference: string | null;
};

function formatDate(value: string) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date(value));
}

function formatDateTime(value: string) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function formatStatus(value: string) {
  return value
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function statusTone(value: string) {
  if (["DELIVERED", "CUSTOMS_CLEARED", "APPROVED", "SUCCESSFUL", "PAID", "READ"].includes(value))
    return "good";
  if (["FAILED", "CANCELLED", "EXPIRED", "DISPUTED"].includes(value)) return "bad";
  if (
    ["CUSTOMS_PROCESSING", "HELD_FOR_INSPECTION", "PENDING_REVIEW", "REFUND_PENDING", "PARTIALLY_REFUNDED"].includes(
      value,
    )
  )
    return "attention";
  return "moving";
}

function formatMoney(amount: string, currency: string) {
  try {
    return new Intl.NumberFormat("en", {
      style: "currency",
      currency,
      maximumFractionDigits: 2,
    }).format(Number(amount));
  } catch {
    return `${currency} ${Number(amount).toFixed(2)}`;
  }
}

function StateRow({
  children,
  columns,
}: {
  children: React.ReactNode;
  columns: number;
}) {
  return (
    <tr>
      <td className="customer-state-cell" colSpan={columns}>
        {children}
      </td>
    </tr>
  );
}

export default function CustomerDashboard({
  onOpenQuote,
}: {
  onOpenQuote: () => void;
}) {
  const { user, logout, refreshUser } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [expandedShipment, setExpandedShipment] = useState<string | null>(null);
  const [reviewingQuote, setReviewingQuote] = useState<CustomerQuote | null>(
    null,
  );
  const [acceptance, setAcceptance] = useState<QuoteAcceptance | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [reviewError, setReviewError] = useState("");
  const quoteDialogRef = useModalFocus<HTMLElement>(
    () => {
      if (!accepting) setReviewingQuote(null);
    },
    reviewingQuote !== null,
  );

  const shipmentsQuery = useQuery({
    queryKey: ["customer", user?.id, "shipments"],
    enabled: Boolean(user),
    queryFn: () => apiRequest<CustomerShipment[]>("/shipments/me"),
  });
  const quotesQuery = useQuery({
    queryKey: ["customer", user?.id, "quotes"],
    enabled: Boolean(user),
    queryFn: () => apiRequest<CustomerQuote[]>("/quotes/me"),
  });
  const quoteRequestsQuery = useQuery({
    queryKey: ["customer", user?.id, "quote-requests"],
    enabled: Boolean(user),
    queryFn: () => apiRequest<CustomerQuoteRequest[]>("/quote-requests/me"),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
  const paymentsQuery = useQuery({
    queryKey: ["customer", user?.id, "payments"],
    enabled: Boolean(user),
    queryFn: () => apiRequest<CustomerPayment[]>("/payments/me"),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
  const notificationsQuery = useQuery({
    queryKey: ["customer", user?.id, "notifications"],
    enabled: Boolean(user),
    queryFn: () => apiRequest<CustomerNotification[]>("/notifications/me"),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
  const preferencesQuery = useQuery({
    queryKey: ["customer", user?.id, "notification-preferences"],
    enabled: Boolean(user),
    queryFn: () => apiRequest<NotificationPreferences>("/notifications/preferences"),
  });
  const [paymentError, setPaymentError] = useState("");
  const [preferenceError, setPreferenceError] = useState("");
  const [preferenceSaved, setPreferenceSaved] = useState(false);
  const [preferenceBusy, setPreferenceBusy] = useState(false);
  const [startingPayment, setStartingPayment] = useState<string | null>(null);

  const [page, setPage] = useState<DashboardPage>(pageFromHash(location.hash));

  useEffect(() => {
    setPage(pageFromHash(location.hash));
  }, [location.hash]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const intent = params.get("intent");
    if (intent === "quote") {
      onOpenQuote();
      navigate(location.pathname, { replace: true });
      return;
    }
    if (intent !== "review-quote" || quotesQuery.isLoading) return;

    const quoteId = params.get("quoteId");
    const quote = quotesQuery.data?.find((item) => item.id === quoteId);
    if (quote) openQuote(quote);
    else setReviewError("That quotation is no longer available to review.");
    navigate(location.pathname, { replace: true });
  }, [
    location.pathname,
    location.search,
    navigate,
    onOpenQuote,
    quotesQuery.data,
    quotesQuery.isLoading,
  ]);

  useEffect(() => {
    const reference = new URLSearchParams(location.search).get("payment_ref");
    if (!reference) return;
    const transactionId = new URLSearchParams(location.search).get("transaction_id");
    let active = true;
    void apiRequest<CustomerPayment>("/payments/verify", {
      method: "POST",
      body: JSON.stringify({ reference, ...(transactionId ? { transactionId } : {}) }),
    }).then(async () => {
      if (!active) return;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["customer", user?.id, "payments"] }),
        queryClient.invalidateQueries({ queryKey: ["customer", user?.id, "notifications"] }),
      ]);
    }).catch(() => {
      if (active) setPaymentError("We couldn't verify the payment yet. Check payment history in a moment.");
    }).finally(() => {
      if (active) navigate(location.pathname, { replace: true });
    });
    return () => { active = false; };
  }, [location.pathname, location.search, navigate, queryClient, user?.id]);

  useEffect(() => {
    const failedSession = [
      shipmentsQuery.error,
      quotesQuery.error,
      quoteRequestsQuery.error,
    ].some((error) => error instanceof ApiError && error.status === 401);
    if (failedSession) void refreshUser().catch(() => undefined);
  }, [
    quoteRequestsQuery.error,
    quotesQuery.error,
    refreshUser,
    shipmentsQuery.error,
  ]);

  async function signOut() {
    try {
      await logout();
    } finally {
      queryClient.clear();
      navigate("/", { replace: true });
    }
  }

  function openQuote(quote: CustomerQuote) {
    setReviewingQuote(quote);
    setAcceptance(null);
    setReviewError("");
  }

  async function acceptQuote() {
    if (!reviewingQuote) return;
    setAccepting(true);
    setReviewError("");
    try {
      const result = await apiRequest<QuoteAcceptance>(
        `/quotes/${encodeURIComponent(reviewingQuote.id)}/accept`,
        { method: "POST" },
      );
      setAcceptance(result);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["customer", user?.id, "quotes"],
        }),
        queryClient.invalidateQueries({
          queryKey: ["customer", user?.id, "shipments"],
        }),
      ]);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        try {
          const currentUser = await refreshUser();
          if (!currentUser) {
            navigate(
              `/dashboard?intent=review-quote&quoteId=${encodeURIComponent(reviewingQuote.id)}`,
              { replace: true },
            );
            return;
          }
        } catch {
          setReviewError("We couldn't check your session. Please try again.");
          return;
        }
      }
      setReviewError(
        error instanceof Error ? error.message : "Unable to accept this quote.",
      );
    } finally {
      setAccepting(false);
    }
  }

  async function startPayment(shipment: CustomerShipment, provider: "PAYSTACK" | "FLUTTERWAVE") {
    setStartingPayment(`${shipment.id}:${provider}`);
    setPaymentError("");
    try {
      const result = await apiRequest<CustomerPayment>("/payments/checkout", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ shipmentId: shipment.id, provider }),
      });
      await queryClient.invalidateQueries({ queryKey: ["customer", user?.id, "payments"] });
      if (result.checkoutUrl) window.location.assign(result.checkoutUrl);
      else if (result.status === "SUCCESSFUL") await queryClient.invalidateQueries({ queryKey: ["customer", user?.id, "shipments"] });
      else if (result.message) setPaymentError(result.message);
    } catch (error) {
      setPaymentError(error instanceof Error ? error.message : "We couldn't start checkout. Please try again.");
    } finally {
      setStartingPayment(null);
    }
  }

  async function markNotificationRead(id: string) {
    await apiRequest(`/notifications/${encodeURIComponent(id)}/read`, { method: "PATCH" });
    await queryClient.invalidateQueries({ queryKey: ["customer", user?.id, "notifications"] });
  }

  async function updateNotificationPreference(key: "emailEnabled" | "whatsappEnabled" | "inAppEnabled" | "shipmentUpdates" | "paymentUpdates", value: boolean) {
    setPreferenceError("");
    setPreferenceSaved(false);
    setPreferenceBusy(true);
    try {
      if (key === "whatsappEnabled") {
        await apiRequest("/notifications/whatsapp-consent", { method: "POST", body: JSON.stringify({ enabled: value }) });
      } else {
        await apiRequest("/notifications/preferences", { method: "PATCH", body: JSON.stringify({ [key]: value }) });
      }
      await preferencesQuery.refetch();
      setPreferenceSaved(true);
    } catch (error) {
      setPreferenceError(error instanceof Error ? error.message : "We couldn't save these notification preferences.");
    } finally {
      setPreferenceBusy(false);
    }
  }

  async function verifyPayment(reference: string) {
    setPaymentError("");
    try {
      await apiRequest("/payments/verify", { method: "POST", body: JSON.stringify({ reference }) });
      await Promise.all([paymentsQuery.refetch(), notificationsQuery.refetch()]);
    } catch (error) {
      setPaymentError(error instanceof Error ? error.message : "Payment status could not be checked. Please retry.");
    }
  }

  const outstandingQuotes = (quotesQuery.data ?? []).filter(
    (quote) => quote.status === "QUOTED",
  );

  return (
    <div className="customer-dashboard">
      <header className="customer-dashboard-header">
        <div className="customer-dashboard-header-inner">
          <Brand href="/" />
          <nav aria-label="Customer account navigation">
            {dashboardPages.map((item) => (
              <a
                key={item.id}
                className={page === item.id ? "active" : ""}
                href={`#${item.anchor}`}
                aria-current={page === item.id ? "page" : undefined}
                onClick={() => setPage(item.id)}
              >
                {item.label}
              </a>
            ))}
          </nav>
          <div className="customer-dashboard-user">
            <span>
              {user?.customer?.displayName || user?.email || "Customer"}
            </span>
            <button type="button" onClick={signOut} aria-label="Sign out">
              <LogOut size={16} /> <span>Sign out</span>
            </button>
          </div>
        </div>
      </header>

      <main className="customer-dashboard-main" id="dashboard-top">
        <div className="customer-dashboard-actions">
          <div>
            <h1>{dashboardPages.find((item) => item.id === page)?.title}</h1>
            <p>{dashboardPages.find((item) => item.id === page)?.summary}</p>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={onOpenQuote}
          >
            Request a quote <ArrowRight size={16} />
          </button>
        </div>

        <div className="customer-dashboard-grid">
          <section
            className="customer-data-section"
            id="active-shipments"
            hidden={page !== "shipments"}
            aria-labelledby="shipments-title"
          >
            <div className="customer-section-heading">
              <div className="customer-section-icon">
                <Truck size={19} />
              </div>
              <div>
                <h2 id="shipments-title">Active shipments</h2>
                <p>Recent movement and tracking updates</p>
              </div>
              <span className="customer-section-count">
                {shipmentsQuery.data ? shipmentsQuery.data.length : "—"}
              </span>
            </div>
            <div className="customer-desktop-table">
              <div className="customer-table-scroll">
                <table className="customer-data-table">
                  <thead>
                    <tr>
                      <th scope="col">Shipment</th>
                      <th scope="col">Route</th>
                      <th scope="col">Status</th>
                      <th scope="col">Updated</th>
                      <th scope="col">Tracking</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shipmentsQuery.isLoading && (
                      <StateRow columns={5}>
                        <RefreshCw className="spin" size={17} /> Loading your
                        shipments…
                      </StateRow>
                    )}
                    {shipmentsQuery.isError && (
                      <StateRow columns={5}>
                        <span className="customer-data-error">
                          <CircleAlert size={17} />
                          {shipmentsQuery.error instanceof Error
                            ? shipmentsQuery.error.message
                            : API_ERROR_TEXT}
                          <button
                            type="button"
                            onClick={() => void shipmentsQuery.refetch()}
                          >
                            Retry
                          </button>
                        </span>
                      </StateRow>
                    )}
                    {shipmentsQuery.isSuccess &&
                      shipmentsQuery.data.length === 0 && (
                        <StateRow columns={5}>
                          <div className="customer-empty-state">
                            <PackageCheck size={22} />
                            <b>No active shipments yet</b>
                            <span>
                              Accepted quotes will appear here as shipments.
                            </span>
                          </div>
                        </StateRow>
                      )}
                    {shipmentsQuery.data?.map((shipment) => {
                      const origin = shipment.addresses.find(
                        (address) => address.kind === "ORIGIN",
                      );
                      const destination = shipment.addresses.find(
                        (address) => address.kind === "DESTINATION",
                      );
                      const isExpanded =
                        expandedShipment === shipment.shipmentNumber;
                      return (
                        <Fragment key={shipment.shipmentNumber}>
                          <tr>
                            <td>
                              <b className="customer-reference">
                                {shipment.shipmentNumber}
                              </b>
                              <span className="customer-subtext">
                                {formatStatus(shipment.mode)}
                              </span>
                            </td>
                            <td>
                              <span className="customer-route">
                                {origin
                                  ? `${origin.city}, ${origin.countryCode}`
                                  : "China"}
                                <span aria-hidden="true"> → </span>
                                {destination
                                  ? `${destination.city}, ${destination.countryCode}`
                                  : "Destination pending"}
                              </span>
                            </td>
                            <td>
                              <span
                                className={`customer-status ${statusTone(shipment.status)}`}
                              >
                                {formatStatus(shipment.status)}
                              </span>
                            </td>
                            <td className="customer-date">
                              {formatDateTime(shipment.updatedAt)}
                            </td>
                            <td>
                              <button
                                type="button"
                                className="customer-row-action"
                                aria-expanded={isExpanded}
                                onClick={() =>
                                  setExpandedShipment(
                                    isExpanded ? null : shipment.shipmentNumber,
                                  )
                                }
                              >
                                View tracking <ChevronDown size={14} />
                              </button>
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr className="customer-event-row">
                              <td colSpan={5}>
                                {shipment.events.length ? (
                                  <ol className="customer-event-list">
                                    {shipment.events.map((event, index) => (
                                      <li key={`${event.occurredAt}-${index}`}>
                                        <span className="customer-event-dot" />
                                        <b>{formatStatus(event.status)}</b>
                                        <span>
                                          {event.locationLabel ||
                                            "Location not recorded"}
                                        </span>
                                        <time dateTime={event.occurredAt}>
                                          {formatDateTime(event.occurredAt)}
                                        </time>
                                      </li>
                                    ))}
                                  </ol>
                                ) : (
                                  <p className="customer-subtext">
                                    No tracking updates have been recorded yet.
                                  </p>
                                )}
                                <small>
                                  The one-time tracking reference is not stored
                                  for later display.
                                </small>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="customer-mobile-record-list">
              {shipmentsQuery.isLoading && (
                <div className="customer-mobile-state">
                  <RefreshCw className="spin" size={17} /> Loading your
                  shipments…
                </div>
              )}
              {shipmentsQuery.isError && (
                <div className="customer-mobile-state customer-data-error">
                  <CircleAlert size={17} />
                  {shipmentsQuery.error instanceof Error
                    ? shipmentsQuery.error.message
                    : API_ERROR_TEXT}
                  <button
                    type="button"
                    onClick={() => void shipmentsQuery.refetch()}
                  >
                    Retry
                  </button>
                </div>
              )}
              {shipmentsQuery.isSuccess && shipmentsQuery.data.length === 0 && (
                <div className="customer-mobile-state customer-empty-state">
                  <PackageCheck size={22} />
                  <b>No active shipments yet</b>
                  <span>Accepted quotes will appear here as shipments.</span>
                </div>
              )}
              {shipmentsQuery.data?.map((shipment) => {
                const origin = shipment.addresses.find(
                  (address) => address.kind === "ORIGIN",
                );
                const destination = shipment.addresses.find(
                  (address) => address.kind === "DESTINATION",
                );
                const isExpanded = expandedShipment === shipment.shipmentNumber;

                return (
                  <article
                    className="customer-mobile-record"
                    key={shipment.shipmentNumber}
                  >
                    <div className="customer-mobile-record-head">
                      <div>
                        <b className="customer-reference">
                          {shipment.shipmentNumber}
                        </b>
                        <span className="customer-subtext">
                          {formatStatus(shipment.mode)}
                        </span>
                      </div>
                      <span
                        className={`customer-status ${statusTone(shipment.status)}`}
                      >
                        {formatStatus(shipment.status)}
                      </span>
                    </div>
                    <div className="customer-mobile-record-route">
                      <span>Route</span>
                      <b>
                        {origin
                          ? `${origin.city}, ${origin.countryCode}`
                          : "China"}
                        <span aria-hidden="true"> → </span>
                        {destination
                          ? `${destination.city}, ${destination.countryCode}`
                          : "Destination pending"}
                      </b>
                    </div>
                    <div className="customer-mobile-record-meta">
                      <span>Updated</span>
                      <time dateTime={shipment.updatedAt}>
                        {formatDateTime(shipment.updatedAt)}
                      </time>
                    </div>
                    <button
                      type="button"
                      className="customer-mobile-track-action"
                      aria-expanded={isExpanded}
                      onClick={() =>
                        setExpandedShipment(
                          isExpanded ? null : shipment.shipmentNumber,
                        )
                      }
                    >
                      {isExpanded ? "Hide updates" : "View tracking updates"}
                      <ChevronDown size={15} />
                    </button>
                    {isExpanded && (
                      <div className="customer-mobile-events">
                        {shipment.events.length ? (
                          <ol className="customer-event-list">
                            {shipment.events.map((event, index) => (
                              <li key={`${event.occurredAt}-${index}`}>
                                <span className="customer-event-dot" />
                                <b>{formatStatus(event.status)}</b>
                                <span>
                                  {event.locationLabel ||
                                    "Location not recorded"}
                                </span>
                                <time dateTime={event.occurredAt}>
                                  {formatDateTime(event.occurredAt)}
                                </time>
                              </li>
                            ))}
                          </ol>
                        ) : (
                          <span>
                            No tracking updates have been recorded yet.
                          </span>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
            {quoteRequestsQuery.data && quoteRequestsQuery.data.length > 0 && (
              <div className="customer-request-queue">
                <h3>Requests with our team</h3>
                {quoteRequestsQuery.data.slice(0, 3).map((request) => (
                  <div className="customer-request-row" key={request.id}>
                    <span>
                      <b>{request.requestNumber}</b>
                      <small>
                        {formatStatus(request.mode)} · {request.destinationCity}
                        , {request.destinationCountryCode}
                      </small>
                    </span>
                    <span className="customer-status attention">
                      {request.status === "SENDING"
                        ? "Sending to you"
                        : request.status === "PROCESSING"
                          ? "Being calculated"
                          : "Request received"}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section
            className="customer-data-section"
            id="outstanding-quotes"
            hidden={page !== "quotes"}
            aria-labelledby="quotes-title"
          >
            <div className="customer-section-heading">
              <div className="customer-section-icon quote">
                <FileText size={18} />
              </div>
              <div>
                <h2 id="quotes-title">Outstanding quotes</h2>
                <p>Current quotations awaiting your review</p>
              </div>
              <span className="customer-section-count">
                {quotesQuery.data ? outstandingQuotes.length : "—"}
              </span>
            </div>
            <div className="customer-desktop-table">
              <div className="customer-table-scroll">
                <table className="customer-data-table customer-quotes-table">
                  <thead>
                    <tr>
                      <th scope="col">Quote</th>
                      <th scope="col">Amount</th>
                      <th scope="col">Expires</th>
                      <th scope="col">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {quotesQuery.isLoading && (
                      <StateRow columns={4}>
                        <RefreshCw className="spin" size={17} /> Loading your
                        quotes…
                      </StateRow>
                    )}
                    {quotesQuery.isError && (
                      <StateRow columns={4}>
                        <span className="customer-data-error">
                          <CircleAlert size={17} />
                          {quotesQuery.error instanceof Error
                            ? quotesQuery.error.message
                            : API_ERROR_TEXT}
                          <button
                            type="button"
                            onClick={() => void quotesQuery.refetch()}
                          >
                            Retry
                          </button>
                        </span>
                      </StateRow>
                    )}
                    {quotesQuery.isSuccess &&
                      outstandingQuotes.length === 0 && (
                        <StateRow columns={4}>
                          <div className="customer-empty-state">
                            <FileText size={21} />
                            <b>No quotes awaiting review</b>
                            <span>
                              New quotations will appear here with their price
                              and expiry.
                            </span>
                            <button type="button" onClick={onOpenQuote}>
                              Request a quote
                            </button>
                          </div>
                        </StateRow>
                      )}
                    {outstandingQuotes.map((quote) => (
                      <tr key={quote.id}>
                        <td>
                          <b className="customer-reference">
                            {quote.quoteNumber}
                          </b>
                          <span className="customer-subtext">
                            {formatStatus(quote.mode)} · {quote.destinationCity}
                            , {quote.destinationCountryCode}
                          </span>
                        </td>
                        <td className="customer-money">
                          {formatMoney(quote.totalAmount, quote.currency)}
                        </td>
                        <td className="customer-date">
                          {formatDate(quote.validUntil)}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="customer-row-action review"
                            onClick={() => openQuote(quote)}
                          >
                            Review <ArrowRight size={14} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="customer-mobile-record-list">
              {quotesQuery.isLoading && (
                <div className="customer-mobile-state">
                  <RefreshCw className="spin" size={17} /> Loading your quotes…
                </div>
              )}
              {quotesQuery.isError && (
                <div className="customer-mobile-state customer-data-error">
                  <CircleAlert size={17} />
                  {quotesQuery.error instanceof Error
                    ? quotesQuery.error.message
                    : API_ERROR_TEXT}
                  <button
                    type="button"
                    onClick={() => void quotesQuery.refetch()}
                  >
                    Retry
                  </button>
                </div>
              )}
              {quotesQuery.isSuccess && outstandingQuotes.length === 0 && (
                <div className="customer-mobile-state customer-empty-state">
                  <FileText size={21} />
                  <b>No quotes awaiting review</b>
                  <span>
                    New quotations will appear here with their price and expiry.
                  </span>
                  <button type="button" onClick={onOpenQuote}>
                    Request a quote
                  </button>
                </div>
              )}
              {outstandingQuotes.map((quote) => (
                <article className="customer-mobile-record" key={quote.id}>
                  <div className="customer-mobile-record-head">
                    <div>
                      <b className="customer-reference">{quote.quoteNumber}</b>
                      <span className="customer-subtext">
                        {formatStatus(quote.mode)} · {quote.destinationCity},{" "}
                        {quote.destinationCountryCode}
                      </span>
                    </div>
                    <b className="customer-money">
                      {formatMoney(quote.totalAmount, quote.currency)}
                    </b>
                  </div>
                  <div className="customer-mobile-record-meta">
                    <span>Expires</span>
                    <time dateTime={quote.validUntil}>
                      {formatDate(quote.validUntil)}
                    </time>
                  </div>
                  <button
                    type="button"
                    className="customer-mobile-track-action"
                    onClick={() => openQuote(quote)}
                  >
                    Review quotation <ArrowRight size={14} />
                  </button>
                </article>
              ))}
            </div>
            {quoteRequestsQuery.data && quoteRequestsQuery.data.length > 0 && (
              <div className="customer-request-queue customer-request-queue-mobile">
                <h3>Requests with our team</h3>
                {quoteRequestsQuery.data.slice(0, 3).map((request) => (
                  <div className="customer-request-row" key={request.id}>
                    <span>
                      <b>{request.requestNumber}</b>
                      <small>
                        {formatStatus(request.mode)} · {request.destinationCity}
                        , {request.destinationCountryCode}
                      </small>
                    </span>
                    <span className="customer-status attention">
                      {request.status === "SENDING"
                        ? "Sending to you"
                        : request.status === "PROCESSING"
                          ? "Being calculated"
                          : "Request received"}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        <section className="customer-finance-section" id="payment-history" hidden={page !== "payments"} aria-labelledby="payment-history-title">
          <div className="customer-section-heading">
            <div className="customer-section-icon"><CreditCard size={19} /></div>
            <div><h2 id="payment-history-title">Payments</h2><p>Approved shipment balances and recent payment activity</p></div>
          </div>
          {paymentError && <p className="customer-dashboard-error" role="alert">{paymentError}</p>}
          {paymentsQuery.isError && <p className="customer-dashboard-error" role="alert">Payment history could not load. <button type="button" onClick={() => void paymentsQuery.refetch()}>Retry</button></p>}
          <div className="customer-finance-layout">
            <div>
              <h3>Ready to pay</h3>
              {(shipmentsQuery.data ?? []).filter((shipment) => shipment.reviewStatus === "APPROVED" && shipment.quote?.status === "ACCEPTED" && shipment.quotedAmount && !["SUCCESSFUL", "PAID"].includes(shipment.payments[0]?.status ?? "")).map((shipment) => (
                <article className="customer-payment-ready" key={shipment.id}>
                  <span><b>{shipment.shipmentNumber}</b><small>{formatMoney(shipment.quotedAmount!, shipment.currency)} · {formatStatus(shipment.reviewStatus)}</small></span>
                  <div>
                    <button type="button" disabled={startingPayment !== null} onClick={() => void startPayment(shipment, "PAYSTACK")}>{startingPayment === `${shipment.id}:PAYSTACK` ? "Opening…" : "Pay with Paystack"}</button>
                    <button type="button" className="customer-payment-secondary" disabled={startingPayment !== null} onClick={() => void startPayment(shipment, "FLUTTERWAVE")}>{startingPayment === `${shipment.id}:FLUTTERWAVE` ? "Opening…" : "Pay with Flutterwave"}</button>
                  </div>
                </article>
              ))}
              {paymentsQuery.isSuccess && (shipmentsQuery.data ?? []).every((shipment) => shipment.reviewStatus !== "APPROVED" || shipment.quote?.status !== "ACCEPTED" || !shipment.quotedAmount || ["SUCCESSFUL", "PAID"].includes(shipment.payments[0]?.status ?? "")) && <p className="customer-subtext">There are no approved shipment balances ready for payment.</p>}
            </div>
            <div>
              <h3>Payment history</h3>
              {paymentsQuery.isLoading && <p className="customer-subtext">Loading payments…</p>}
              {paymentsQuery.isSuccess && !paymentsQuery.data.length && <p className="customer-subtext">Your completed and in-progress payments will appear here.</p>}
              <ul className="customer-payment-list">
                {paymentsQuery.data?.map((payment) => <li key={payment.id}>
                  <span><b>{payment.shipment?.shipmentNumber ?? "Shipment payment"}</b><small>{formatMoney(payment.amount, payment.currency)} · {formatStatus(payment.provider)}</small></span>
                  <span className={`customer-status ${statusTone(payment.status)}`}>{formatStatus(payment.status)}</span>
                  {payment.status === "PENDING" && payment.checkoutUrl && <a href={payment.checkoutUrl} rel="noreferrer">Resume checkout</a>}
                  {["PENDING", "PROCESSING"].includes(payment.status) && payment.reference && <button type="button" className="customer-payment-check" onClick={() => void verifyPayment(payment.reference!)}>Check status</button>}
                  {["SUCCESSFUL", "PAID", "REFUNDED", "PARTIALLY_REFUNDED"].includes(payment.status) && <a href={`${API_BASE_URL}/payments/${encodeURIComponent(payment.id)}/receipt.pdf`}>Receipt PDF</a>}
                </li>)}
              </ul>
            </div>
          </div>
        </section>

        <section className="customer-finance-section customer-notification-section" id="notification-inbox" hidden={page !== "updates"} aria-labelledby="notification-title">
          <div className="customer-section-heading">
            <div className="customer-section-icon"><Bell size={19} /></div>
            <div><h2 id="notification-title">Account updates</h2><p>Payment and shipment notices</p></div>
          </div>
          {notificationsQuery.isError && <p className="customer-dashboard-error" role="alert">Updates could not load. <button type="button" onClick={() => void notificationsQuery.refetch()}>Retry</button></p>}
          {notificationsQuery.isSuccess && !notificationsQuery.data.length && <p className="customer-subtext">You’re all caught up. New account updates will show here.</p>}
          <ul className="customer-notification-list">
            {notificationsQuery.data?.map((notification) => <li key={notification.id} className={notification.readAt ? "is-read" : "is-unread"}>
              <span><b>{notification.title || "Account update"}</b><small>{notification.body}{notification.shipment ? ` · ${notification.shipment.shipmentNumber}` : ""}</small><time dateTime={notification.createdAt}>{formatDateTime(notification.createdAt)}</time></span>
              {!notification.readAt && <button type="button" onClick={() => void markNotificationRead(notification.id)}>Mark read</button>}
            </li>)}
          </ul>
          <div className="customer-notification-preferences">
            <h3>Delivery preferences</h3>
            {preferenceError && <p className="customer-dashboard-error" role="alert">{preferenceError}</p>}
            {preferenceSaved && <p className="customer-preference-success" role="status">Notification preferences saved.</p>}
            {preferencesQuery.isLoading && <p className="customer-subtext" role="status">Loading delivery preferences…</p>}
            {preferencesQuery.isError && <p className="customer-dashboard-error" role="alert">Delivery preferences could not load. <button type="button" onClick={() => void preferencesQuery.refetch()}>Retry</button></p>}
            {preferencesQuery.data && <fieldset className="customer-preference-controls" disabled={preferenceBusy} aria-label="Delivery preferences">
              <label><input type="checkbox" checked={preferencesQuery.data.emailEnabled} onChange={(event) => void updateNotificationPreference("emailEnabled", event.target.checked)} /> Email updates</label>
              <label><input type="checkbox" checked={preferencesQuery.data.inAppEnabled} onChange={(event) => void updateNotificationPreference("inAppEnabled", event.target.checked)} /> In-app inbox</label>
              <label><input type="checkbox" checked={preferencesQuery.data.shipmentUpdates} onChange={(event) => void updateNotificationPreference("shipmentUpdates", event.target.checked)} /> Shipment updates</label>
              <label><input type="checkbox" checked={preferencesQuery.data.paymentUpdates} onChange={(event) => void updateNotificationPreference("paymentUpdates", event.target.checked)} /> Payment updates</label>
              <label><input type="checkbox" checked={preferencesQuery.data.whatsappEnabled} onChange={(event) => void updateNotificationPreference("whatsappEnabled", event.target.checked)} /> WhatsApp updates <small>Requires a verified number and opt-in.</small></label>
            </fieldset>}
          </div>
        </section>
      </main>

      {reviewingQuote && (
        <div
          className="customer-quote-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !accepting)
              setReviewingQuote(null);
          }}
        >
          <section
            ref={quoteDialogRef}
            className="customer-quote-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="quote-review-title"
            tabIndex={-1}
          >
            <button
              type="button"
              className="customer-quote-close"
              aria-label="Close quote review"
              onClick={() => setReviewingQuote(null)}
            >
              <X size={19} />
            </button>
            <h2 id="quote-review-title">
              {acceptance ? "Quote accepted" : "Review quotation"}
            </h2>
            <p className="customer-reference">{reviewingQuote.quoteNumber}</p>
            <a className="customer-quote-pdf-link" href={`${API_BASE_URL}/quotes/${encodeURIComponent(reviewingQuote.id)}/pdf`}>Download quotation PDF</a>
            <dl className="customer-quote-details">
              <div>
                <dt>Destination</dt>
                <dd>
                  {reviewingQuote.destinationCity},{" "}
                  {reviewingQuote.destinationCountryCode}
                </dd>
              </div>
              <div>
                <dt>Shipping method</dt>
                <dd>{formatStatus(reviewingQuote.mode)}</dd>
              </div>
              <div>
                <dt>Quoted total</dt>
                <dd>
                  {formatMoney(
                    reviewingQuote.totalAmount,
                    reviewingQuote.currency,
                  )}
                </dd>
              </div>
              <div>
                <dt>Valid until</dt>
                <dd>{formatDate(reviewingQuote.validUntil)}</dd>
              </div>
            </dl>
            {acceptance ? (
              <div className="customer-quote-accepted" role="status">
                <CheckCircle2 size={20} />
                <p>{acceptance.message}</p>
                {acceptance.trackingReference && (
                  <div className="customer-tracking-reveal">
                    <b>Save this tracking reference now</b>
                    <code>{acceptance.trackingReference}</code>
                    <small>
                      It will not be shown again after you close this window.
                    </small>
                  </div>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setReviewingQuote(null)}
                >
                  Done
                </button>
              </div>
            ) : (
              <>
                <p className="customer-quote-note">
                  Accepting creates a shipment for this account. The tracking
                  reference is displayed once after acceptance.
                </p>
                {reviewError && (
                  <p className="customer-dashboard-error" role="alert">
                    {reviewError}
                  </p>
                )}
                <button
                  type="button"
                  className="btn btn-primary customer-accept-quote"
                  disabled={accepting}
                  onClick={() => void acceptQuote()}
                >
                  {accepting ? (
                    <>
                      <RefreshCw className="spin" size={15} /> Accepting…
                    </>
                  ) : (
                    "Accept quotation and create shipment"
                  )}
                </button>
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
