# Quiz backend

Quiz uses authenticated, tenant-scoped PostgreSQL material and rounds. The browser
sends choices and actual answers; the server chooses words/expressions, prepares prompts,
checks spelling, records the attempt and advances the current round.
No quiz action creates a learning encounter or an inferred FSRS/mastery rating.

The Node extension head is `0012_quiz_context`. `0007_quiz` adds materials,
sessions and questions; `0008_quiz_attempts` adds the independent word-linked
result ledger `lm_quiz_attempts`, while retaining the shared Python Alembic
revision. Quiz rows cascade when their tenant or word is deleted.
`0009_quiz_lifecycle` adds abandoned rounds and an independent completed-round
timestamp, so deleting a word does not erase a Quiz the learner already finished.
`0010_quiz_review` adds the separate current missed-item pool
`lm_quiz_review_items`, linked to the original point and latest actual attempt.
`0011_feedback_contact` adds only independent application contact configuration;
it preserves the Quiz schema and existing actual study history.
`0012_quiz_context` separately versions actual saved-example context and binds
contextual questions to their examples without changing the legacy core source.

## Preparation

Rich word/expression saves, edits and enrichment completion prepare a bounded definition
clue in the same transaction as the saved content. The foreground minimal-capture
path keeps its existing work: preparation happens after a meaning is available.
A background worker repairs missing/stale materials in batches of 25, including
previously saved and imported words and expressions. Preparation uses the saved meaning or
explanation and masks explicit target words, including unspaced CJK targets.

This release does not fetch or invent image URLs. Image prompts contain an
explicit `placeholder` and a meaning, so an unavailable image never leaves the
learner with an unanswerable blank picture. This also supplies the textual cue
needed for abstract words. Audio uses the configured speech service.

## REST contract

Every route requires the existing bearer account authentication and trusted-origin
checks. Scope supports `language`, `scene`, nullable `favorite`, and inclusive-start /
exclusive-end UTC timestamps with `date_field="created_at"`. Optional `kinds` is a
nonempty unique array drawn from `word` and `expression`; omitting it selects
both. Optional `review:"missed"` limits selection to the current missed-item pool.
Omitting `review` selects the whole matching library. Neither new field accepts
null. These combine with Saved/favorite, language, scene and date filters, and
selection covers the complete matching library rather than the loaded page.

- `POST /v1/quiz/preview`: `{scope,mode,modes?,count,request_id?}`. Returns
  `eligible_count`, `ready_count`, `preparing_count` and `audio_available`. Explicit
  `difficulty` requests also return `context_unavailable_count`. It does
  not discover or offer an old round. This read does
  not prepare content, mutate a round, or write learning evidence.
- `POST /v1/quiz/sessions`: the same choices with a required `request_id`.
- `GET /v1/quiz/sessions/:session_id`: read the current in-flight round for request recovery.
- `POST /v1/quiz/sessions/:session_id/answers`:
  typed answers use `{question_id,answer,request_id,answer_kind?:"typed"}`;
  at most 500 Unicode code points. Explicit **I don't know** uses
  `{question_id,request_id,answer_kind:"unknown"}` without an `answer` property.
- `POST /v1/quiz/sessions/:session_id/next`: `{question_id,request_id}`.
- `POST /v1/quiz/sessions/:session_id/abandon`: strict `{}`. This is idempotent,
  preserves actual responses and returns `{status:"abandoned",session_id}`;
  an already proven completed round returns `status:"complete"`.
- `GET /v1/quiz/sessions/:session_id/questions/:question_id/audio`: binary audio
  for the owned, current question, only if that question includes the audio cue.

Modes are `random`, `image`, `audio`, `meaning` and `combined`. Random chooses one
available cue for each question; combined presents the selected cues together
and requires at least two. Counts range from 1 to 50. Explicit audio requests
report `quiz_audio_unavailable` when speech is disabled; random excludes it.
Voice-language support also applies to the selected scope: unsupported languages
remain eligible for image/meaning questions, while explicit audio rounds select
only supported words and random rounds omit the audio cue for unsupported words.

Optional `difficulty` is a strict integer from 1 through 4. The current UI sends
2 by default; omitting it preserves old definition prompts, response fields and
request fingerprints. Explicit difficulty requires a genuine saved example with
an exact target occurrence under Unicode NFKC/case/whitespace normalization.
Substrings and inflected forms do not qualify. The shortest usable saved example
is chosen, bounded to 320 Unicode code points; no generic sentence or definition
substitutes for missing context. All exact target occurrences are masked, and
example translations remain private before submission.

New sessions return `session.difficulty` and `prompt.context`, already containing
the selected spelling hint. Clients render it as plain text without substitution.
`prompt.spelling_hint` is also available. For apple, levels are `AP_LE`, `A__LE`,
`A___E` and `_____`. The third level retains only the first and last graphemes of
the whole word/expression; spaces and punctuation preserve boundaries. Short
targets always hide at least one grapheme and may share hints across levels.

