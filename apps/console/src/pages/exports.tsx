// @relation(REQ-F-066, US-335, scope=file)
// Exports: CSV / Excel / vCard per event on every plan, through an authenticated download.
// The files carry rating, contact type, topic, owner and the note log; the page says the file is the
// customer's copy (erasure requests do not reach it). The organiser export import starts here too.
import { useState } from "react";
import { download } from "../api.ts";
import { useI18n } from "../i18n/index.tsx";
import { navigate } from "../router.tsx";
import { useApp } from "../state.tsx";
import { Button, Card, ErrorNotice, Notice, PageHeader, Select, useAnnounce } from "../ui.tsx";

export function Exports() {
  const { t } = useI18n();
  const { events, eventId, can } = useApp();
  const [ev, setEv] = useState(eventId ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  const get = async (ext: "csv" | "xlsx" | "vcf") => {
    setBusy(ext);
    setErr(null);
    try {
      await download(
        `/api/leads.${ext}${ev ? `?event=${ev}` : ""}`,
        `leads-${events.find((e) => e.id === ev)?.slug ?? "all"}.${ext}`,
      );
      say(t("ex.done"));
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {live}
      <PageHeader title={t("ex.title")} sub={t("ex.fields")} />
      <div className="stack">
        <Card>
          <Select
            label={t("app.event")}
            value={ev}
            onChange={(e) => setEv(e.target.value)}
            options={[{ value: "", label: t("app.allEvents") }, ...events.map((e) => ({ value: e.id, label: e.name }))]}
          />
          <div className="row">
            <Button icon="download" busy={busy === "csv"} onClick={() => get("csv")}>
              {t("ex.csv")}
            </Button>
            <Button icon="download" busy={busy === "xlsx"} onClick={() => get("xlsx")}>
              {t("ex.xlsx")}
            </Button>
            <Button icon="download" busy={busy === "vcf"} onClick={() => get("vcf")}>
              {t("ex.vcf")}
            </Button>
          </div>
          <Notice tone="info">{t("ex.copy")}</Notice>
          <ErrorNotice error={err} />
        </Card>
        {can("lead.update") && (
          <Card title={t("ex.importTitle")}>
            <p className="hint">{t("ex.importSub")}</p>
            <Button icon="plus" onClick={() => navigate("/import")}>
              {t("ex.import")}
            </Button>
          </Card>
        )}
      </div>
    </>
  );
}
