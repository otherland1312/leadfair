// Stripe Billing client (ADR-017: Stripe is replaceable because the ledger is ours). A small fetch
// client over the REST API instead of the stripe SDK: five calls, form encoding, idempotency keys,
// pinned API version, and webhook signature verification.
//   STRIPE_SECRET_KEY       sk_test_... (live keys are refused outside NODE_ENV=production)
//   STRIPE_WEBHOOK_SECRET   whsec_...   (signature check of POST /api/billing/webhook)
//   STRIPE_API_BASE         default https://api.stripe.com (tests / dev: stripe-mock)
//   STRIPE_API_VERSION      default STRIPE_API_VERSION below
import { createHmac, timingSafeEqual } from "node:crypto";

export const STRIPE_API_VERSION = "2025-08-27.basil";
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export class StripeError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly type: string | undefined;
  constructor(message: string, status: number, code?: string, type?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.type = type;
  }
}

/** Stripe form encoding: nested objects as a[b][c]=v, arrays as a[0][b]=v. Undefined values are dropped. */
export function formEncode(params: Record<string, unknown>): string {
  const out: string[] = [];
  const walk = (prefix: string, v: unknown) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) return v.forEach((x, i) => walk(`${prefix}[${i}]`, x));
    if (typeof v === "object")
      return Object.entries(v as Record<string, unknown>).forEach(([k, x]) => walk(prefix ? `${prefix}[${k}]` : k, x));
    out.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(v))}`);
  };
  walk("", params);
  return out.join("&");
}

export interface StripeOptions {
  secretKey: string;
  apiBase?: string;
  apiVersion?: string;
  fetch?: Fetch;
  timeoutMs?: number;
}

export interface CheckoutSession {
  id: string;
  url: string | null;
  status?: string;
  payment_status?: string;
  amount_total?: number | null;
  amount_subtotal?: number | null;
  currency?: string | null;
  customer?: string | null;
  metadata?: Record<string, string> | null;
  payment_intent?: string | null;
  subscription?: string | null;
}

export interface StripeSubscription {
  id: string;
  status: string;
  customer?: string;
  metadata?: Record<string, string> | null;
  current_period_end?: number;
  items?: { data?: { quantity?: number; current_period_end?: number }[] };
}

export class StripeClient {
  private o: Required<Omit<StripeOptions, "fetch">> & { fetch: Fetch };
  readonly testMode: boolean;
  constructor(o: StripeOptions) {
    if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/.test(o.secretKey))
      throw new Error("STRIPE_SECRET_KEY has an unexpected format");
    this.testMode = /^(sk|rk)_test_/.test(o.secretKey);
    if (!this.testMode && process.env.NODE_ENV !== "production")
      throw new Error("live Stripe keys are refused outside NODE_ENV=production");
    this.o = {
      apiBase: "https://api.stripe.com",
      apiVersion: STRIPE_API_VERSION,
      timeoutMs: 20_000,
      ...o,
      fetch: o.fetch ?? ((u, i) => fetch(u, i)),
    };
  }

  async request<T = any>(
    method: "GET" | "POST",
    path: string,
    params: Record<string, unknown> = {},
    idempotencyKey?: string,
  ): Promise<T> {
    if (!/^\/v1\/[a-z_/]+(\/[A-Za-z0-9_]+)?$/.test(path.split("?")[0]!)) throw new Error(`bad Stripe path ${path}`);
    const body = formEncode(params);
    const url = method === "GET" && body ? `${this.o.apiBase}${path}?${body}` : `${this.o.apiBase}${path}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.o.secretKey}`,
      "stripe-version": this.o.apiVersion,
    };
    if (method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";
    if (method === "POST" && idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    const res = await this.o.fetch(url, {
      method,
      headers,
      ...(method === "POST" ? { body } : {}),
      signal: AbortSignal.timeout(this.o.timeoutMs),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new StripeError(`Stripe answered ${res.status} with a non-JSON body`, res.status);
    }
    // the error message is Stripe's own text; it never contains our key (sent only in the header)
    if (!res.ok)
      throw new StripeError(
        String(json?.error?.message ?? `Stripe error ${res.status}`).slice(0, 300),
        res.status,
        json?.error?.code,
        json?.error?.type,
      );
    return json as T;
  }

  createCustomer(p: { tenantId: string; name: string }) {
    return this.request<{ id: string; livemode: boolean }>(
      "POST",
      "/v1/customers",
      { name: p.name, metadata: { tenant_id: p.tenantId } },
      `lc-customer-${p.tenantId}`,
    );
  }

  getCustomer(id: string) {
    return this.request<{ id: string; metadata?: Record<string, string>; deleted?: boolean }>(
      "GET",
      `/v1/customers/${encodeURIComponent(id)}`,
    );
  }

  /** One-off event pass (payment + invoice) or a monthly pool (subscription). Metadata routes webhooks to the tenant. */
  createCheckoutSession(p: {
    mode: "payment" | "subscription";
    customer: string;
    licenceId: string;
    tenantId: string;
    productName: string;
    unitAmount: number;
    quantity: number;
    currency: string;
    successUrl: string;
    cancelUrl: string;
    locale?: "de" | "en";
  }) {
    const metadata = { tenant_id: p.tenantId, licence_id: p.licenceId };
    const priceData: Record<string, unknown> = {
      currency: p.currency,
      unit_amount: p.unitAmount,
      product_data: { name: p.productName },
    };
    if (p.mode === "subscription") priceData.recurring = { interval: "month" };
    return this.request<CheckoutSession>(
      "POST",
      "/v1/checkout/sessions",
      {
        mode: p.mode,
        customer: p.customer,
        client_reference_id: p.licenceId,
        line_items: [{ price_data: priceData, quantity: p.quantity }],
        metadata,
        success_url: p.successUrl,
        cancel_url: p.cancelUrl,
        ...(p.locale ? { locale: p.locale } : {}),
        ...(p.mode === "payment"
          ? { payment_intent_data: { metadata }, invoice_creation: { enabled: true, invoice_data: { metadata } } }
          : { subscription_data: { metadata } }),
      },
      `lc-checkout-${p.licenceId}`,
    );
  }

  createPortalSession(p: { customer: string; returnUrl: string }) {
    return this.request<{ id: string; url: string }>("POST", "/v1/billing_portal/sessions", {
      customer: p.customer,
      return_url: p.returnUrl,
    });
  }

  /** the source of truth after a return from Checkout or when a webhook was lost */
  getCheckoutSession(id: string) {
    if (!/^cs_[A-Za-z0-9_]+$/.test(id)) throw new Error("bad checkout session id");
    return this.request<CheckoutSession>("GET", `/v1/checkout/sessions/${id}`);
  }

  /** the current subscription state (events may arrive out of order) */
  getSubscription(id: string) {
    if (!/^sub_[A-Za-z0-9_]+$/.test(id)) throw new Error("bad subscription id");
    return this.request<StripeSubscription>("GET", `/v1/subscriptions/${id}`);
  }

  /** refund a duplicate payment; the idempotency key makes a retried job refund once */
  createRefund(p: { paymentIntent: string; licenceId: string; tenantId: string }) {
    return this.request<{ id: string; status: string }>(
      "POST",
      "/v1/refunds",
      {
        payment_intent: p.paymentIntent,
        reason: "duplicate",
        metadata: { tenant_id: p.tenantId, licence_id: p.licenceId },
      },
      `lc-refund-${p.licenceId}`,
    );
  }

  listInvoices(customer: string, limit = 24) {
    return this.request<{ data: StripeInvoice[] }>("GET", "/v1/invoices", { customer, limit });
  }
}

export interface StripeInvoice {
  id: string;
  number?: string | null;
  status?: string | null;
  amount_due?: number;
  amount_paid?: number;
  currency?: string;
  hosted_invoice_url?: string | null;
  invoice_pdf?: string | null;
  created?: number;
  customer?: string | null;
  metadata?: Record<string, string> | null;
  subscription?: string | null;
  subscription_details?: { metadata?: Record<string, string> | null } | null;
  parent?: { subscription_details?: { metadata?: Record<string, string> | null; subscription?: string } | null } | null;
}

export interface StripeEvent {
  id: string;
  type: string;
  livemode: boolean;
  created: number;
  data: { object: any };
}

/**
 * Webhook signature (Stripe-Signature: t=<unix>,v1=<hex hmac>[,v1=...]): HMAC-SHA256 over
 * "<t>.<raw body>" with the endpoint secret, constant-time compared, timestamp within the tolerance.
 * Returns the parsed event or a reason.
 */
export function verifyWebhook(
  rawBody: string,
  header: string | undefined,
  secret: string,
  opts: { toleranceSec?: number; nowSec?: number } = {},
): { ok: true; event: StripeEvent } | { ok: false; reason: string } {
  if (!header) return { ok: false, reason: "missing signature header" };
  const parts = header.split(",").map((x) => x.trim().split("=", 2) as [string, string]);
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const sigs = parts
    .filter(([k, v]) => k === "v1" && /^[0-9a-f]{64}$/.test(v ?? ""))
    .map(([, v]) => Buffer.from(v, "hex"));
  if (!Number.isInteger(t) || !sigs.length) return { ok: false, reason: "malformed signature header" };
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - t) > (opts.toleranceSec ?? 300)) return { ok: false, reason: "timestamp outside the tolerance" };
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  if (!sigs.some((s) => s.length === expected.length && timingSafeEqual(s, expected)))
    return { ok: false, reason: "signature mismatch" };
  let event: StripeEvent;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: "body is not JSON" };
  }
  if (
    typeof event?.id !== "string" ||
    !/^evt_[A-Za-z0-9_]+$/.test(event.id) ||
    typeof event.type !== "string" ||
    typeof event.data?.object !== "object"
  )
    return { ok: false, reason: "not a Stripe event" };
  return { ok: true, event };
}

/** Test helper and stripe-cli equivalent: the header Stripe would send for this body. */
export function signWebhook(rawBody: string, secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex")}`;
}

/** tenant + licence routing metadata of an event object (checkout session, subscription, invoice, payment intent) */
export function routingOf(obj: any): { tenantId?: string; licenceId?: string } {
  // invoices carry an (often empty) metadata object; subscription invoices route through the subscription's metadata
  const m =
    [obj?.metadata, obj?.subscription_details?.metadata, obj?.parent?.subscription_details?.metadata].find(
      (x) => typeof x?.tenant_id === "string",
    ) ?? null;
  const tenantId = typeof m?.tenant_id === "string" ? m.tenant_id : undefined;
  const licenceId = typeof m?.licence_id === "string" ? m.licence_id : undefined;
  return { ...(tenantId ? { tenantId } : {}), ...(licenceId ? { licenceId } : {}) };
}
