// @relation(REQ-F-066, scope=file)
// Export on all plans: CSV, Excel (XLSX) and vCard, from one row model. Every report of
// the selection with all contact fields, score, consent, notes, every questionnaire answer and the
// CRM sync state. No dependency: the XLSX writer is a minimal SpreadsheetML package (zip below).
import { crc32, deflateRawSync } from "node:zlib";
import { CONTACT_FIELD_KEYS, type Lead, type Questionnaire, type SyncState } from "@leadfair/domain";
import { effectiveAnswers, score } from "@leadfair/questionnaire-engine";
import type { Queryable } from "@leadfair/db";
import { ratingConfigOf, ratingLevel } from "@leadfair/design-tokens/vocab";

export interface ExportLead {
  lead: Lead;
  eventId: string;
  sync: SyncState;
  /** The derived marketing permission (lead_marketing_permission); absent = no permission */
  marketingPermission?: boolean;
  /** The capturer as shown, null while per-person statistics are off */
  capturedByShown?: string | null;
  // @relation(US-335, US-218-AC3, scope=range_start)
  /** The conversation columns and the shared note log */
  conversation?: ExportConversation;
  // @relation(US-335, US-218-AC3, scope=range_end)
}
export interface ExportConversation {
  /** The level's CRM value on the event's scale (null: unrated, switched off, unknown key) */
  rating: string | null;
  /** unset = prospect */
  contactType: string;
  intention: string | null;
  /** The owner's display name, never an id */
  owner: string | null;
  /** note entries, oldest first: "author · time: text" */
  notes: string[];
}

/**
 * Reads rating, contact type, intention, owner and the shared note log for the exported rows. Owner-only
 * legacy entries (`origin = 'legacy'`) are already in `notes` (lead.notes), so only the other live entries are added.
 * Never per-person counts: one row per conversation, as before.
 */
export async function withConversation<T extends { lead: { id: string } }>(
  q: Queryable,
  tenantId: string,
  rows: T[],
): Promise<(T & { conversation: ExportConversation })[]> {
  const ids = rows.map((r) => r.lead.id);
  const conv = new Map<string, ExportConversation>();
  if (ids.length) {
    for (const r of (
      await q.query(
        `select l.id, l.rating, (select e.rating from event e where e.tenant_id = l.tenant_id and e.id = l.event_id) as rating_cfg, l.contact_type, l.intention, case when l.owner_source = 'unrouted' then null else l.owner_label end as owner,
              coalesce((select array_agg(n.author_label || ' · ' || to_char(n.created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ': ' || n.body order by n.created_at, n.id)
                        from note_entry n where n.tenant_id = l.tenant_id and n.lead_id = l.id and n.deleted_at is null and n.body <> '' and coalesce(n.origin, '') <> 'legacy'), '{}') as notes
       from lead l where l.tenant_id = $1 and l.id = any($2::uuid[])`,
        [tenantId, ids],
      )
    ).rows)
      conv.set(r.id, {
        rating: r.rating ? (ratingLevel(ratingConfigOf(r.rating_cfg), r.rating)?.crm_value ?? null) : null,
        contactType: r.contact_type ?? "prospect",
        intention: r.intention ?? null,
        owner: r.owner ?? null,
        notes: r.notes ?? [],
      });
  }
  return rows.map((r) => ({
    ...r,
    conversation: conv.get(r.lead.id) ?? {
      rating: null,
      contactType: "prospect",
      intention: null,
      owner: null,
      notes: [],
    },
  }));
}
export interface ExportEvent {
  id: string;
  name: string;
  questionnaire: Questionnaire;
}

type Cell = string | number | boolean | null;
export interface Table {
  header: string[];
  rows: Cell[][];
}

const answerText = (v: unknown): Cell =>
  v === undefined || v === null
    ? null
    : Array.isArray(v)
      ? v.join("; ")
      : typeof v === "boolean"
        ? v
          ? "yes"
          : "no"
        : (v as string | number);

