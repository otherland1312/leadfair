# Evaluation data provenance (TST-083, REQ-NF-066)

Every dataset used to measure the card extraction must state where its items come from and on what legal basis they
may be used. All current datasets are synthetic and contain no personal data. Each dataset has a `datasheet.yaml`
next to its items. The table below summarises them (inspected 2026-12-28).

The automated part of the check is `eval/src/eval.test.ts`. It asserts that every datasheet (dev and held-out test
splits) has a source, legal basis, count, licence, date and split, that the count matches the items, and that every
published domain is `.example` and every phone number fictional.

| Dataset | Datasheet | Source | Legal basis | Count | Licence | Date |
|---|---|---|---|---|---|---|
| cards-synth-v1 (dev) | `eval/datasets/cards-synth-v1/datasheet.yaml` | synthetic, rendered from generated identities (REQ-NF-066 source b) | synthetic, no personal data (fictional names and companies, `.example` domains, fictional phone numbers) | 161 | CC BY 4.0 (images, labels) | 2026-12-28 |
| cards-synth-v1-plus (dev) | `eval/datasets/cards-synth-v1-plus/datasheet.yaml` | synthetic, rendered from generated identities (source b) | synthetic, no personal data (fictional names and companies, `.example` domains, fictional phone numbers) | 40 | CC BY 4.0 (images, labels) | 2026-12-28 |
| heldout-v3 (test) | `eval/datasets/heldout-v3/datasheet.yaml` | synthetic, rendered from hand-written fictional identities (source b) | synthetic, no personal data (fictional names and companies, `.example` domains, fictional phone numbers) | 50 | CC BY 4.0 (images, labels) | 2026-12-28 |

Generators:

- Dev sets: `eval/src/generate/main.ts` (version `cards-synth-gen 1.1.0`, seed 20261127 for cards-synth-v1 and
  20261128 for cards-synth-v1-plus). The datasheets record the Chromium version and the local fonts used.
- heldout-v3: `eval/src/heldout/` (`set-a.ts`, `set-b.ts`), a code path separate from the dev generator.

Items without a legal basis: 0.

Not yet covered: deduplication pairs, dictations and CRM reference schemas have no evaluation datasets yet.
