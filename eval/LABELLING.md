# Labelling guide: card extraction ground truth

Labels describe what is **printed**, normalised as the pipeline contract requires. Alternatives
(`alternatives` in ground-truth.jsonl) are accepted by the normalised match only; exact match stays strict.

| Field | Rule | Accepted alternatives |
|---|---|---|
| firstName / lastName | as printed, without honorifics; CJK family name first; double surnames (ES/PT) stay together; particles (van der, von) belong to the family name | patronymic included in firstName (RU) |
| honorific | academic/courtesy title as printed (Dr., Mag., Ing., ir.) | — |
| jobTitle / department | department only when printed separately or marked (Abteilung, 部) | title including the department (JA "品質保証部 課長") |
| company | as printed with the legal form in canonical spelling where the normaliser knows it (GmbH, S.p.A., sp. z o.o.); unknown forms as printed (AB, AS, s.r.o., Oy) | the printed spelling of the legal form |
| phone / mobile | E.164 when the country is derivable from the card (printed country, international prefix, ccTLD, postal prefix) | the national number as printed when nothing on the card gives the country |
| email | exact, lower case; first person's own address when several | — |
| website | `https://` + host as printed | — |
| street / zip / city | street line incl. booth/hall text; city without state/province | city with state/province ("Austin, TX", "Lissone (MB)") |
| country | only when printed; English name | the printed local name ("Norge", "Belgique") |

The published datasets use only `.example` domains, so a ccTLD never gives the country: on those cards a
national number without printed country or international prefix also accepts the national form.
Phone numbers come from fiction ranges or unallocated blocks (`eval/src/generate/fictional-phones.ts`).

Held-out splits (`eval/datasets/heldout-*`) are frozen: labels are not changed after a run.
