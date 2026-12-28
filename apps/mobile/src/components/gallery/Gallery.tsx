// Component gallery (phone side of the screenshot harness): every v0.2 component in its states, rendered with
// react-native-web from the real component files. URL: ?theme=light|dark|contrast&lang=en|de.
// Built by tools/design/build-gallery.mjs and shot per story cluster by tools/design/shoot-gallery.mjs
// (`pnpm design:gallery`). Native-only modules are replaced by shims/ and by the *.web.ts files next to the app code.
// Literal demo strings are fixture data, not UI copy (the gallery is excluded from the string/token lint).
import { useState, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import type { ThemeMode } from "@leadfair/design-tokens";
import type { ContactType } from "@leadfair/design-tokens/vocab";
import { ThemeProvider, typeRole, useTheme } from "../../theme";
import { I18nProvider } from "../../i18n";
import { Toast } from "../Toast";
import { RatingSegment } from "../RatingSegment";
import { TypeChip, TypeSheet } from "../TypeChip";
import { ConversationHint } from "../ConversationHint";
import { NoteComposer, NoteLog } from "../NoteBubble";
import { SyncStatus } from "../SyncStatus";
import { Button } from "../Button";
import { Chip } from "../Chip";
import { TextField } from "../TextField";
import { EmptyState } from "../EmptyState";
import { OfflineBanner } from "../OfflineBanner";
import { ConfirmSheet } from "../BottomSheet";
import { ScanButton } from "../ScanButton";
import type { NoteEntry } from "../model/notes";
import { VisitorFrame, visitorText } from "../VisitorFrame";
import { LeadListItem } from "../LeadListItem";

const NAMES = {
  en: {
    met: "Also met Jonas Weber · 10:14 · Drives",
    add: "Add to Jonas's conversation",
    cap: "Captured",
    typeHint: "Hold the card flat. It captures by itself.",
  },
  de: {
    met: "Auch bei Jonas Weber · 10:14 · Antriebe",
    add: "Zu Jonas' Gespräch hinzufügen",
    cap: "Erfasst",
    typeHint: "Karte flach halten. Wird automatisch erfasst.",
  },
};

function Section({ id, title, children, dark }: { id: string; title: string; children: ReactNode; dark?: boolean }) {
  const t = useTheme();
  return (
    <View
      nativeID={id}
      testID={`section-${id}`}
      style={{
        width: 390,
        padding: t.space[4],
        gap: t.space[3],
        backgroundColor: dark ? t.color.camera : t.color.bg,
        borderRadius: t.radius.lg,
      }}
    >
      <Text
        accessibilityRole="header"
        style={{ ...typeRole(t, "label", "bold"), color: dark ? t.color.onCamera : t.color.muted }}
      >
        {title}
      </Text>
      {children}
    </View>
  );
}

function Body({ lang }: { lang: "en" | "de" }) {
  const t = useTheme();
  const n = NAMES[lang];
  const [type, setType] = useState<ContactType>("prospect");
  const now = "2027-04-19T10:";
  const notes: NoteEntry[] = [
    {
      id: "1",
      authorId: "jonas",
      authorName: "Jonas Weber",
      body:
        lang === "de"
          ? "Interesse an Servoantrieben, Angebot bis Freitag."
          : "Interested in servo drives, wants an offer by Friday.",
      at: `${now}14:00Z`,
    },
    {
      id: "2",
      authorId: "jonas",
      authorName: "Jonas Weber",
      body: lang === "de" ? "Ansprechpartner Einkauf: Frau Kessler." : "Purchasing contact: Ms Kessler.",
      at: `${now}15:00Z`,
    },
    {
      id: "3",
      authorId: "me",
      authorName: "Nora Lindqvist",
      body:
        lang === "de" ? "War heute nochmal da. Will Muster für Linie 3." : "Came back today. Wants samples for line 3.",
      at: `${now}41:00Z`,
      editedAt: `${now}42:00Z`,
    },
    {
      id: "4",
      authorId: "me",
      authorName: "Nora Lindqvist",
      body: lang === "de" ? "Termin im Mai." : "Meeting in May.",
      at: `${now}42:00Z`,
      pending: true,
    },
  ];
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: t.space[6],
        padding: t.space[6],
        backgroundColor: t.color.surfaceSunken,
      }}
    >
      <Section id="c2-toast" title="Toast v2 on the camera" dark>
        <Toast
          toast={{
            kind: "capture",
            title: n.cap,
            name: { text: "Anna Becker", provisional: true },
            sub: "Kessler Antriebe GmbH",
            action: { label: lang === "de" ? "Rückgängig" : "Undo", onPress: () => {} },
          }}
          onDone={() => {}}
          onCamera
          slots={{ type: <TypeChip value={type} onChange={setType} /> }}
        />
        <Toast
          toast={{
            kind: "capture",
            title: n.cap,
            name: { text: "Maschinenbau Müller-Lüdenscheidt GmbH & Co. KG" },
            action: { label: lang === "de" ? "Rückgängig" : "Undo", onPress: () => {} },
          }}
          onDone={() => {}}
          onCamera
          slots={{ type: <TypeChip value="customer" onChange={() => {}} /> }}
          reserveHint
        />
        <Toast
          toast={{
            kind: "error",
            title:
              lang === "de"
                ? "Karte nicht lesbar. Näher ran oder Licht an."
                : "Card not readable. Move closer or turn on the light.",
            action: { label: lang === "de" ? "Nochmal" : "Try again", onPress: () => {} },
          }}
          onDone={() => {}}
          onCamera
        />
        <View style={{ alignItems: "center" }}>
          <ScanButton label="Capture" flashKey={0} onPress={() => {}} />
        </View>
      </Section>
      <Section id="c3-hint" title="Conversation hint in the toast">
        <Toast
          toast={{
            kind: "capture",
            title: n.cap,
            name: { text: "Anna Becker" },
            action: { label: lang === "de" ? "Rückgängig" : "Undo", onPress: () => {} },
          }}
          onDone={() => {}}
          slots={{
            type: <TypeChip value="prospect" onChange={() => {}} />,
            hint: <ConversationHint text={n.met} actionLabel={n.add} onAction={() => {}} />,
          }}
        />
      </Section>
      <Section id="c3-notes" title="Note log + composer">
        <View style={{ height: 470, backgroundColor: t.color.bg }}>
          <NoteLog entries={notes} meId="me" formatTime={(iso) => iso.slice(11, 16)} onMore={() => {}} />
        </View>
        <NoteComposer onSend={() => {}} />
        <NoteLog entries={[]} meId="me" formatTime={(i) => i} testID="note-log-empty" />
      </Section>
      <Section id="c5-rating" title="Rating + type">
        <RatingSegment value={null} onChange={() => {}} testID="rating-empty" />
        <RatingSegment value="A" onChange={() => {}} testID="rating-a" />
        <RatingSegment value="C" onChange={() => {}} size="min" testID="rating-c" />
        <View style={{ flexDirection: "row", gap: t.space[2], flexWrap: "wrap" }}>
          {(["prospect", "customer", "competitor", "applicant", "press", "other"] as const).map((ty) => (
            <TypeChip key={ty} value={ty} onChange={() => {}} testID={`type-chip-${ty}`} />
          ))}
        </View>
      </Section>
      <Section id="c6-status" title="Sync status (one vocabulary)">
        {(["local", "sent", "crm", "needs", "paused"] as const).map((s) => (
          <View key={s} style={{ flexDirection: "row", flexWrap: "wrap", gap: t.space[3], alignItems: "center" }}>
            <SyncStatus state={s} count={s === "needs" ? 2 : undefined} />
            <SyncStatus state={s} variant="solid" testID={`sync-${s}-solid`} />
            <SyncStatus state={s} variant="inline" testID={`sync-${s}-inline`} />
          </View>
        ))}
        <OfflineBanner banner={{ kind: "offline", unsent: 3 }} />
        <OfflineBanner banner={{ kind: "online", sent: 3 }} />
        <OfflineBanner banner={{ kind: "needs", count: 5 }} onView={() => {}} />
      </Section>
      <Section id="base-states" title="Base components · states">
        <Button label={lang === "de" ? "Lead abschließen" : "Complete lead"} icon="checkmark" onPress={() => {}} />
        <View style={{ flexDirection: "row", gap: t.space[3] }}>
          <Button label={lang === "de" ? "Entwurf" : "Draft"} variant="secondary" onPress={() => {}} flex={1} />
          <Button label={lang === "de" ? "Senden" : "Send"} loading onPress={() => {}} flex={1} />
        </View>
        <View style={{ flexDirection: "row", gap: t.space[3] }}>
          <Button label={lang === "de" ? "Gesperrt" : "Blocked"} disabled onPress={() => {}} flex={1} />
          <Button label={lang === "de" ? "Löschen" : "Delete"} variant="danger-secondary" onPress={() => {}} flex={1} />
        </View>
        <View style={{ flexDirection: "row", gap: t.space[2], flexWrap: "wrap" }}>
          <Chip label={lang === "de" ? "Antriebe" : "Drives"} selected onPress={() => {}} />
          <Chip label="Software" selected={false} onPress={() => {}} />
          <Chip label={lang === "de" ? "Pflicht" : "Required"} selected={false} error onPress={() => {}} />
          <Chip label="Service" selected={false} disabled onPress={() => {}} />
        </View>
        <TextField label={lang === "de" ? "Firma" : "Company"} value="Kessler Antriebe GmbH" onChange={() => {}} />
        <TextField
          label="E-Mail"
          value="a.becker@kessler-antr1ebe.de"
          check={lang === "de" ? "Bitte prüfen" : "Please check"}
          onChange={() => {}}
        />
        <TextField
          label={lang === "de" ? "Nachname" : "Last name"}
          value=""
          required
          error={lang === "de" ? "Pflichtfeld" : "Required"}
          onChange={() => {}}
        />
        <TextField
          label={lang === "de" ? "Erfasst von" : "Captured by"}
          value="Jonas Weber"
          disabled
          onChange={() => {}}
        />
      </Section>
      <Section id="c4-visitor" title="Visitor frame (a different room)">
        <View style={{ height: 560, borderRadius: t.radius.lg, overflow: "hidden" }}>
          <VisitorFrame lang={lang} onLang={() => {}} onGiveBack={() => {}}>
            <Text style={visitorText(t)}>
              {lang === "de"
                ? "Dürfen wir Ihnen das Angebot und gelegentlich Neuigkeiten per E-Mail senden?"
                : "May we e-mail you the offer and occasional news?"}
            </Text>
            <Text style={{ ...visitorText(t), color: t.color.muted }}>
              {lang === "de"
                ? "Widerruf jederzeit per Link in jeder E-Mail."
                : "You can withdraw any time with the link in every e-mail."}
            </Text>
          </VisitorFrame>
        </View>
      </Section>
      <Section id="c6-list" title="List rows + banner overlay">
        <View
          style={{
            backgroundColor: t.color.bg,
            borderRadius: t.radius.md,
            overflow: "hidden",
            paddingTop: t.touch.booth,
          }}
        >
          <OfflineBanner banner={{ kind: "offline", unsent: 1 }} overlay />
          {(
            [
              {
                id: "1",
                first_name: "Anna",
                last_name: "Becker",
                company: "Kessler Antriebe GmbH",
                status: "local",
                missing: 2,
                crm: null,
              },
              {
                id: "2",
                first_name: "Jonas",
                last_name: "Weber",
                company: "Weber & Söhne",
                status: "synced",
                missing: 0,
                crm: null,
              },
              {
                id: "3",
                first_name: "Marta",
                last_name: "Kowalska",
                company: "Maschinenbau Müller-Lüdenscheidt GmbH & Co. KG",
                status: "crm",
                missing: 0,
                crm: "synced",
              },
              {
                id: "4",
                first_name: "Lukas",
                last_name: "Schulz",
                company: "Firma 4 AG",
                status: "error",
                missing: 0,
                crm: "error",
              },
            ] as const
          ).map((r) => (
            <LeadListItem
              key={r.id}
              item={{
                row: {
                  id: r.id,
                  first_name: r.first_name,
                  last_name: r.last_name,
                  company: r.company,
                  captured_at: "2027-04-19T10:14:00Z",
                  crm_status: r.crm,
                } as never,
                status: r.status,
                missing: r.missing,
                needsYou: false,
              }}
              score={null}
              onPress={() => {}}
            />
          ))}
        </View>
      </Section>
      <Section id="empty" title="Empty state">
        <EmptyState
          icon="albums-outline"
          title={lang === "de" ? "Noch keine Leads" : "No leads yet"}
          body={lang === "de" ? "Auf das Badge halten. Fertig." : "Point at a badge. That's it."}
          cta={{ label: lang === "de" ? "Ersten Lead scannen" : "Scan first lead", onPress: () => {} }}
        />
      </Section>
      <TypeSheet
        open={new URLSearchParams(location.search).has("sheet")}
        value="customer"
        onClose={() => {}}
        onPick={() => {}}
      />
      <ConfirmSheet
        open={new URLSearchParams(location.search).has("confirm")}
        title={lang === "de" ? "Diesen Lead löschen?" : "Delete this lead?"}
        body={
          lang === "de"
            ? "Schon in HubSpot: hier und aus der Messe entfernt. Der HubSpot-Eintrag bleibt."
            : "Already in HubSpot: removed here and from the event. The HubSpot record stays."
        }
        confirmLabel={lang === "de" ? "Löschen" : "Delete"}
        cancelLabel={lang === "de" ? "Behalten" : "Keep"}
        destructive
        onConfirm={() => {}}
        onCancel={() => {}}
        testID="confirm"
      />
    </View>
  );
}

export function Gallery() {
  const q = new URLSearchParams(location.search);
  const mode = (q.get("theme") ?? "light") as ThemeMode;
  const lang = q.get("lang") === "de" ? "de" : "en";
  return (
    <ThemeProvider mode={mode}>
      <I18nProvider>
        <ScrollView>
          <Body lang={lang} />
        </ScrollView>
      </I18nProvider>
    </ThemeProvider>
  );
}