Background preparation records a separate context version and example snapshot.
Stale or missing snapshots count as preparing; up-to-date examples with no usable
context count as `context_unavailable_count`, with no promise of endless retry.
They are excluded from new contextual rounds but remain available to old clients
under the existing readiness rules. Preview never prepares or mutates content.
An example edit invalidates a contextual question before answering, audio or
completion, while legacy questions retain their original compatibility behavior.

The explicit operator rollback is `migrations/rollback/0012_quiz_context.sql`.
It is never run automatically. It retires in-flight contextual rounds before
removing context guards and restores schema head 0011; actual attempts, review
membership and proven completed-round facts remain intact. Re-upgrade safely
rebuilds derived context through the bounded worker.

Round responses are `{newly_accepted,session:{id,status,phase,mode,modes,count,total,answered,
correct,incorrect,unknown,skipped,question,feedback}}`. `newly_accepted` is true only
for the request that inserts an actual answer; reads, retries, starts and Next
return false, so an already accepted answer cannot replay a success sound.
Active questions expose their UUID and cue
prompt, plus `record_id` only for audio. Expected answers are absent until an
actual response has been accepted. Feedback is `{correct,outcome,answer_kind,
knowledge_rank,answer,expected_answer,word_stats}`. Outcomes are `correct`,
`incorrect` and `unknown`, with ranks 2, 1 and 0 respectively. `correct` remains
a compatible boolean; an unknown response has `answer:null`, rather than
invented text or an empty typed answer. Session and resume summaries count
incorrect and unknown separately. Incorrect/unknown feedback also contains
`meaning` and `examples:[{text,translation?}]`, drawn from the current saved
record. At most two real examples appear, only after an actual response. Missing
examples produce an empty array while retaining the saved meaning/explanation;
the server never fabricates examples or calls a model for feedback.
Matching uses the existing Unicode NFKC/case/whitespace normalization without
fuzzy spelling correction or punctuation removal. Feedback remains current until
an explicit Next request within the current round.

Closing the Quiz or returning to setup abandons an unfinished round without a
confirmation flow. A new start also retires older active/preparing rounds if a
best-effort close never reached the server. Old request retries cannot revive an
abandoned round; actual attempts remain available in the independent ledger.

The last actual accepted response establishes completion once every currently
available source-valid question has an actual response and at least one exists.
Wrong and unknown responses count as studying. Seeing Results or pressing Next
is not required. Reads, source invalidation, deleting all remaining questions,
empty/preparing rounds and abandonment alone cannot establish completion. A
completed timestamp and positive question-count snapshot survive later source
edits/deletions. Legacy backfill requires a full requested contiguous set of
actually answered, advanced, non-skipped questions; underfilled or partly
deleted old rounds are left uncounted rather than reconstructed speculatively.

Each accepted response inserts one ledger row in the same transaction as the
question state. It links the tenant, source word, session and question, and stores
the original content source, server attempt time, request key, answer kind and
outcome. The database derives the rank and rejects incompatible kind/outcome
combinations. Unique question/request constraints prevent duplicate attempts.
Migration backfills only definitive actual old typed submissions; absent data
is never inferred to mean unknown. Original typed request digests remain valid.

Feedback's `word_stats` contains `attempts`, `correct_count`, `incorrect_count`,
`unknown_count`, `last_outcome` and `last_knowledge_rank`. These counts are
aggregated from the separate tenant-and-word ledger across historical source
versions; latest results use persisted attempt time and row ID as a stable
tiebreak. Vocabulary rows, encounter counts and FSRS state remain independent.

The missed-item pool contains only points whose latest actual outcome is
incorrect or unknown. A later correct answer removes the pool entry and retains
the original vocabulary and every actual attempt. A later new mistake adds it
again. Pool changes are in the same transaction as the actual answer and are
never performed by previews, reads, abandonment or replay. Source edits retain
membership, and a real point deletion cascades its related pool/history rows.
The migration ranks all outcomes before selecting misses, using persisted
attempt time then attempt ID, so a historical miss cannot survive a later
correct response. A per-point transaction lock preserves that ordering for
concurrent or delayed legacy inserts, including equal-time attempts.

Request IDs bind creation and attempts to their original content and answer kind. Replays cannot
score twice or advance twice. A preparing round can fill using the same creation
request ID once its material is ready. Changed word content invalidates a stale
question, clears its active answer/prompt and skips it. Its actual historical
attempt remains in the separate ledger, with the original source snapshot.
Per-round totals exclude invalidated questions. Deletion removes the retained
question, attempts and prepared payload through the owned composite foreign keys.

Quiz audio checks the current question and saved-content source both before and
after synthesis. A word edit, deletion or question advance during synthesis
prevents audio delivery and evicts the corresponding cached speech. Existing
ordinary point pronunciation remains available through its original endpoint.
Quiz synthesis always speaks the saved word, even when a custom note has a
different editable heading.
