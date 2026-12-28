# @leadfair/extraction

Business card to contact fields. Server only (all model calls go through `@leadfair/llm-gateway`).

1. **Fast path:** Claude Haiku on the device's OCR text plus the image (ADR-007, ADR-008).
2. **Slow path:** Claude Sonnet on the image, only when fields are missing or uncertain.
3. **Normalisation:** e-mail, phone (E.164 with country evidence), web, address, name parts; every value keeps its
   evidence (the printed text it came from) and a confidence.
4. **Guards:** prompt-injection detection on card text and model evidence, an admission gate and deadlines per call,
   a QR/vCard shortcut that needs no model, and a review flag for every field below the confidence threshold.

## Public API

| Export | What |
|---|---|
| `CardPipeline` | `new CardPipeline(llmClient, options)`; `extract({ image, ocrText, locale, qrText }, ctx)` returns an `ExtractionResult` |
| `MockExtractor` | deterministic answers for demo mode and emulator runs, no model |
| `ExtractionResult`, `FieldDetail`, `Provenance` | fields, per-field value, confidence, evidence, source; extra e-mails and phones; review flags |
| `normalise` (namespace) | the normalisers, usable on their own |
| `detectInjection`, `sanitiseCardText`, `SYSTEM_PROMPT` | the prompt and its guards |
| `parseQr` | re-exported from `@leadfair/badge-decode` |
| `AdmissionGate`, `withDeadline` | load shedding and per-call deadlines |

## Example

```ts
import { Gateway, BedrockEuProvider } from "@leadfair/llm-gateway";
import { CardPipeline } from "@leadfair/extraction";

const pipeline = new CardPipeline(new Gateway([new BedrockEuProvider()]));
const result = await pipeline.extract({ image: { mediaType: "image/jpeg", base64 }, ocrText, locale: "de-DE" }, { tenant });
console.log(result.fields, result.needsReview); // needsReview: field keys below the review threshold
```

## Tests

`node --test 'src/**/*.test.ts'` runs offline with recorded model answers. Accuracy is measured separately in
[`eval/`](../../eval/).