export function exportTable(leads: readonly ExportLead[], events: ReadonlyMap<string, ExportEvent>): Table {
  // answer columns: union over the exported events, in questionnaire order
  const questions: { id: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const ev of events.values())
    for (const q of ev.questionnaire.questions)
      if (!seen.has(q.id)) {
        seen.add(q.id);
        questions.push({ id: q.id, label: q.label });
      }
  const header = [
    "leadId",
    "capturedAt",
    "completedAt",
    "event",
    "source",
    "capturedBy",
    ...CONTACT_FIELD_KEYS,
    "score",
    "consentMarketingEmail",
    "consentCapturedAt",
    "consentNoticeVersion",
    "notes",
    ...questions.map((q) => `${q.label} (${q.id})`),
    "sync",
    "crmId",
    "rating",
    "contactType",
    "intention",
    "owner",
    "noteLog",
  ];
  const rows = leads.map((l): Cell[] => {
    const ev = events.get(l.eventId);
    const c = l.lead.contact;
    return [
      l.lead.id,
      l.lead.capturedAt,
      l.lead.completedAt ?? null,
      ev?.name ?? null,
      l.lead.source,
      l.capturedByShown === undefined ? l.lead.capturedBy : l.capturedByShown,
      ...CONTACT_FIELD_KEYS.map((k) => c[k] ?? null),
      ev ? score(ev.questionnaire, l.lead).score : null,
      l.lead.consent ? l.marketingPermission === true : null,
      l.lead.consent?.capturedAt ?? null,
      l.lead.consent?.noticeVersion ?? null,
      l.lead.notes ?? null,
      // answers of hidden branches are not exported (same as the CRM push)
      ...questions.map((q) => answerText((ev ? effectiveAnswers(ev.questionnaire, l.lead.answers) : {})[q.id])),
      l.sync.status,
      l.sync.status === "synced" ? l.sync.crmId : null,
      // @relation(US-335, scope=range_start)
      // appended, so existing column positions stay
      l.conversation?.rating ?? null,
      // @relation(US-335, scope=range_end)
      l.conversation?.contactType ?? null,
      l.conversation?.intention ?? null,
      l.conversation?.owner ?? null,
      l.conversation?.notes.length ? l.conversation.notes.join("\n") : null,
    ];
  });
  return { header, rows };
}

