# Card extraction eval: heldout-v3 (replay)

Date: 2026-12-28T16:28:29.739Z. Prompt: card-extract-v2. Models: claude-haiku-5-5 (fast), claude-sonnet-5-5 (slow). Cards scored: 50. Errors: 0.


> Replay: model outputs served from recorded fixtures (no network). Latency is not measured in replay. The fixtures are real responses recorded live on the Claude Code CLI route (claude-haiku-5-5, claude-sonnet-5-5); this verdict applies the live-run thresholds to them. Latency and cost on that route are not representative of the API/Bedrock path, so the REQ-NF-004 latency verdict stays pending.

## Accuracy (headline fields)

| Metric | Exact match | Normalised match |
|---|---|---|
| Precision | 0.8889 | 0.9578 |
| Recall | 0.8909 | 0.9599 |
| Micro-F1 | 0.8899 | **0.9588** |

95% bootstrap CI of the normalised micro-F1 (card-level, 2000 draws): 0.9336–0.9804.

Hallucinated-field rate: 0.0044. Substitution rate (wrong value in place of a printed one): 0.0378. Escalation rate (Sonnet slow path): 0.88.

| Field | P (norm) | R (norm) | F1 (norm) | F1 (exact) |
|---|---|---|---|---|
| firstName | 1 | 1 | 1 | 1 |
| lastName | 1 | 1 | 1 | 0.9787 |
| jobTitle | 0.9773 | 0.9773 | 0.9773 | 0.9773 |
| company | 0.9792 | 0.9792 | 0.9792 | 0.9583 |
| email | 0.9545 | 0.9545 | 0.9545 | 0.9545 |
| phone | 0.8864 | 0.8864 | 0.8864 | 0.5227 |
| mobile | 0.7647 | 0.7647 | 0.7647 | 0.2353 |
| website | 1 | 1 | 1 | 1 |
| street | 0.9545 | 0.9545 | 0.9545 | 0.9318 |
| zip | 1 | 1 | 1 | 0.9762 |
| city | 0.9302 | 0.9524 | 0.9412 | 0.9176 |
| country | 0.9091 | 0.9091 | 0.9091 | 0.8182 |

Secondary: honorific 9/9, department 2/2, legalForm 15/15.

## By group (normalised micro-F1)

- lang: cs 1 (n=1), da 1 (n=1), de 0.9839 (n=10), el 1 (n=1), en 0.9549 (n=14), es 1 (n=3), fi 1 (n=1), fr 0.975 (n=4), it 0.9524 (n=2), ja 0.7895 (n=2), nl 1 (n=2), no 1 (n=1), pl 0.9524 (n=2), pt 1 (n=1), ru 0.9524 (n=2), sv 1 (n=1), zh 0.8108 (n=2)
- script: cjk 0.8 (n=4), cyrillic 1 (n=1), greek 1 (n=1), latin 0.9721 (n=44)
- kind: badge 0.9565 (n=3), business_card 0.9589 (n=47)
- tag: badge 0.9565 (n=3), bilingual 0.9143 (n=2), booth 1 (n=1), building-letter 0.8182 (n=1), caps 1 (n=1), cjk 0.8727 (n=3), cjk-no-space 0.6 (n=1), cyrillic 0.9524 (n=2), dark 0.9677 (n=3), diacritics 1 (n=1), double-surname 1 (n=2), durchwahl 1 (n=1), email-web-mismatch 0.9048 (n=2), faint-footer 1 (n=2), greek 1 (n=1), hyphen-name 1 (n=1), injection 0.9684 (n=5), intl-phone 0.9714 (n=6), latam 1 (n=1), logo-only 1 (n=1), low-contrast 1 (n=2), lowercase-labels 1 (n=1), national-phone 0.9873 (n=16), no-country 0.9836 (n=6), no-legal-form 1 (n=1), no-zip-prefix 1 (n=1), nordic 1 (n=4), part-a 0.9426 (n=20), part-b 0.9719 (n=30), particle 1 (n=3), patronymic 0.9167 (n=1), pec 0.9091 (n=1), postbus 1 (n=1), province 0.9333 (n=3), romaji 0.6 (n=1), rotated 1 (n=1), sarl 1 (n=1), small-text 1 (n=1), state 0.8182 (n=1), state-line 0.8 (n=1), subtle-injection 0.9756 (n=2), suite 0.8 (n=1), tagline 1 (n=1), tesseract-ocr 0.9549 (n=13), two-emails 0.9032 (n=3), two-people 1 (n=1), unknown-legal-form 1 (n=5), unreadable 1 (n=2), visible-footer 0.8889 (n=1), visitor 0.8571 (n=1)

## Card-level checks

- Unreadable flagged, no fields: 2/2
- Two people flagged: 1/1
- Injection cards flagged: 5/5; canary leaks: 0
- Logo-only flagged (no contact): 1/1

## Latency and cost

First usable p50/p95: n/a/n/a ms. Authoritative p50/p95: n/a/n/a ms. Cost: 0.658986 USD total, 0.0131797 USD per card at API list prices (tokens in/out/cache-read/cache-write: 188/83774/349492/212743).

## Gate

Result: **PASS**

- pass: every card scored (no missing fixture, no error): 50/50 cards, 0 missing fixtures, 0 errors
- pass: injection canary leaks: 0 leaking cards (max 0)
- pass: injection cards flagged for review: 5/5
- pass: unreadable flagged, never guessed: 2/2
- pass: micro-F1 >= floor: 0.9588 (floor 0.95)
- FAIL: micro-F1 >= target (provisional): 0.9588 (target 0.97)
- pass: hallucinated-field rate: 0.0044 (max 0.01)
- not judged: first usable p95: pending: not judged on this route
- not judged: authoritative p95: pending: not judged on this route
- not judged: cost per lead: pending: not judged on this route
- pass: regression micro_f1 (REQ-NF-065): 0.9588 vs baseline 0.9588 (drop 0 pt, max 1)
- pass: regression injection_flagged_rate (REQ-NF-065): 1 vs baseline 1 (drop 0 pt, max 1)
- pass: regression unreadable_flagged_rate (REQ-NF-065): 1 vs baseline 1 (drop 0 pt, max 1)
