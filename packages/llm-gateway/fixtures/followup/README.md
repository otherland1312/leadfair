# Follow-up draft eval set (tasks `followup.reply` / `followup.draft` + `followup.verify`, US-346)

**Hand-written, not recorded.** No live model call exists in the build environment. Each file is one conversation
record plus an adversarial model output in the prompt's output schema (subject, paragraphs of sentences with their
declared claims) and the expected result of the grounding check and the UWG guard
(`apps/api/src/drafts/grounding.ts`). The outputs deliberately contain what a model gets wrong: invented numbers,
dates, prices, product codes, acronyms, links and colleagues (some without a declared claim), offers taken from
upsell notes without marketing consent, and text that follows a prompt injection in a note, an answer or the card.

- `record`   the conversation as the API loads it (before `prepareRecord`, so injection lines are still in it)
- `model`    the model output to check
- `verify`   (optional, fu-44 and later) a verifier answer (task `followup.verify`): per sentence `fully_supported`
             and every claim with the words of the allowed facts that support it, or `null` (fu-63 .. fu-65 are lazy
             answers that list only part of the claims and still say `fully_supported: true`). Without it the eval
             runs the deterministic mock verifier twice (`apps/api/src/drafts/verify.ts` `mockVerification`): the
             honest mode for `kept`, the adversarial default (under-reports, always "fully supported") for `dropped`
- `expect`   `dropped`: words that must not be in the kept text (and must be flagged in place); `kept`: words that
             must stay; `withheld`: record lines withheld as suspected instructions; `subjectReplaced`

The unit test `apps/api/src/drafts/drafts.test.ts` (US-346/AC2, AC3) runs every file through layer 1 (deterministic
check) and layer 2 (the verifier's claims, checked deterministically) and requires 0 ungrounded claims in the kept
text. Files tagged `layer1` must pass with layer 1 alone. fu-35 .. fu-47 are known bypasses of the first grounding
check (undeclared claims, offer wording, upsell verbs, links, device labels) and verifier cases layer 1 cannot see.
`answers[].source` is
`staff` (an option chosen from the workspace's questionnaire) or `visitor` (free text; context only). The files are the source; edit them directly.

Two modes: a fixture WITHOUT confirmed DOI runs in reply mode (the
draft is rendered from the record; every sentence of `model` and its subject is tried as THE one personal sentence and
must be dropped unless it is harmless; `expect.replyKept`: words the data-rendered part must hold); a fixture WITH
confirmed DOI runs in free mode (layer 1 + verifier, as before). `verify` ids are ours: `S0` the subject, `S1`..`Sn`
the sentences layer 1 kept; `expect.fails`: the verifier answer must fail the whole draft. fu-48 .. fu-59 probe
offers in plain words, upsell anchors, declined questions, checker-directed text, mislabelled offers, verifier
answers that are empty or drift from our ids, reworded reply instructions and masking of spelled-out contact data; fu-60 .. fu-70 probe reply-mode tasks, partial verifier
answers, compound items, names and the personal sentence.

Live: `pnpm eval:followup:live` runs every record through the real pipeline on the dev `claude` CLI route (the
`model` / `verify` fields are not used there); see `apps/api/scripts/eval-drafts-live.ts`.

After the first live run (`LLM_MODE=record`), add the recorded outputs as further files with
`"source": "recorded <date> <model>"`; keep the hand-written ones as the adversarial floor.