// ---------------------------------------------------------------- CSV (RFC 4180, UTF-8 BOM for Excel)
/** Neutralise spreadsheet formula injection (=, +, -, @, tab, CR at the start of a cell). */
// phone numbers (+49 511 ...) stay raw; = and @ always, + and - only when more than a number follows
const FORMULA = /^(?:[=@\t\r]|[+-](?![\d ()./-]*$))/;
const csvCell = (v: Cell) => {
  const s = String(v ?? "");
  return `"${(FORMULA.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
};
export function toCsv(t: Table): string {
  return [t.header, ...t.rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
}

// ---------------------------------------------------------------- vCard 3.0 (RFC 2426)
// CR alone, LF alone and CRLF all become \n, so no value can start a new property
const vEsc = (s: string) =>
  s
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
/** fold lines longer than 75 octets (UTF-8), never inside a multi-byte character */
function fold(line: string): string {
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

export function toVcf(leads: readonly ExportLead[], events: ReadonlyMap<string, ExportEvent>): string {
  const cards: string[] = [];
  for (const l of leads) {
    const c = l.lead.contact;
    const ev = events.get(l.eventId);
    const fn = [c.firstName, c.lastName].filter(Boolean).join(" ") || c.company || c.email || "Unknown";
    const lines = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      `N:${vEsc(c.lastName ?? "")};${vEsc(c.firstName ?? "")};;;`,
      `FN:${vEsc(fn)}`,
    ];
    if (c.company) lines.push(`ORG:${vEsc(c.company)}`);
    if (c.jobTitle) lines.push(`TITLE:${vEsc(c.jobTitle)}`);
    if (c.email) lines.push(`EMAIL;TYPE=INTERNET,WORK:${vEsc(c.email)}`);
    if (c.phone) lines.push(`TEL;TYPE=WORK,VOICE:${vEsc(c.phone)}`);
    if (c.mobile) lines.push(`TEL;TYPE=CELL:${vEsc(c.mobile)}`);
    if (c.street || c.city || c.zip || c.country)
      lines.push(
        `ADR;TYPE=WORK:;;${vEsc(c.street ?? "")};${vEsc(c.city ?? "")};;${vEsc(c.zip ?? "")};${vEsc(c.country ?? "")}`,
      );
    if (c.website) lines.push(`URL:${vEsc(c.website)}`);
    const note = [
      ev ? `Event: ${ev.name}` : null,
      ev ? `Score: ${score(ev.questionnaire, l.lead).score}/100` : null,
      `Marketing email consent: ${l.marketingPermission ? `yes, confirmed by e-mail (booth ${l.lead.consent?.capturedAt}, notice ${l.lead.consent?.noticeVersion})` : l.lead.consent?.marketingEmail ? "not yet (given at the booth, e-mail confirmation open or withdrawn)" : "no"}`,
      l.conversation?.rating ? `Rating: ${l.conversation.rating}` : null,
      l.conversation ? `Contact type: ${l.conversation.contactType}` : null,
      l.conversation?.intention ? `Intention: ${l.conversation.intention}` : null,
      l.conversation?.owner ? `Owner: ${l.conversation.owner}` : null,
      ...(ev
        ? ((a) =>
            ev.questionnaire.questions
              .filter((q) => a[q.id] !== undefined)
              .map((q) => `${q.label}: ${answerText(a[q.id])}`))(effectiveAnswers(ev.questionnaire, l.lead.answers))
        : []),
      l.lead.notes ? `Notes: ${l.lead.notes}` : null,
      ...(l.conversation?.notes ?? []).map((n) => `Note: ${n}`),
    ].filter(Boolean);
    lines.push(`NOTE:${vEsc(note.join("\n"))}`, `REV:${l.lead.capturedAt}`, `UID:urn:uuid:${l.lead.id}`, "END:VCARD");
    cards.push(lines.map(fold).join("\r\n"));
  }
  return cards.length ? `${cards.join("\r\n")}\r\n` : "";
}

// ---------------------------------------------------------------- XLSX (Office Open XML SpreadsheetML)

const xmlEsc = (s: string) =>
  s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const colName = (i: number) => {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};
function cellXml(v: Cell, ref: string, style = 0): string {
  const s = style ? ` s="${style}"` : "";
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number" && Number.isFinite(v)) return `<c r="${ref}"${s}><v>${v}</v></c>`;
  if (typeof v === "boolean") return `<c r="${ref}"${s} t="b"><v>${v ? 1 : 0}</v></c>`;
  // inline strings are never evaluated as formulas
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${xmlEsc(String(v).slice(0, 32_767))}</t></is></c>`;
}

export function toXlsx(t: Table, sheet = "Leads"): Buffer {
  const rows = [t.header, ...t.rows]
    .map(
      (r, ri) =>
        `<row r="${ri + 1}">${r.map((v, ci) => cellXml(v, `${colName(ci)}${ri + 1}`, ri === 0 ? 1 : 0)).join("")}</row>`,
    )
    .join("");
  const dim = `A1:${colName(Math.max(0, t.header.length - 1))}${t.rows.length + 1}`;
  const files: [string, string][] = [
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlEsc(sheet.slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ],
    [
      "xl/styles.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`,
    ],
    [
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="${dim}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>${rows}</sheetData><autoFilter ref="${dim}"/></worksheet>`,
    ],
  ];
  return zip(files.map(([name, s]) => [name, Buffer.from(s, "utf8")]));
}

/** Minimal zip writer (deflate, no zip64): enough for an XLSX package. */
export function zip(entries: [string, Buffer][]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const comp = deflateRawSync(data);
    const crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(0x0800, 6); // UTF-8 names
    h.writeUInt16LE(8, 8); // deflate
    h.writeUInt16LE(DOS_TIME, 10);
    h.writeUInt16LE(DOS_DATE, 12);
    h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(comp.length, 18);
    h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(nameBuf.length, 26);
    local.push(h, nameBuf, comp);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(8, 10);
    c.writeUInt16LE(DOS_TIME, 12);
    c.writeUInt16LE(DOS_DATE, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(comp.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}
