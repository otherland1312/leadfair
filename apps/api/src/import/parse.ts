// @relation(US-316, scope=file)
// Organiser export files: CSV (any of , ; tab, UTF-8 or Windows-1252, as Excel writes them) and
// XLSX (first sheet). The files are untrusted (upload parsing, XLSX bombs):
//   - hard caps on file size, rows, columns and cell length; the caller caps the upload at 10 MB
//   - XLSX: own zip reader, no dependency. Only the parts we need are inflated, each with a hard output
//     cap (zlib maxOutputLength), whatever the zip header claims; entry count and the total are capped too
//   - XML is read with bounded regular expressions, never by an XML parser: no DTD, no entities beyond
//     the five predefined ones and numeric references, nothing is fetched
// Output: a header row and data rows of plain strings (control characters removed, trimmed).
import { inflateRawSync } from "node:zlib";

export const LIMITS = {
  fileBytes: 10 * 1024 * 1024,
  rows: 5000,
  columns: 60,
  cellChars: 500,
  /** per inflated XLSX part */
  partBytes: 40 * 1024 * 1024,
  /** all inflated XLSX parts together */
  totalBytes: 80 * 1024 * 1024,
  zipEntries: 2000,
};

export class ImportFileError extends Error {
  readonly code:
    | "too_big"
    | "too_many_rows"
    | "too_many_columns"
    | "empty"
    | "not_a_table"
    | "bad_xlsx"
    | "encrypted"
    | "unsupported";
  constructor(code: ImportFileError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export interface ParsedTable {
  headers: string[];
  rows: string[][];
  /** rows beyond LIMITS.rows are not read; the caller reports that */
  truncated: boolean;
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const clean = (s: string) =>
  s
    .replace(CONTROL, "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, LIMITS.cellChars);

export function detectKind(name: string, bytes: Uint8Array): "csv" | "xlsx" {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return "xlsx";
  // OLE2 container: legacy .xls or a password-protected .xlsx
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0)
    throw new ImportFileError(
      /\.xlsx$/i.test(name) ? "encrypted" : "unsupported",
      /\.xlsx$/i.test(name) ? "the Excel file is password-protected" : "old Excel format (.xls)",
    );
  return "csv";
}

export function parseFile(kind: "csv" | "xlsx", bytes: Uint8Array): ParsedTable {
  if (bytes.length > LIMITS.fileBytes) throw new ImportFileError("too_big", "file larger than 10 MB");
  const grid = kind === "xlsx" ? readXlsx(bytes) : readCsv(decodeText(bytes));
  return toTable(grid);
}

function toTable(grid: { rows: string[][]; truncated: boolean }): ParsedTable {
  const rows = grid.rows.map((r) => r.map(clean));
  // the header is the first row with at least two non-empty cells (some exports start with a title line)
  // (a title line may contain a separator too: the header is the first row as wide as the widest early row)
  const filled = (r: string[]) => r.filter((c) => c !== "").length;
  const widest = Math.max(0, ...rows.slice(0, 10).map(filled));
  const h = widest >= 2 ? rows.findIndex((r) => filled(r) === widest) : -1;
  if (h === -1)
    throw new ImportFileError(
      rows.length ? "not_a_table" : "empty",
      rows.length ? "no header row with at least two columns" : "the file is empty",
    );
  const width = Math.max(...rows.slice(h).map((r) => r.length));
  if (width > LIMITS.columns) throw new ImportFileError("too_many_columns", `more than ${LIMITS.columns} columns`);
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => r[i] ?? "");
  const headers = pad(rows[h]!).map((x, i) => x || `#${i + 1}`);
  const data = rows
    .slice(h + 1)
    .filter((r) => r.some((c) => c !== ""))
    .map(pad);
  if (!data.length) throw new ImportFileError("empty", "the file has a header but no rows");
  return { headers, rows: data, truncated: grid.truncated };
}

// ---------------------------------------------------------------- CSV
export function decodeText(bytes: Uint8Array): string {
  let b = bytes;
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
  else if ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff))
    return new TextDecoder(b[0] === 0xff ? "utf-16le" : "utf-16be").decode(b.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    // German Excel "CSV (Trennzeichen-getrennt)" writes Windows-1252
    return new TextDecoder("windows-1252").decode(b);
  }
}

