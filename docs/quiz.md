# Vocabulary Quiz

The Quiz entry sits immediately before Profile in the native and cloud headers.
Its modal reuses the existing dialogs, pickers, local date calendar, compact type,
outside-click dismissal and Escape behavior. The wider 720px desktop surface
uses up to 800px of available height, with compact cues and side-by-side examples
on wider windows. The frame stays the same size when feedback appears; short or
narrow windows retain internal scrolling. Dates remain the last scope control.

## Learner flow

The difficulty slider has four steps: a few missing letters, more missing
letters, only the first and last letters of the whole answer, and no letter hints. The initial selection
is level 2. Four hollow circles mark the available stops; the selected stop is
filled, and each stop can be clicked directly. The setup preview uses
`I love Sayrove.` with `Sa__ove`, `Sa___ve`, `S_____e` and `_______`.
Each new question places the hint inside an actual saved example
sentence. The backend masks every occurrence and returns no answer or example
translation before submission. The Meaning wire mode is labeled Context in the
interface, with the saved meaning serving as an additional clue.

Only examples containing the exact answer can supply contextual questions.
Inflected or unrelated matches are excluded. Entries lacking a usable example
are counted separately from materials awaiting preparation. This does not
change the entry, create an encounter or infer a learning result. Difficulty is
stored with the round; older clients and existing rounds retain their original
behavior when the new field is omitted.

Choose Random, Image, Audio, Context or Combined. Combined presents at least two
selected cues on the same question; Random chooses a cue on the server for each
item. Scope defaults to All entries for words and expressions and supports
Saved or Not saved, language, scene and inclusive local dates added. Separate Review and
Type selectors support previously missed items and words, expressions or both.
Rounds contain at most the selected 10, 20 or 50 eligible prepared items, sampled
across the complete scope. Review scope composes with the other filters.

The server returns one question without its answer. The learner types an answer
or explicitly chooses **I don't know**, sees feedback and advances explicitly. Case and Unicode whitespace
are normalized; spelling is not graded by a fuzzy browser comparison. An
ambiguous network failure retains the same idempotency key for a retry. Closing
the modal or returning to setup abandons an unfinished round without a
confirmation. Every fresh opening starts at setup; no Resume flow is offered.
Actual responses remain in Quiz history. A new server round also retires older
active/preparing rounds if the close request was not delivered. Account changes
invalidate all private UI state.

The compact progress bar rushes forward and settles after each confirmed
response, with a brief highlight. Repeated renders do not replay the motion;
new rounds and changed totals reset immediately. Reduced-motion preferences
use an immediate update while the accessible progress value stays current.

Wrong and unknown responses reveal the saved meaning and at most two saved
examples below the answer. Missing examples are not invented. Correct feedback
is green; incorrect and unknown feedback is red, with distinct written labels.
Confirmed feedback fades in with a small upward motion once per question.
Repeated renders retain its content and do not replay the reveal. Reduced-motion
preferences show feedback immediately and stop an in-progress reveal.
**I don't know** remains in place, disabled and grey after submitting a response.
The answer field stays editable after reveal for spelling practice. Practice
edits survive feedback rerenders but do not resubmit, change the first result or
clear a missed item; moving to another question clears the practice text.
A new correct response plays a short original, locally synthesized confirmation
chime. Replayed requests, reads, rerenders and stale account/dialog responses do
not replay it; audio availability never blocks the answer flow.

## Preparation and persistence

Node extension migration `0007_quiz` adds tenant-scoped materials, sessions and
questions. Existing words are backfilled in bounded background batches. Rich
saves and enrichment commits refresh materials; starting a round does not invoke
a language model. Current material is derived from a saved word's meaning or
explanation, with the answer masked out of the clue. Unready words are reported
separately from ready words.

Migration `0010_quiz_review` adds an independent tenant/point review pool.
Incorrect and unknown attempts put the item in the pool; a later correct attempt
removes only its pool membership. The source record and every actual attempt
remain intact. Backfill selects the latest actual outcome before determining
membership, so an older mistake cannot resurrect a subsequently correct item.
Quiz preparation and source-bound audio support words and expressions.

