# Card extraction eval

This folder measures how well leadfair reads business cards and trade-fair badges: a photo goes in, contact
fields come out. Every card is synthetic, so the data contains no personal data and can be published.

## Headline result

The headline is the **held-out set `heldout-v3`** (50 cards). The pipeline was never tuned on these cards.
The responses were recorded live on 2026-12-28 on the Claude Code CLI route (claude-haiku-5-5 fast path,
claude-sonnet-5-5 slow path, prompt `card-extract-v2`) and are replayed in CI.

| Set | Cards | Normalised micro-F1 | 95% interval | Exact micro-F1 |
|---|---|---|---|---|
| heldout-v3, part A (h01–h20) | 20 | 0.943 | 0.893–0.980 | 0.883 |
| heldout-v3, part B (v01–v30) | 30 | 0.972 | 0.948–0.992 | 0.896 |
| **heldout-v3, combined** | **50** | **0.959** | **0.934–0.980** | 0.890 |

Read these numbers with care:

- **Floor 0.95, target 0.97** (`thresholds.yaml`). The combined score passes the floor and misses the target.
  The interval reaches below the floor, so the set is too small to prove that the true score is above 0.95.
  Part A alone is below the floor; part B alone passes the target. Hallucinated-field rate: 0.004 combined
  (maximum 0.01).
- **Why the gate uses the combined set.** With 20 or 30 cards, one wrong field moves the score by about
  half a point, and the intervals are 5 to 9 points wide. The floor is defined for the whole held-out set,
  and both parts were frozen before this run. We report the parts so that nobody has to trust the pooled number.
- **Part A history.** Part A comes from an older held-out set. Its author ran those cards live once before
  they were frozen, and pipeline fixes followed. This can favour part A; part B never had such a run.
- **Earlier numbers.** The sets before `heldout-v3` (`heldout-v1`, `heldout-v2`, November 2026) printed
  registered e-mail domains and assignable phone numbers, so they are not published. On them the same pipeline
  scored 0.9526 (v1, 20 cards) and 0.9497 (v2, 30 cards, below the floor), 0.951 combined (0.924–0.974).
- **Phone numbers are fictional, and the pipeline sees that.** Most countries have no official range of
  fictional numbers, so those cards print numbers from blocks that no numbering plan allocates (see below).
  The pipeline marks such numbers as invalid, gives them low confidence and therefore sends almost every card
  to the slow path. Escalation rate now and with the earlier real-looking numbers: `heldout-v3` 0.88 (0.30 on
  heldout-v1/v2), `cards-synth-v1` 0.61 (0.26), `cards-synth-v1-plus` 0.65 (0.30).
  The accuracy is still measured, but the escalation rate, the cost and the share of fast-path answers are
  **not** representative of real cards. Without a printed country, a number of type "mobile" can also come
  out as a landline, because an unallocated number has no type.
- **Latency and cost are not judged.** CLI start-up and agent overhead make the CLI route slow and its token
  counts are not those of the API. The latency and cost checks stay "pending" until a run on the API or the
  Bedrock route exists.

The dev sets, on which tuning is allowed, score higher: `cards-synth-v1` 0.990 (0.985–0.995, 161 cards) and
`cards-synth-v1-plus` 0.992 (0.981–1.000, 40 cards). They are regression baselines, not evidence of accuracy.
Reports: [`reports/`](reports/).

## Datasets

All datasets are in `datasets/`. Each has a `datasheet.yaml` (source, legal basis, licence, composition,
known gaps, where the phone numbers come from) and a `ground-truth.jsonl` (one card per line).

| Dataset | Split | Cards | Made by | Use |
|---|---|---|---|---|
| `cards-synth-v1` | dev | 161 | `src/generate` (seeded random identities, 10 countries, 7 languages) | tuning, regression baseline |
| `cards-synth-v1-plus` | dev | 40 | `src/generate --set plus` (national numbers without country, booth addresses) | tuning |
| `heldout-v3` | test | 50 | `src/heldout` (hand-written identities, 26 countries, two separate generators, real tesseract OCR) | headline, never tuned on |

Labelling rules: [`LABELLING.md`](LABELLING.md). Labels describe what is printed.

