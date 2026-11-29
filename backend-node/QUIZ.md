# Quiz backend

Quiz uses authenticated, tenant-scoped PostgreSQL material and rounds. The browser
sends choices and actual answers; the server chooses words, prepares prompts,
checks spelling, records the attempt, advances the round and restores progress.
No quiz action creates a learning encounter or an inferred FSRS/mastery rating.

The Node extension migration is `0007_quiz`. It adds `lm_quiz_materials`,
`lm_quiz_sessions` and `lm_quiz_questions`, while retaining the shared Python
Alembic revision. Quiz rows cascade when their tenant or word is deleted.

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
  `eligible_count`, `ready_count`, `preparing_count`, `audio_available` and a minimal
  `resume_session` summary for the account's latest active round. This read does
  not prepare content, mutate a round, or write learning evidence.
- `POST /v1/quiz/sessions`: the same choices with a required `request_id`.
- `GET /v1/quiz/sessions/:session_id`: restore the server round.
- `POST /v1/quiz/sessions/:session_id/answers`:
  `{question_id,answer,request_id}`; at most 500 Unicode code points.
- `POST /v1/quiz/sessions/:session_id/next`: `{question_id,request_id}`.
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
correct,skipped,question,feedback}}`. Active questions expose their UUID and cue
prompt, plus `record_id` only for audio. Expected answers are absent until an
actual answer has been accepted. Feedback is `{correct,answer,expected_answer}`.
Matching uses the existing Unicode NFKC/case/whitespace normalization without
fuzzy spelling correction or punctuation removal. Feedback remains current until
an explicit Next request; a recreated repository/process can restore it.

Request IDs bind creation and attempts to their original content. Replays cannot
score twice or advance twice. A preparing round can fill using the same creation
request ID once its material is ready. Changed word content invalidates a stale
question, clears its answer/prompt and skips it. Deletion removes the retained
question and prepared payload through the owned composite foreign keys.

Quiz audio checks the current question and saved-content source both before and
after synthesis. A word edit, deletion or question advance during synthesis
prevents audio delivery and evicts the corresponding cached speech. Existing
ordinary point pronunciation remains available through its original endpoint.
Quiz synthesis always speaks the saved word, even when a custom note has a
different editable heading.
