// In-process Stripe test double for the integration suite (hermetic). The request shapes it accepts
// are pinned by the contract test (apps/api/src/billing/stripe.contract.test.ts, recorded against
// stripe-mock); the event envelopes follow Stripe's webhook format and are signed like Stripe signs.
import { randomBytes } from "node:crypto";
import { signWebhook, StripeClient } from "../../apps/api/src/billing/stripe.ts";

const id = (p: string) => `${p}_${randomBytes(8).toString("hex")}`;

export class FakeStripe {
  readonly webhookSecret = `whsec_${randomBytes(12).toString("hex")}`;
  customers = new Map<string, { id: string; name: string; metadata: Record<string, string> }>();
  sessions = new Map<string, any>();
  invoices: any[] = [];
  subscriptions = new Map<string, any>();
  refunds: { id: string; payment_intent: string; idempotencyKey: string | null }[] = [];
  /** simulate Stripe being unreachable for customer lookups */
  failCustomerLookups = false;
  calls: { method: string; path: string; form: Record<string, string>; idempotencyKey: string | null }[] = [];
  private idem = new Map<string, unknown>();

  client() {
    return new StripeClient({
      secretKey: "sk_test_fake",
      apiBase: "https://stripe.fake",
      fetch: (u, i) => this.fetch(u, i),
    });
  }

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const u = new URL(url);
    const h = new Headers(init.headers);
    if (h.get("authorization") !== "Bearer sk_test_fake")
      return json(401, { error: { message: "Invalid API Key provided", type: "invalid_request_error" } });
    const form = Object.fromEntries(
      new URLSearchParams(init.method === "POST" ? String(init.body ?? "") : u.search.slice(1)),
    );
    const key = h.get("idempotency-key");
    this.calls.push({ method: init.method ?? "GET", path: u.pathname, form, idempotencyKey: key });
    if (key && this.idem.has(key)) return json(200, this.idem.get(key));
    const out = this.route(init.method ?? "GET", u.pathname, form, key);
    if (key && out.status === 200) this.idem.set(key, out.body);
    return json(out.status, out.body);
  }

  private route(
    method: string,
    path: string,
    f: Record<string, string>,
    key: string | null = null,
  ): { status: number; body: any } {
    const meta = (prefix: string) =>
      Object.fromEntries(
        Object.entries(f)
          .filter(([k]) => k.startsWith(`${prefix}[`))
          .map(([k, v]) => [k.slice(prefix.length + 1, -1), v]),
      );
    if (method === "POST" && path === "/v1/customers") {
      const c = { id: id("cus"), object: "customer", name: f.name!, metadata: meta("metadata"), livemode: false };
      this.customers.set(c.id, c);
      return { status: 200, body: c };
    }
    if (method === "GET" && path.startsWith("/v1/customers/")) {
      if (this.failCustomerLookups)
        return { status: 500, body: { error: { message: "simulated outage", type: "api_error" } } };
      const c = this.customers.get(path.split("/").pop()!);
      return c
        ? { status: 200, body: c }
        : { status: 404, body: { error: { message: "No such customer", type: "invalid_request_error" } } };
    }
    if (method === "POST" && path === "/v1/checkout/sessions") {
      if (!["payment", "subscription"].includes(f.mode ?? ""))
        return { status: 400, body: { error: { message: "Invalid mode", type: "invalid_request_error" } } };
      const qty = Number(f["line_items[0][quantity]"] ?? 1);
      const amount = Number(f["line_items[0][price_data][unit_amount]"]) * qty;
      const s = {
        id: id("cs_test"),
        object: "checkout.session",
        mode: f.mode,
        url: `https://checkout.stripe.com/c/pay/${id("cs")}`,
        customer: f.customer,
        client_reference_id: f.client_reference_id,
        amount_total: amount,
        currency: f["line_items[0][price_data][currency]"],
        metadata: meta("metadata"),
        payment_status: "unpaid",
        status: "open",
        payment_intent: f.mode === "payment" ? id("pi") : null,
        subscription: f.mode === "subscription" ? id("sub") : null,
        quantity: qty,
      };
      this.sessions.set(s.id, s);
      if (s.subscription) {
        const meta2 = Object.fromEntries(
          Object.entries(f)
            .filter(([k]) => k.startsWith("subscription_data[metadata]["))
            .map(([k, v]) => [k.slice("subscription_data[metadata][".length, -1), v]),
        );
        this.subscriptions.set(s.subscription, {
          id: s.subscription,
          object: "subscription",
          status: "incomplete",
          customer: f.customer,
          metadata: meta2,
          items: { data: [{ quantity: qty, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 }] },
        });
      }
      return { status: 200, body: s };
    }
    if (method === "GET" && path.startsWith("/v1/checkout/sessions/")) {
      const s = this.sessions.get(path.split("/").pop()!);
      return s
        ? { status: 200, body: s }
        : { status: 404, body: { error: { message: "No such checkout.session", type: "invalid_request_error" } } };
    }
    if (method === "GET" && path.startsWith("/v1/subscriptions/")) {
      const s = this.subscriptions.get(path.split("/").pop()!);
      return s
        ? { status: 200, body: s }
        : { status: 404, body: { error: { message: "No such subscription", type: "invalid_request_error" } } };
    }
    if (method === "POST" && path === "/v1/refunds") {
      const r = {
        id: id("re"),
        object: "refund",
        payment_intent: f.payment_intent!,
        status: "succeeded",
        amount: f.amount ? Number(f.amount) : null,
      };
      this.refunds.push({ id: r.id, payment_intent: r.payment_intent, idempotencyKey: key });
      return { status: 200, body: r };
    }
    if (method === "POST" && path === "/v1/billing_portal/sessions")
      return {
        status: 200,
        body: {
          id: id("bps"),
          object: "billing_portal.session",
          url: `https://billing.stripe.com/p/session/${id("test")}`,
          customer: f.customer,
        },
      };
    if (method === "GET" && path === "/v1/invoices")
      return {
        status: 200,
        body: { object: "list", data: this.invoices.filter((i) => i.customer === f.customer), has_more: false },
      };
    return {
      status: 404,
      body: { error: { message: `Unrecognized request URL (${method}: ${path})`, type: "invalid_request_error" } },
    };
  }

  /** A signed webhook delivery (body + Stripe-Signature header), as Stripe would POST it. */
  event(
    type: string,
    object: unknown,
    o: { id?: string; secret?: string; t?: number; livemode?: boolean; created?: number } = {},
  ) {
    const body = JSON.stringify({
      id: o.id ?? id("evt"),
      object: "event",
      api_version: "2025-08-27.basil",
      created: o.created ?? Math.floor(Date.now() / 1000),
      livemode: o.livemode ?? false,
      type,
      data: { object },
    });
    return { body, signature: signWebhook(body, o.secret ?? this.webhookSecret, o.t) };
  }

  /** the session after payment (also stored, so a retrieve sees it; its subscription turns active) */
  paid(sessionId: string) {
    const s = this.sessions.get(sessionId)!;
    const out = { ...s, payment_status: "paid", status: "complete" };
    this.sessions.set(sessionId, out);
    if (s.subscription && this.subscriptions.has(s.subscription))
      this.subscriptions.get(s.subscription).status = "active";
    return out;
  }

  addInvoice(customer: string, metadata: Record<string, string>, over: Record<string, unknown> = {}) {
    const inv = {
      id: id("in"),
      object: "invoice",
      customer,
      number: `LC-${this.invoices.length + 1}`,
      status: "paid",
      amount_due: 89_000,
      amount_paid: 89_000,
      currency: "eur",
      hosted_invoice_url: "https://invoice.stripe.com/i/test",
      invoice_pdf: "https://pay.stripe.com/invoice/test/pdf",
      created: Math.floor(Date.now() / 1000),
      metadata,
      ...over,
    };
    this.invoices.push(inv);
    return inv;
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
