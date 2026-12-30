// @relation(REQ-F-090, REQ-F-091, REQ-F-092, scope=file)
// Billing (SPEC-22): prices from the configurable catalogue, the event pass per
// event (Stripe Checkout), entitlements incl. trial and soft-limit overage, seats, invoices, portal.
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { useLocation } from "../router.tsx";
import { useApp } from "../state.tsx";
import { Button, Card, ErrorNotice, Loading, Notice, PageHeader, Pill, Select, useLoad } from "../ui.tsx";

export function Billing() {
  const { t, lang, money, date } = useI18n();
  const { can } = useApp();
  const { query } = useLocation();
  const d = useLoad<any>(() => api("GET", "/api/billing"), []);
  const manage = can("billing.manage");
  const inv = useLoad<any[]>(() => (manage ? api("GET", "/api/billing/invoices") : Promise.resolve([])), [manage]);
  const members = useLoad<any[]>(() => (manage ? api("GET", "/api/members") : Promise.resolve([])), [manage]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [plan, setPlan] = useState<Record<string, string>>({});
  const [seatUser, setSeatUser] = useState("");
  const checkout = query.get("checkout");
  const returned = query.get("licence");
  // after the return from Stripe Checkout the API re-checks the session itself (a lost webhook
  // does not leave a paid pass pending)
  const [reconciling, setReconciling] = useState(false);
  useEffect(() => {
    if (checkout !== "success" || !returned || !manage || !/^[0-9a-f-]{36}$/i.test(returned)) return;
    setReconciling(true);
    api("POST", `/api/billing/licences/${returned}/reconcile`, {})
      .catch(() => undefined)
      .finally(() => {
        setReconciling(false);
        d.reload();
      });
  }, [checkout, returned, manage]);
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorNotice error={d.error} onRetry={d.reload} />;
  const x = d.data;
  const plans: any[] = x.catalogue.plans;
  const passes = plans.filter((p) => p.kind === "event_pass");
  const configured = x.stripe.configured;
  const buy = async (eventId: string) => {
    const p = plan[eventId] ?? passes[0]?.key;
    setBusy(eventId);
    setErr(null);
    try {
      const r = await api<{ url: string }>("POST", "/api/billing/checkout", { plan: p, eventId, locale: lang });
      location.assign(r.url);
    } catch (e) {
      setErr(e);
      setBusy(null);
    }
  };
  const portal = async () => {
    setBusy("portal");
    setErr(null);
    try {
      const r = await api<{ url: string }>("POST", "/api/billing/portal", {});
      location.assign(r.url);
    } catch (e) {
      setErr(e);
      setBusy(null);
    }
  };
  const seat = async (licenceId: string, userId: string, add: boolean) => {
    setBusy(`${licenceId}:${userId}`);
    setErr(null);
    try {
      await api(add ? "PUT" : "DELETE", `/api/billing/licences/${licenceId}/seats/${userId}`);
      d.reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const planName = (p: any) => p.name[lang] ?? p.name.en;
  return (
    <>
      <PageHeader
        title={t("bill.title")}
        sub={t("bill.sub")}
        actions={
          x.stripe.testMode ? (
            <Pill tone="warning" icon="warn">
              {t("bill.testMode")}
            </Pill>
          ) : null
        }
      />
      {checkout === "success" && (
        <Notice tone="success">{reconciling ? t("bill.reconciling") : t("bill.success")}</Notice>
      )}
      {manage && (x.alerts ?? []).length > 0 && (
        <Notice tone="warning">
          <strong>{t("bill.alerts")}</strong>
          <ul className="plain">
            {(x.alerts as any[]).map((a) => (
              <li key={a.id}>{t(`bill.alert.${a.kind}` as Key)}</li>
            ))}
          </ul>
        </Notice>
      )}
      {checkout === "cancelled" && <Notice tone="info">{t("bill.cancelled")}</Notice>}
      {!configured && <Notice tone="warning">{t("err.billing")}</Notice>}
      <ErrorNotice error={err} />
      <Card title={t("bill.plans")}>
        <div className="plans">
          {plans.map((p) => (
            <div key={p.key} className="plan">
              <h3 className="h3">{planName(p)}</h3>
              <p className="price">
                <strong>
                  {money(p.kind === "event_pass" ? p.amountCents : p.amountCentsPerUnit, x.catalogue.currency)}
                </strong>{" "}
                <span className="sub">
                  {p.kind === "event_pass"
                    ? t("bill.perEvent")
                    : t("bill.perMonth", { unit: p.kind === "seat_pool" ? t("bill.seat") : t("bill.device") })}
                </span>
              </p>
              {p.kind === "event_pass" && (
                <p className="sub">
                  {t("bill.includes", { staff: p.staffLimit, devices: p.deviceLimit, grace: p.graceDays })}
                </p>
              )}
            </div>
          ))}
        </div>
        <p className="hint">{t("bill.included", { list: x.catalogue.includes.join(", ") })}</p>
      </Card>
      <Card title={t("bill.events")}>
        <ul className="plain events-billing">
          {x.events.map((e: any) => (
            <li key={e.eventId} className="ev-bill">
              <div>
                <strong>{e.name}</strong>
                <span className="sub">
                  {date(e.startsOn)} – {date(e.endsOn)}
                </span>
                <div className="row tight">
                  {e.via === "event_pass" || e.via === "seat_pool" ? (
                    <Pill tone="solid" icon="check">
                      {t("bill.licensed", { date: date(e.validUntil) })}
                    </Pill>
                  ) : e.via === "trial" ? (
                    <Pill tone="warning" icon="clock">
                      {t("bill.trial", { n: e.trialLeft })}
                    </Pill>
                  ) : (
                    <Pill tone="danger" icon="warn">
                      {t("bill.unlicensed")}
                    </Pill>
                  )}
                  {(e.overage.staff > 0 || e.overage.devices > 0) && (
                    <Pill tone="warning" icon="warn">
                      {t("bill.overage", { staff: e.overage.staff, devices: e.overage.devices })}
                    </Pill>
                  )}
                </div>
              </div>
              {manage && e.via !== "event_pass" && (
                <div className="buy">
                  <Select
                    label={t("bill.choosePlan")}
                    value={plan[e.eventId] ?? passes[0]?.key ?? ""}
                    onChange={(ev) => setPlan({ ...plan, [e.eventId]: ev.target.value })}
                    options={passes.map((p) => ({
                      value: p.key,
                      label: `${planName(p)} · ${money(p.amountCents, x.catalogue.currency)}`,
                    }))}
                  />
                  <Button
                    variant="primary"
                    busy={busy === e.eventId}
                    disabled={!configured || !e.endsOn}
                    reason={!configured ? t("err.billing") : !e.endsOn ? t("bill.needDates") : null}
                    onClick={() => buy(e.eventId)}
                    aria-label={
                      `${t("bill.buyBtn")} – ` +
                      t("bill.buy", {
                        plan: planName(passes.find((p) => p.key === (plan[e.eventId] ?? passes[0]?.key)) ?? passes[0]),
                        event: e.name,
                      })
                    }
                  >
                    {t("bill.buyBtn")}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </Card>
      {x.licences.length > 0 && (
        <Card title={t("bill.licences")}>
          <ul className="plain">
            {x.licences.map((l: any) => {
              const cap = l.kind === "seat_pool" ? l.seats : l.kind === "event_pass" ? l.staffLimit : null;
              const seats = x.seats.filter((s: any) => s.licenceId === l.id);
              return (
                <li key={l.id} className="licence">
                  <div>
                    <strong>{planName(plans.find((p) => p.key === l.planKey) ?? { name: { en: l.planKey } })}</strong> ·{" "}
                    {money(l.amountCents, l.currency)}{" "}
                    <Pill tone={l.status === "active" ? "success" : l.status === "pending" ? "warning" : "neutral"}>
                      {t(`bill.status.${l.status}` as Key)}
                    </Pill>
                    {cap && <span className="sub">{t("bill.seats", { used: l.seatsUsed, max: cap })}</span>}
                  </div>
                  {manage && cap && l.usable && (
                    <div className="row">
                      {seats.map((s: any) => (
                        <Button
                          key={s.userId}
                          variant="ghost"
                          busy={busy === `${l.id}:${s.userId}`}
                          onClick={() => seat(l.id, s.userId, false)}
                          aria-label={`${t("bill.unassign")} ${s.email}`}
                        >
                          {s.email} ×
                        </Button>
                      ))}
                      <Select
                        label={t("bill.assign")}
                        value={seatUser}
                        onChange={(e) => setSeatUser(e.target.value)}
                        options={[
                          { value: "", label: "–" },
                          ...(members.data ?? [])
                            .filter((m) => !seats.some((s: any) => s.userId === m.userId))
                            .map((m) => ({ value: m.userId, label: m.email })),
                        ]}
                      />
                      <Button disabled={!seatUser} onClick={() => seatUser && seat(l.id, seatUser, true)}>
                        {t("app.save")}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}
      {manage && (
        <Card
          title={t("bill.invoices")}
          actions={
            x.hasCustomer && configured ? (
              <Button busy={busy === "portal"} onClick={portal}>
                {t("bill.portal")}
              </Button>
            ) : null
          }
        >
          {inv.loading ? (
            <Loading />
          ) : !inv.data?.length ? (
            <p className="muted">{t("bill.noInvoices")}</p>
          ) : (
            <table className="table">
              <tbody>
                {inv.data.map((i) => (
                  <tr key={i.id}>
                    <td>{i.number ?? i.id}</td>
                    <td>{date(i.issuedAt)}</td>
                    <td>{money(i.amountDue, i.currency)}</td>
                    <td>{i.status}</td>
                    <td>
                      {i.hostedInvoiceUrl && (
                        <a href={i.hostedInvoiceUrl} target="_blank" rel="noopener noreferrer">
                          {t("bill.invoicePdf")}
                        </a>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      )}
    </>
  );
}
