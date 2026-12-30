// @relation(US-249-AC3, scope=file)
// Notification texts of remote push (UX: "a sentence with the company first"), in the
// member's app language (de default, en). Only the company and the colleague's first name are ever filled in.
import type { SignalKind } from "@leadfair/domain";

export type PushLang = "de" | "en";
type Kind = Exclude<SignalKind, "top_lead">;

interface Vars {
  company: string | null;
  name: string | null;
  booth: string | null;
  /** the owner's "I'm coming" answer to the capturer (a mention signal with dedupe key coming:<signal>) */
  variant?: "coming";
}

const T: Record<PushLang, Record<Kind, (v: Vars) => { title: string; body: string }>> = {
  de: {
    handover: (v) => ({
      title: v.company ?? "Gespräch übergeben",
      body: `${v.name ?? "Jemand"} hat dir ${v.company ? "das Gespräch" : "ein Gespräch"} übergeben`,
    }),
    mention: (v) => ({
      title: v.company ?? "Erwähnung",
      body: `${v.name ?? "Jemand"} hat dich in einer Notiz erwähnt`,
    }),
    help: (v) => ({
      title: v.company ?? "Hilfe am Stand",
      body: `${v.name ?? "Jemand"} braucht Hilfe${v.booth ? ` an Stand ${v.booth}` : " am Stand"}`,
    }),
    // "dein Kunde" (no Denglish), the meaningful part right after the company, short enough for the collapsed view
    key_account: (v) => ({
      title: `${v.company ?? "Ein Kunde"} · dein Kunde`,
      body: `jetzt${v.booth ? ` an Stand ${v.booth}` : " am Stand"}${v.name ? ` bei ${v.name}` : ""}`,
    }),
  },
  en: {
    handover: (v) => ({
      title: v.company ?? "Conversation handed over",
      body: `${v.name ?? "Someone"} handed you ${v.company ? "the conversation" : "a conversation"}`,
    }),
    mention: (v) => ({ title: v.company ?? "Mention", body: `${v.name ?? "Someone"} mentioned you in a note` }),
    help: (v) => ({
      title: v.company ?? "Help at the booth",
      body: `${v.name ?? "Someone"} needs help${v.booth ? ` at booth ${v.booth}` : " at the booth"}`,
    }),
    key_account: (v) => ({
      title: `${v.company ?? "A customer"} · your customer`,
      body: `at ${v.booth ? `booth ${v.booth}` : "the booth"} now, with ${v.name ?? "a colleague"}`,
    }),
  },
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const COMING: Record<PushLang, (v: Vars) => { title: string; body: string }> = {
  de: (v) => ({ title: v.company ?? "Kunde am Stand", body: `${v.name ?? "Der Betreuer"} kommt zum Stand` }),
  en: (v) => ({
    title: v.company ?? "Customer at the booth",
    body: `${v.name ?? "The account owner"} is coming to the booth`,
  }),
};

export function pushText(kind: Kind, lang: PushLang, v: Vars): { title: string; body: string } {
  const f = kind === "mention" && v.variant === "coming" ? COMING[lang] : T[lang][kind];
  const t = f({
    company: v.company ? clip(v.company.trim(), 80) : null,
    name: v.name ? clip(v.name.trim(), 40) : null,
    booth: v.booth ? clip(v.booth.trim(), 20) : null,
  });
  return { title: clip(t.title, 120), body: clip(t.body, 200) };
}

/** Where a tap opens (expo-router path): the hand-over entry, the mentioned note, the help request with "On my way". */
export function pushUrl(kind: Kind, leadId: string | null, sourceId: string): string {
  if (!leadId) return kind === "help" ? `/(tabs)/team?help=${encodeURIComponent(sourceId)}` : "/(tabs)";
  const base = `/conversation/${leadId}`;
  if (kind === "mention") return `${base}?note=${encodeURIComponent(sourceId)}`;
  if (kind === "help") return `${base}?help=${encodeURIComponent(sourceId)}`;
  if (kind === "handover") return `${base}?entry=handover`;
  return `${base}?entry=account`;
}
