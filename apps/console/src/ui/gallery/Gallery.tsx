// Console component gallery (screenshot harness, tools/design): the shared console components in their states, from the real
// files and styles.css. ?theme=light|dark|contrast&lang=en|de. Demo strings are fixture data.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@leadfair/design-tokens/css";
import "../../styles.css";
import { I18nProvider, useI18n } from "../../i18n/index.tsx";
import {
  Button,
  Card,
  Empty,
  Icon,
  NavCount,
  Notice,
  NoteLog,
  PageHeader,
  SyncStatus,
  TextInput,
  type SyncState,
} from "../index.ts";

const q = new URLSearchParams(location.search);
const theme = q.get("theme");
if (theme) document.documentElement.dataset.theme = theme;
try {
  localStorage.setItem("lc.console.lang", q.get("lang") === "de" ? "de" : "en");
} catch {
  /* ignore */
}

function Body() {
  const { lang } = useI18n();
  const de = lang === "de";
  const states: SyncState[] = ["local", "sent", "crm", "needs", "paused", "error"];
  return (
    <main className="main" id="main" style={{ maxWidth: "none" }}>
      <PageHeader
        title={de ? "Komponenten v0.2" : "Components v0.2"}
        sub={de ? "Konsole, aus denselben Tokens wie die App" : "Console, from the same tokens as the app"}
      />
      <div className="grid2" style={{ alignItems: "start" }}>
        <Card title={de ? "Sync-Status" : "Sync status"}>
          <div className="row" data-testid="section-c6-status">
            {states.map((s) => (
              <SyncStatus key={s} state={s} />
            ))}
            <SyncStatus state="crm" crm="HubSpot" />
          </div>
        </Card>
        <Card title={de ? "Navigation mit Zählern" : "Navigation counts"}>
          <ul className="nav" data-testid="section-c8-nav">
            <li>
              <a className="nav-item" href="#review">
                <Icon name="eye" />
                <span>{de ? "Prüfen" : "Review"}</span>
                <NavCount count={12} />
              </a>
            </li>
            <li>
              <a className="nav-item active" href="#errors" aria-current="page">
                <Icon name="sync" />
                <span>{de ? "CRM-Fehler" : "CRM errors"}</span>
                <NavCount count={3} />
              </a>
            </li>
            <li>
              <a className="nav-item" href="#owner">
                <Icon name="team" />
                <span>{de ? "Ohne Zuständigen" : "Needs owner"}</span>
                <NavCount count={140} />
              </a>
            </li>
          </ul>
        </Card>
        <Card title={de ? "Notizen" : "Notes"}>
          <div data-testid="section-c3-notes">
            <NoteLog
              meId="me"
              onSend={() => {}}
              entries={[
                {
                  id: "1",
                  authorId: "jonas",
                  authorName: "Jonas Weber",
                  body: de
                    ? "Interesse an Servoantrieben, Angebot bis Freitag."
                    : "Interested in servo drives, wants an offer by Friday.",
                  at: "2027-04-19T10:14:00Z",
                },
                {
                  id: "2",
                  authorId: "jonas",
                  authorName: "Jonas Weber",
                  body: de ? "Einkauf: Frau Kessler." : "Purchasing: Ms Kessler.",
                  at: "2027-04-19T10:15:00Z",
                },
                {
                  id: "3",
                  authorId: "me",
                  authorName: "Nora Lindqvist",
                  body: de ? "Will Muster für Linie 3." : "Wants samples for line 3.",
                  at: "2027-04-19T10:41:00Z",
                  editedAt: "2027-04-19T10:42:00Z",
                  pending: true,
                },
              ]}
            />
          </div>
        </Card>
        <Card title={de ? "Zustände" : "States"}>
          <div className="stack" data-testid="section-base-states">
            <div className="row">
              <Button variant="primary">{de ? "Jetzt senden" : "Send now"}</Button>
              <Button>{de ? "Abbrechen" : "Cancel"}</Button>
              <Button busy>{de ? "Sendet" : "Sending"}</Button>
              <Button
                disabled
                reason={de ? "Wartet auf Bestätigung per E-Mail." : "Waiting for the visitor to confirm by e-mail."}
              >
                {de ? "Senden" : "Send"}
              </Button>
            </div>
            <TextInput label={de ? "Firma" : "Company"} defaultValue="Kessler Antriebe GmbH" />
            <TextInput
              label="E-Mail"
              defaultValue="a.becker@"
              error={de ? "Gültige E-Mail eingeben." : "Enter a valid e-mail."}
            />
            <Notice tone="warning">
              {de
                ? "HubSpot nicht erreichbar seit 10:42. 38 Leads warten; sie gehen automatisch raus."
                : "HubSpot not reachable since 10:42. 38 leads wait; they go out by themselves."}
            </Notice>
            <Empty>{de ? "Kein Lead wartet auf eine Prüfung." : "No lead waits for a check."}</Empty>
          </div>
        </Card>
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <Body />
    </I18nProvider>
  </StrictMode>,
);