/** The separator that splits the first lines most consistently (outside quotes). */
export function detectSeparator(text: string): string {
  const lines = text.split(/\r\n|\n|\r/, 6).filter((l) => l.trim());
  let best = ",";
  let bestScore = -1;
  for (const sep of [";", ",", "\t", "|"]) {
    const counts = lines.map((l) => {
      let n = 0;
      let q = false;
      for (const ch of l) {
        if (ch === '"') q = !q;
        else if (ch === sep && !q) n++;
      }
      return n;
    });
    // the most frequent non-zero count wins (a quoted line break or a title line spoils "every line")
    const freq = new Map<number, number>();
    for (const n of counts) if (n > 0) freq.set(n, (freq.get(n) ?? 0) + 1);
    const top = [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0];
    const score = top ? top[1] * 100 + top[0] : 0;
    if (score > bestScore) {
      best = sep;
      bestScore = score;
    }
  }
  return best;
}

export function readCsv(text: string, sep = detectSeparator(text)): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  let truncated = false;
  const push = () => {
    row.push(cell.length > LIMITS.cellChars * 4 ? cell.slice(0, LIMITS.cellChars * 4) : cell);
    cell = "";
    if (row.length > LIMITS.columns * 2)
      throw new ImportFileError("too_many_columns", `more than ${LIMITS.columns} columns`);
  };
  const endRow = () => {
    push();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else if (cell.length < LIMITS.cellChars * 4) cell += ch;
      continue;
    }
    if (ch === '"' && cell === "") q = true;
    else if (ch === sep) push();
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRow();
      // +2: the header and one title line may precede the data
      if (rows.length > LIMITS.rows + 2) {
        truncated = i + 1 < text.length;
        return { rows, truncated };
      }
    } else if (cell.length < LIMITS.cellChars * 4) cell += ch;
  }
  if (cell !== "" || row.length) endRow();
  return { rows, truncated };
}

// ---------------------------------------------------------------- XLSX (zip + SpreadsheetML)
interface ZipEntry {
  name: string;
  method: number;
  compressed: number;
  offset: number;
  flags: number;
}

function zipEntries(b: Buffer): ZipEntry[] {
  // end of central directory: last 22..65557 bytes
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ImportFileError("bad_xlsx", "not a valid Excel file (zip end record missing)");
  const count = b.readUInt16LE(eocd + 10);
  const cdOffset = b.readUInt32LE(eocd + 16);
  if (count > LIMITS.zipEntries) throw new ImportFileError("bad_xlsx", "the Excel file has too many parts");
  const out: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50)
      throw new ImportFileError("bad_xlsx", "not a valid Excel file (zip directory)");
    const flags = b.readUInt16LE(p + 8);
    const method = b.readUInt16LE(p + 10);
    const compressed = b.readUInt32LE(p + 20);
    const nameLen = b.readUInt16LE(p + 28);
    const extraLen = b.readUInt16LE(p + 30);
    const commentLen = b.readUInt16LE(p + 32);
    const offset = b.readUInt32LE(p + 42);
    const name = b.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    out.push({ name, method, compressed, offset, flags });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function readEntry(b: Buffer, e: ZipEntry, budget: { left: number }): string {
  if (e.flags & 1) throw new ImportFileError("encrypted", "the Excel file is password-protected");
  const p = e.offset;
  if (p + 30 > b.length || b.readUInt32LE(p) !== 0x04034b50)
    throw new ImportFileError("bad_xlsx", "not a valid Excel file (zip entry)");
  const start = p + 30 + b.readUInt16LE(p + 26) + b.readUInt16LE(p + 28);
  const data = b.subarray(start, start + e.compressed);
  if (start + e.compressed > b.length) throw new ImportFileError("bad_xlsx", "not a valid Excel file (truncated)");
  const cap = Math.min(LIMITS.partBytes, budget.left);
  let out: Buffer;
  if (e.method === 0) out = data;
  else if (e.method === 8) {
    try {
      out = inflateRawSync(data, { maxOutputLength: cap + 1 });
    } catch (x) {
      if (
        (x as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ||
        /Cannot create a Buffer larger|maxOutputLength/i.test(String((x as Error).message))
      )
        throw new ImportFileError("too_big", "the Excel file unpacks to more than we read");
      throw new ImportFileError("bad_xlsx", "not a valid Excel file (compressed part)");
    }
  } else throw new ImportFileError("bad_xlsx", "unsupported compression in the Excel file");
  if (out.length > cap) throw new ImportFileError("too_big", "the Excel file unpacks to more than we read");
  budget.left -= out.length;
  return out.toString("utf8");
}

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export function xmlText(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/g, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    }
    return ENT[e] ?? m;
  });
}

