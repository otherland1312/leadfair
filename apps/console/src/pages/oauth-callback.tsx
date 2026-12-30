// @relation(REQ-F-002, scope=file)
// OAuth return page: the CRM redirects here with ?code&state. Strip them from
// the URL at once (HubSpot has no PKCE; the page sends no referrer), then POST them with the session.
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { useI18n } from "../i18n/index.tsx";
import { navigate } from "../router.tsx";
import { Button, Card, ErrorNotice, PageHeader } from "../ui.tsx";

export function OAuthCallback() {
  const { t } = useI18n();
  const [err, setErr] = useState<unknown>(null);
  const [done, setDone] = useState(false);
  const once = useRef(false);
  useEffect(() => {
    if (once.current) return;
    once.current = true;
    const q = new URLSearchParams(location.search);
    const code = q.get("code");
    const state = q.get("state");
    history.replaceState(null, "", "/console/integrations/callback");
    if (!code || !state) return setErr(new Error(q.get("error_description") ?? q.get("error") ?? "missing code"));
    api("POST", "/api/integrations/oauth/complete", { code, state })
      .then(() => {
        setDone(true);
        setTimeout(() => navigate("/setup?step=4", { replace: true }), 800);
      })
      .catch(setErr);
  }, []);
  return (
    <>
      <PageHeader title={t("crm.title")} />
      <Card>
        <p role="status">{done ? t("crm.callbackDone") : err ? "" : t("crm.callback")}</p>
        <ErrorNotice error={err} />
        {Boolean(err) && <Button onClick={() => navigate("/setup?step=3")}>{t("app.back")}</Button>}
      </Card>
    </>
  );
}