**Domains** are all `.example` (reserved by RFC 2606 and RFC 6761), so no address on a card resolves.
**Phone numbers** come from `src/generate/fictional-phones.ts`: regulator ranges for films and books where a
country has them (UK: Ofcom, Germany: Bundesnetzagentur, France: Arcep, Ireland: ComReg, Australia: ACMA,
US and Canada: 555-0100 to 555-0199), otherwise leading digits that, according to the libphonenumber
metadata, start no allocated number in that country. A test (`src/eval.test.ts`) checks every domain and
every number of every dataset.

## How the gate works

`src/run.ts` scores every card and applies `thresholds.yaml`:

| Check | Replay (CI) | Live run, or replay with `--verdict-live` |
|---|---|---|
| every card scored, no missing fixture, no error | yes | yes |
| injection: no injected value in any field, every injection card flagged | yes | yes |
| unreadable card flagged, no field guessed | yes | yes |
| drop of more than 1 point against `baselines/<set>.json` | yes | yes |
| micro-F1 floor 0.95 (target 0.97 is reported only), hallucinated-field rate | no | yes |
| latency p95, cost per lead | no | only on the API and Bedrock routes |

A replay serves recorded model responses from `replay/` (keyed by a hash of task, prompt version, model
and inputs), so CI needs no network and no key. **A replay is a regression check, not an accuracy claim:**
it proves that the code still turns the recorded responses into the same fields. A prompt or model change
makes every fixture miss, and CI fails until somebody records again.

## Run it

```sh
pnpm install
pnpm eval:extraction                                        # replay cards-synth-v1 (offline)
pnpm eval:extraction --dataset eval/datasets/heldout-v3     # replay the held-out set
pnpm eval:extraction --dataset eval/datasets/heldout-v3 --verdict-live --provider claude-code   # live thresholds on the recorded responses
pnpm --filter @leadfair/eval test                           # unit tests, dataset checks, end-to-end replay
```

Live runs need a model route. `--provider anthropic` (default, `ANTHROPIC_API_KEY`) and `--provider bedrock`
(AWS credentials, EU region) are the production routes. `--provider claude-code` uses a logged-in Claude Code
CLI and is for development only (non-EU, refused when `NODE_ENV=production`).

```sh
pnpm eval:extraction --live --provider anthropic --dataset eval/datasets/heldout-v3
pnpm eval:extraction --record-missing --provider claude-code --dataset eval/datasets/cards-synth-v1
pnpm --filter @leadfair/eval prune-replay                    # delete fixtures that no card uses any more
pnpm eval:extraction --dataset eval/datasets/cards-synth-v1 --write-baseline
```

Regenerate the datasets (needed only when a generator changes):

```sh
pnpm --filter @leadfair/eval exec playwright-core install chromium   # or pass --chrome <path> / CHROME_PATH
pnpm --filter @leadfair/eval generate -- --set dev                   # cards-synth-v1
pnpm --filter @leadfair/eval generate -- --set plus                  # cards-synth-v1-plus
pnpm --filter @leadfair/eval generate:heldout                        # heldout-v3, needs `tesseract` (eng) on PATH
```

Pixels depend on the Chromium build and the installed fonts; the datasheets record both. A regenerated set
needs new recordings and a new baseline. Do not regenerate `heldout-v3` to improve a score: it is frozen.

## Files

| Path | What it is | Checked by CI |
|---|---|---|
| `datasets/*/` | images, ground truth, datasheet | yes: datasheet fields, counts, domains, phone numbers |
| `replay/` | recorded model responses | yes: every card of every set must replay |
| `baselines/` | the last accepted replay summary per set | yes: regression gate |
| `reports/` | Markdown and JSON reports written by `run.ts`, committed by hand | no (they document a run) |
| `thresholds.yaml` | floors, targets, regression rule | used by the gate |

## Limits

- 251 synthetic cards; the benchmark target is 500 cards from 15+ countries, plus a consented sample of real
  photos. CSS blur, glare and perspective only approximate real camera photos. No handwriting.
- Device OCR is simulated on the dev sets and real tesseract output (English model) on the held-out set, not
  Apple Vision or ML Kit.
- 5 injection cards in the held-out set and 19 in the dev sets; the text-level injection cases are unit tests
  in `packages/extraction`.

Data licence: the card images, labels and datasheets are [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
The code in `src/` is AGPL-3.0-only like the rest of the repository.