/** text of all <t> elements inside a fragment (rich text runs are concatenated; phonetic runs skipped) */
const runs = (frag: string) => {
  const noPhonetic = frag.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
  let out = "";
  for (const m of noPhonetic.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out += xmlText(m[1]!);
  return out;
};

const colIndex = (ref: string) => {
  const letters = /^([A-Z]{1,3})/.exec(ref)?.[1];
  if (!letters) return -1;
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

/** Per cell style (cellXfs index): how to show a number: date, zero-padded, or plain. */
type NumFmt = { kind: "date" | "datetime" | "pad" | "plain"; width?: number } | undefined;
const BUILTIN_DATE = new Set([
  14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

export function numberFormats(styles: string | null): NumFmt[] {
  if (!styles) return [];
  const custom = new Map<number, string>();
  for (const m of styles.matchAll(/<numFmt\b[^>]*\bnumFmtId="(\d{1,4})"[^>]*\bformatCode="([^"]{0,200})"/g))
    custom.set(Number(m[1]), xmlText(m[2]!));
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? "";
  return [...xfs.matchAll(/<xf\b([^>]*?)\/?>/g)].map((m) => {
    const id = Number(/\bnumFmtId="(\d{1,4})"/.exec(m[1]!)?.[1] ?? 0);
    const code = custom.get(id);
    if (code !== undefined) {
      const bare = code.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, "");
      if (/^0+$/.test(bare)) return { kind: "pad", width: bare.length };
      if (/[dy]/i.test(bare) || /m{1,4}/i.test(bare.replace(/[hs]:?m+|m+:?s/gi, "")))
        return { kind: /[hs]/i.test(bare) ? "datetime" : "date" };
      return { kind: "plain" };
    }
    if (BUILTIN_DATE.has(id)) return { kind: id === 22 || (id >= 45 && id <= 47) ? "datetime" : "date" };
    return { kind: "plain" };
  });
}

/** a numeric cell as the person saw it: no exponent for IDs, leading zeros from "00000" formats, dates as ISO */
export function numberText(v: string, f: NumFmt): string {
  const x = Number(v);
  if (!Number.isFinite(x)) return v;
  if (f?.kind === "date" || f?.kind === "datetime") {
    const d = new Date(Math.round((x - 25569) * 86_400_000));
    if (Number.isNaN(d.getTime())) return v;
    const iso = d.toISOString();
    return f.kind === "date" && Math.abs(x - Math.round(x)) < 1e-9
      ? iso.slice(0, 10)
      : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
  }
  let out = v;
  if (Number.isInteger(x) || /e/i.test(v)) {
    // Excel keeps 15 significant digits; show them as digits (1.0023400000000001E+17 -> 100234000000000000)
    const r = Number(x.toPrecision(15));
    out =
      Number.isInteger(r) && Math.abs(r) >= 1e15 ? BigInt(r).toString() : Number.isInteger(r) ? String(r) : String(r);
  }
  if (f?.kind === "pad" && /^\d+$/.test(out) && out.length < f.width!) out = out.padStart(f.width!, "0");
  return out;
}

export function readXlsx(bytes: Uint8Array): { rows: string[][]; truncated: boolean } {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = zipEntries(b);
  const byName = new Map(entries.map((e) => [e.name.replace(/^\//, ""), e]));
  const budget = { left: LIMITS.totalBytes };
  const get = (n: string) => {
    const e = byName.get(n);
    return e ? readEntry(b, e, budget) : null;
  };
  if (byName.has("EncryptedPackage") || byName.has("EncryptionInfo"))
    throw new ImportFileError("encrypted", "the Excel file is password-protected");
  // the first sheet of the workbook (not alphabetically the first part)
  let sheetPath = "xl/worksheets/sheet1.xml";
  const wb = get("xl/workbook.xml");
  const rels = get("xl/_rels/workbook.xml.rels");
  if (wb && rels) {
    const rid = /<sheet\b[^>]*\br:id="([^"]{1,40})"/.exec(wb)?.[1] ?? /<sheet\b[^>]*\bid="([^"]{1,40})"/.exec(wb)?.[1];
    const target = rid
      ? (new RegExp(
          `<Relationship\\b[^>]*\\bId="${rid.replace(/[^A-Za-z0-9]/g, "")}"[^>]*\\bTarget="([^"]{1,200})"`,
        ).exec(rels)?.[1] ??
        new RegExp(
          `<Relationship\\b[^>]*\\bTarget="([^"]{1,200})"[^>]*\\bId="${rid.replace(/[^A-Za-z0-9]/g, "")}"`,
        ).exec(rels)?.[1])
      : undefined;
    if (target) sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
  }
  if (!byName.has(sheetPath))
    sheetPath = [...byName.keys()].find((n) => /^xl\/worksheets\/[^/]+\.xml$/.test(n)) ?? sheetPath;
  const sheet = get(sheetPath);
  if (sheet === null) throw new ImportFileError("bad_xlsx", "the Excel file has no worksheet");
  const fmt = numberFormats(get("xl/styles.xml"));
  const ssXml = get("xl/sharedStrings.xml");
  const shared: string[] = [];
  if (ssXml) for (const m of ssXml.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)) shared.push(m[1] ? runs(m[1]) : "");
  const rows: string[][] = [];
  let truncated = false;
  for (const rm of sheet.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    if (rows.length > LIMITS.rows + 2) {
      truncated = true;
      break;
    }
    const r: string[] = [];
    const body = rm[1] ?? "";
    let next = 0;
    for (const cm of body.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1] ?? "";
      const ref = /\br="([A-Z]{1,3}\d+)"/.exec(attrs)?.[1];
      const idx = ref ? colIndex(ref) : next;
      next = idx + 1;
      if (idx < 0 || idx >= LIMITS.columns * 2) {
        if (idx >= LIMITS.columns * 2)
          throw new ImportFileError("too_many_columns", `more than ${LIMITS.columns} columns`);
        continue;
      }
      const t = /\bt="([a-zA-Z]+)"/.exec(attrs)?.[1] ?? "n";
      const inner = cm[2] ?? "";
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let val;
      if (t === "s") val = shared[Number(v)] ?? "";
      else if (t === "inlineStr") val = runs(inner);
      else if (t === "b") val = v === "1" ? "TRUE" : v === "0" ? "FALSE" : "";
      else if (t === "e") val = "";
      else val = v !== undefined ? numberText(xmlText(v), fmt[Number(/\bs="(\d{1,5})"/.exec(attrs)?.[1] ?? -1)]) : "";
      r[idx] = val;
    }
    rows.push(Array.from({ length: r.length }, (_, i) => r[i] ?? ""));
  }
  return { rows, truncated };
}
