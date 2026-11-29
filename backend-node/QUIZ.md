# Quiz backend

Quiz uses authenticated, tenant-scoped PostgreSQL material and rounds. The browser
sends choices and actual answers; the server chooses words, prepares prompts,
checks spelling, records the attempt and advances the current round.
No quiz action creates a learning encounter or an inferred FSRS/mastery rating.

The Node extension head is `0009_quiz_lifecycle`. `0007_quiz` adds materials,
sessions and questions; `0008_quiz_attempts` adds the independent word-linked
result ledger `lm_quiz_attempts`, while retaining the shared Python Alembic
revision. Quiz rows cascade when their tenant or word is deleted.
`0009_quiz_lifecycle` adds abandoned rounds and an independent completed-round
timestamp, so deleting a word does not erase a Quiz the learner already finished.

## Preparation

Rich word saves, edits and enrichment completion prepare a bounded definition
clue in the same transaction as the saved content. The foreground minimal-capture
path keeps its existing work: preparation happens after a meaning is available.
A background worker repairs missing/stale materials in batches of 25, including
previously saved and imported words. Preparation uses the saved meaning or
explanation and masks explicit target words, including unspaced CJK targets.

This release does not fetch or invent image URLs. Image prompts contain an
explicit `placeholder` and a meaning, so an unavailable image never leaves the
learner with an unanswerable blank picture. This also supplies the textual cue
needed for abstract words. Audio uses the configured speech service.

## REST contract

Every route requires the existing bearer account authentication and trusted-origin
checks. Scope supports `language`, `scene`, nullable `favorite`, and inclusive-start /
exclusive-end UTC timestamps with `date_field="created_at"`. Only saved word-type
records qualify; selection covers the complete matching library rather than the
currently loaded page.

- `POST /v1/quiz/preview`: `{scope,mode,modes?,count,request_id?}`. Returns
  `eligible_count`, `ready_count`, `preparing_count` and `audio_available`. It does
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

Round responses are `{session:{id,status,phase,mode,modes,count,total,answered,
correct,incorrect,unknown,skipped,question,feedback}}`. Active questions expose their UUID and cue
prompt, plus `record_id` only for audio. Expected answers are absent until an
actual response has been accepted. Feedback is `{correct,outcome,answer_kind,
knowledge_rank,answer,expected_answer,word_stats}`. Outcomes are `correct`,
`incorrect` and `unknown`, with ranks 2, 1 and 0 respectively. `correct` remains
a compatible boolean; an unknown response has `answer:null`, rather than
invented text or an empty typed answer. Session and resume summaries count
incorrect and unknown separately.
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