Migration `0008_quiz_attempts` adds an independent Quiz result table linked to
the tenant, word, round and question. Correct, incorrect and unknown are distinct
stored outcomes, ordered as ranks 2, 1 and 0. Typed mistakes and explicit unknown
responses have separate counters in round results and per-word aggregates.
An unknown response has no fabricated answer text. Each request is committed
once; retries cannot add another result or change the original response kind.
Historical attempts retain their content source when a word is edited, while
word deletion removes its retained Quiz data. Only definite actual legacy typed
submissions are backfilled; missing history is never treated as unknown.

Migration `0009_quiz_lifecycle` adds independent completion timestamps and
abandoned-round state. The last actual response completes a round when all
available valid questions have responses; correct, wrong and unknown all qualify.
Opening Results is not required. Partial, empty and skip-only rounds never add a
completed Quiz. Completed facts survive later word edits/deletions; legacy
backfill accepts only provable full requested rounds.

Profile receives lifetime library totals, consecutive learning days and completed
Quiz count through `GET /v1/activity`'s `summary`. These figures do not change with
the selected calendar year. Actual Quiz responses have a separate `quiz_count`
in heatmap days/baselines/totals and never masquerade as vocabulary encounters.

Audio uses the authenticated saved-record speech service. Audio-only starts are
unavailable when that service is disabled, and Random excludes audio in that
case. Changed or deleted source words cannot play new audio against an old
expected answer. Source deletion also removes its Quiz material and questions.

Quiz attempts and scores are Quiz records. They do not add vocabulary encounters
or infer FSRS/mastery results. No public MCP learning tools were added: the native
page forwards a fixed allowlist through its account-bound app bridge.

## Images

This release uses an explicit image placeholder and a meaning clue. It does not
present an unverified URL or a generic illustration as a verified picture of the
word. Abstract words can retain an image context plus a definition when verified
images are added later.

Meaning clues are plain text below the image. The image renderer preserves each
image's intrinsic aspect ratio, with a 180px / 24vh maximum height (150px / 22vh
on short windows) and the dialog's available width. It supports square, landscape and portrait media without
stretching or cropping. A future prepared image can use
`{status: "ready", data_url: "data:image/png;base64,..."}` (PNG, JPEG, WebP or GIF,
at most 8 MiB of encoded data), accompanied by an answer-safe meaning clue.
Only a successfully decoded image replaces the placeholder. Remote URLs and SVG
are not loaded, and old image sources are cleared when the question disappears
or the account changes. The current backend still returns placeholders.

DeepSeek's current [Web Tools](https://api-docs.deepseek.com/guides/web_tools/)
support web search, but the documented image-search workflow describes searching
from an input image and does not establish reliable word-to-image retrieval.
Its separate [Search API](https://api-docs.deepseek.com/guides/search/) does not
support image search. [Vision](https://api-docs.deepseek.com/guides/vision/)
can verify a candidate against a specific meaning, once a trustworthy image
source is available. The current note-generation adapter uses strict JSON and
rejects server tool calls, so media lookup needs a separate adapter rather than
silently changing note generation. No production image search was performed.

## Deployment

Beta 92 includes feedback, missed review, editable spelling practice and animated
progress. Apply migrations through `0011_feedback_contact` before updating clients.

Deploy the Node backend with its normal pre-deploy migration before enabling the
updated clients. REST and MCP settings advertise `_capabilities.quiz`; clients
keep the entry hidden when an older backend does not advertise support. Build
both the native MCP page and cloud web assets from the same source. The native
runtime includes new validated Quiz bridge modules and needs a full rebuild.

The REST routes are `POST /v1/quiz/preview`, `POST /v1/quiz/sessions`,
`GET /v1/quiz/sessions/:id`, `POST /v1/quiz/sessions/:id/answers` and
`POST /v1/quiz/sessions/:id/next`. Session and question IDs are UUIDs. Scope and
answers are request bodies, never URL query strings. Every operation is
authenticated and tenant scoped; mutations require the write scope.
Question audio uses `GET /v1/quiz/sessions/:id/questions/:question_id/audio`,
with source checks before synthesis and again before delivering playable bytes.
`POST /v1/quiz/sessions/:id/abandon` accepts a strict empty object and preserves
actual Quiz results.
