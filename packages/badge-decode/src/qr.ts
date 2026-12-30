// @relation(REQ-F-022, scope=file)
// Generic decoder (MVP subset): vCard 2.1/3.0/4.0 and MeCard. Runs without network.
import type { ContactFields } from "@leadfair/domain";

function unfold(text: string): string[] {
  // vCard line folding: continuation lines start with space or tab
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\n[ \t]/g, "")
    .split("\n");
}

const unesc = (s: string) =>
  s
    .replace(/\\n/gi, " ")
    .replace(/\\([,;:\\])/g, "$1")
    .trim();

function parseVCard(text: string): ContactFields {
  const f: ContactFields = {};
  for (const line of unfold(text)) {
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const head = line.slice(0, idx);
    const value = line.slice(idx + 1);
    const [nameRaw, ...params] = head.split(";");
    const name = nameRaw!.replace(/^item\d+\./i, "").toUpperCase();
    const p = params.join(";").toUpperCase();
    switch (name) {
      case "N": {
        const [last, first] = value.split(";");
        if (last) f.lastName = unesc(last);
        if (first) f.firstName = unesc(first);
        break;
      }
      case "FN":
        if (!f.lastName && !f.firstName) {
          const parts = unesc(value).split(/\s+/);
          f.lastName = parts.pop();
          if (parts.length) f.firstName = parts.join(" ");
        }
        break;
      case "ORG":
        f.company = unesc(value.split(";")[0] ?? "");
        break;
      case "TITLE":
        f.jobTitle = unesc(value);
        break;
      case "EMAIL":
        f.email ??= unesc(value);
        break;
      case "TEL":
        if (/CELL|MOBILE/.test(p)) f.mobile ??= unesc(value);
        else f.phone ??= unesc(value);
        break;
      case "URL":
        f.website ??= unesc(value);
        break;
      case "ADR": {
        const [, , street, city, , zip, country] = value.split(";");
        if (street) f.street = unesc(street);
        if (city) f.city = unesc(city);
        if (zip) f.zip = unesc(zip);
        if (country) f.country = unesc(country);
        break;
      }
    }
  }
  return f;
}

function parseMeCard(text: string): ContactFields {
  const f: ContactFields = {};
  const body = text.replace(/^MECARD:/i, "");
  for (const part of body.split(/(?<!\\);/)) {
    const idx = part.indexOf(":");
    if (idx < 0) continue;
    const k = part.slice(0, idx).toUpperCase();
    const v = unesc(part.slice(idx + 1));
    if (k === "N") {
      const [last, first] = v.split(",");
      f.lastName = last?.trim();
      if (first) f.firstName = first.trim();
    } else if (k === "EMAIL") f.email ??= v;
    else if (k === "TEL") f.phone ??= v;
    else if (k === "ORG") f.company = v;
    else if (k === "URL") f.website = v;
    else if (k === "TITLE") f.jobTitle = v;
  }
  return f;
}

export type QrResult = { kind: "vcard" | "mecard"; fields: ContactFields } | { kind: "unknown"; raw: string };

export function parseQr(text: string): QrResult {
  const t = text.trim();
  if (/^BEGIN:VCARD/i.test(t)) return { kind: "vcard", fields: parseVCard(t) };
  if (/^MECARD:/i.test(t)) return { kind: "mecard", fields: parseMeCard(t) };
  // @relation(REQ-F-023, scope=range_start)
  // Badge IDs / URLs need a provider adapter (pretix first), not decoded here.
  return { kind: "unknown", raw: t };
  // @relation(REQ-F-023, scope=range_end)
}
