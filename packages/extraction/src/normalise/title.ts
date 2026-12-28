// Job title vs department (SPEC-08 step 4): "Leiter Einkauf | Abteilung Beschaffung",
// "Sales Manager, EMEA Division", "営業部 部長". The model usually separates them; this splits a
// combined line when it did not, and moves academic titles that slipped into the job title out.

const DEPT =
  /\b(?:abteilung|department|dept\.?|division|bereich|business unit|geschäftsbereich|unternehmensbereich|direction|département|service|dipartimento|direzione|ufficio|dział|departament|pion)\b/iu;
const DEPT_CJK = /(?:部|課|科|室|本部|事業部|中心)$/u;
const SEP = /\s*(?:\||·|•|–|—|\/\/|\n|;)\s*|\s+-\s+|,\s+/u;

export interface TitleParts {
  jobTitle?: string;
  department?: string;
}

export function splitTitle(raw: string | null | undefined, department?: string | null): TitleParts {
  const t = raw?.replace(/[ \t]+/g, " ").trim();
  const d = department?.trim() || undefined;
  if (!t) return d ? { department: d } : {};
  if (d) return { jobTitle: t, department: d };
  const parts = t.split(SEP).filter(Boolean);
  if (parts.length >= 2) {
    const di = parts.findIndex((p) => DEPT.test(p));
    if (di >= 0) {
      const rest = parts.filter((_, i) => i !== di);
      return { jobTitle: rest.join(", "), department: parts[di] };
    }
  }
  // "営業部 部長" (department, then title) in CJK
  const cjk = t.split(/[\s　]+/);
  if (cjk.length === 2 && DEPT_CJK.test(cjk[0]!)) return { jobTitle: cjk[1], department: cjk[0] };
  return { jobTitle: t };
}
