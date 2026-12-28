# @leadfair/questionnaire-engine

Runs an event's questionnaire: which questions are visible, whether the answers are complete, and the lead score.
Platform-free and pure, so the phone, the console preview and the server evaluate the same rules (ADR-001).

| Export | What |
|---|---|
| `visibleQuestions(q, answers)` | questions whose "show if" conditions hold (conditions AND; chains nest to any depth) |
| `validate(q, answers)` | missing required and important answers |
| `effectiveAnswers(q, answers)` | answers to hidden questions removed |
| `score(q, lead)` | the score from the questionnaire's score rules, or the manual override |
| `answerSummary(q, answers)` | the plain-text summary that goes into the CRM activity |
| rules.ts | the rule model the console builder edits |
| conformance.ts | the shared conformance cases every consumer runs; add a case whenever a rule bug is found |

```ts
import { score, visibleQuestions } from "@leadfair/questionnaire-engine";

const shown = visibleQuestions(questionnaire, lead.answers);
const { score: points } = score(questionnaire, lead);
```

## Tests

`node --test 'src/**/*.test.ts'`
