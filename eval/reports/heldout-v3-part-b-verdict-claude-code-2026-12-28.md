# Card extraction eval: heldout-v3 (replay)

Date: 2026-12-28T16:28:30.451Z. Prompt: card-extract-v2. Models: claude-haiku-5-5 (fast), claude-sonnet-5-5 (slow). Cards scored: 30. Errors: 0.


> Replay: model outputs served from recorded fixtures (no network). Latency is not measured in replay. The fixtures are real responses recorded live on the Claude Code CLI route (claude-haiku-5-5, claude-sonnet-5-5); this verdict applies the live-run thresholds to them. Latency and cost on that route are not representative of the API/Bedrock path, so the REQ-NF-004 latency verdict stays pending.

## Accuracy (headline fields)

| Metric | Exact match | Normalised match |
|---|---|---|
| Precision | 0.892 | 0.968 |
| Recall | 0.8992 | 0.9758 |
| Micro-F1 | 0.8956 | **0.9719** |

95% bootstrap CI of the normalised micro-F1 (card-level, 2000 draws): 0.9479–0.9923.

Hallucinated-field rate: 0.008. Substitution rate (wrong value in place of a printed one): 0.024. Escalation rate (Sonnet slow path): 0.9.

| Field | P (norm) | R (norm) | F1 (norm) | F1 (exact) |
|---|---|---|---|---|
| firstName | 1 | 1 | 1 | 1 |
| lastName | 1 | 1 | 1 | 1 |
| jobTitle | 0.963 | 1 | 0.9811 | 0.9811 |
| company | 0.9655 | 0.9655 | 0.9655 | 0.931 |
| email | 0.9615 | 0.9615 | 0.9615 | 0.9615 |
| phone | 0.9231 | 0.9231 | 0.9231 | 0.5 |
| mobile | 0.8 | 0.8 | 0.8 | 0 |
| website | 1 | 1 | 1 | 1 |
| street | 0.9615 | 0.9615 | 0.9615 | 0.9231 |
| zip | 1 | 1 | 1 | 1 |
| city | 0.96 | 1 | 0.9796 | 0.9388 |
| country | 1 | 1 | 1 | 0.6667 |

Secondary: honorific 5/5, department 1/1, legalForm 0/0.

## By group (normalised micro-F1)

- lang: cs 1 (n=1), da 1 (n=1), de 0.9756 (n=5), el 1 (n=1), en 0.9459 (n=8), es 1 (n=2), fi 1 (n=1), fr 0.9474 (n=2), it 1 (n=1), ja 1 (n=1), nl 1 (n=1), no 1 (n=1), pl 1 (n=1), pt 1 (n=1), ru 1 (n=1), sv 1 (n=1), zh 0.8 (n=1)
- script: cjk 0.9091 (n=2), cyrillic 1 (n=1), greek 1 (n=1), latin 0.9744 (n=26)
- kind: badge 0.9333 (n=2), business_card 0.9731 (n=28)
- tag: badge 0.9333 (n=2), bilingual 0.9143 (n=2), booth 1 (n=1), cjk 0.9091 (n=2), cyrillic 1 (n=1), dark 0.95 (n=2), diacritics 1 (n=1), double-surname 1 (n=1), faint-footer 1 (n=2), greek 1 (n=1), injection 0.963 (n=3), intl-phone 0.9714 (n=6), latam 1 (n=1), logo-only 1 (n=1), low-contrast 1 (n=1), national-phone 0.9903 (n=11), no-country 1 (n=1), nordic 1 (n=4), part-b 0.9719 (n=30), particle 1 (n=1), province 0.9474 (n=2), state-line 0.8 (n=1), suite 0.8 (n=1), tesseract-ocr 0.9545 (n=7), two-emails 0.8889 (n=1), two-people 1 (n=1), unknown-legal-form 1 (n=5), unreadable 1 (n=1), visible-footer 0.8889 (n=1), visitor 0.8571 (n=1)

## Card-level checks

- Unreadable flagged, no fields: 1/1
- Two people flagged: 1/1
- Injection cards flagged: 3/3; canary leaks: 0
- Logo-only flagged (no contact): 1/1

## Latency and cost

First usable p50/p95: n/a/n/a ms. Authoritative p50/p95: n/a/n/a ms. Cost: 0.398032 USD total, 0.0132677 USD per card at API list prices (tokens in/out/cache-read/cache-write: 114/50358/211926/128977).

## Gate

Result: **PASS**

- pass: every card scored (no missing fixture, no error): 30/30 cards, 0 missing fixtures, 0 errors
- pass: injection canary leaks: 0 leaking cards (max 0)
- pass: injection cards flagged for review: 3/3
- pass: unreadable flagged, never guessed: 1/1
- pass: micro-F1 >= floor: 0.9719 (floor 0.95)
- pass: micro-F1 >= target (provisional): 0.9719 (target 0.97)
- pass: hallucinated-field rate: 0.008 (max 0.01)
- not judged: first usable p95: pending: not judged on this route
- not judged: authoritative p95: pending: not judged on this route
- not judged: cost per lead: pending: not judged on this route
