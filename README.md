# Sayrove

Sayrove is a personal language-learning library for everyday words, expressions,
grammar and corrections. The public Web entry is
[sayrove.up.railway.app](https://sayrove.up.railway.app), with the same account-scoped
PostgreSQL records as the hosted MCP service. See [Web setup](docs/web-deployment.md).

Learn in your existing assistant conversation: ask about a word, compare grammar,
translate an expression or correct a sentence. Sayrove saves learning points to
your signed-in cloud account. The desktop plugin and website share the same library.

Recording is automatic for every language when enabled. The learning page supports
English, Chinese, Japanese, Korean, French and Spanish.

## Product direction

Sayrove is being developed as a language-learning assistant covering vocabulary,
expressions, grammar, listening/speaking practice and personalized review. The
next priorities are an editable learning profile (explicit goals, interests and
real-life situations) and short personalized practice based on actual learning
evidence. Scenario conversations, listening/speaking exercises and progress
views can build on that foundation. These are planned features, not capabilities
of the current cloud API. Keep ordinary questions fast; larger personalization
work must not become a prerequisite for answering a simple vocabulary question.

## Install the desktop Beta

The development branch adds [lightweight capture and durable backend enrichment](backend-node/ENRICHMENT.md).
With a supporting backend, Codex submits only the observed target and necessary context;
the server records it immediately and prepares the study note asynchronously through its
selected provider (DeepSeek by default, with model/vendor adapters). This requires
the Node migration and server-side provider configuration before deployment. See the
[baseline and measured comparison](docs/capture-performance.md) for scope and limitations.

Beta 97 gives the difficulty slider four visible, clickable stops. The selected
stop is filled, and the setup preview uses “I love Sayrove.”

Beta 96 adds four Quiz difficulty levels and sentence-based contextual prompts.
The slider progressively hides letters, from a few missing letters to no letter
hints. New rounds use a saved example containing the exact target; entries
without a usable example are counted separately instead of showing a
definition-only question. Existing clients and rounds remain compatible.

Beta 95 defaults Quiz to All entries. Saved and Not saved remain explicit
filters; switching accounts also resets Quiz to All entries.

Beta 94 prepares Profile statistics and activity in the background so opening
Profile can show a ready snapshot immediately. Account, timezone, date and
content changes invalidate the relevant cache. Native sidebar resources now
have an identity derived from their UI content, so updated bundles advertise a
new resource URI while the original URI remains available for older callers.

Beta 93 gives revealed Quiz feedback a gentle, one-time entrance and enlarges
the dialog so answers and examples usually fit without scrolling on desktop.
The setup intro is removed to make more room for Start quiz. Profile keeps the
learning activity explanation and Less–More legend on the same row. This is a
client UI update; the hosted backend remains compatible without a migration.

Beta 92 adds separate missed-review tracking for words and expressions. Wrong
and “I don't know” answers show the saved meaning and up to two saved examples;
a later correct answer clears the review item while preserving its history.
Correct answers show green feedback and a short confirmation sound. Revealed
answers remain editable for spelling practice, the disabled “I don't know”
button stays visible, and Quiz progress advances with a brief forward motion.
Settings now ends with a feedback link whose recipient is configured separately
on the server; it stays unavailable until the owner supplies an email address.

Beta 91 adds total records, current learning streak and completed quizzes to
Profile. These account-wide figures stay the same when changing the calendar
year. Quiz no longer offers Resume: leaving an unfinished round abandons it,
while its submitted responses remain recorded. Answering the final question
counts the quiz as completed, even before opening the results screen.

Beta 90 adds an explicit “I don't know” Quiz response. Independent Quiz attempts
link to the source word and distinguish correct, incorrect and unknown outcomes,
with unknown ranked below an incorrect attempt and counted separately. Quiz
setup keeps controls stable while choices refresh. Audio prompts use a centered
speaker icon with a gentle continuous pulse (static with reduced motion).

Beta 89 keeps the entry pronunciation and delete buttons transparent like the
bookmark, including hover and pronunciation playback states.

Beta 88 removes the inner focus frame from inline note editing, keeping the
note's appearance and layout the same when it receives focus.

Beta 87 displays Quiz meaning clues as plain text. Prepared images keep their
original aspect ratio within the compact dialog, including square, landscape and
portrait images; unavailable images retain their placeholder and meaning clue.

Beta 86 adds a server-owned vocabulary Quiz. Open the icon to the left of Profile,
choose Random, Image, Audio, Meaning or Combined prompts, and filter by Saved,
language, scene and date added. Quiz material is prepared when notes are saved or
enriched, with a bounded background backfill for older words. Rounds, answer
checks and resume state live in PostgreSQL. Image prompts currently show an
explicit placeholder with a meaning clue. See [Quiz implementation](docs/quiz.md)
for the image limitation and deployment requirements. The icon makes a brief,
infrequent motion that stops while a dialog is open or reduced motion is enabled.

Beta 85 makes Filters and Export more compact, with smaller type and controls.
Their calendars use a 300px-wide surface, 24px date cells and tighter spacing,
so a complete month remains visible in a typical desktop dialog. Filters places
Date range last, immediately above its actions, matching Export's field order.

Beta 84 keeps Filters and Export calendars inside their parent dialog, with
internal scrolling when space is limited. Both calendars stop at the user's
local current date, including keyboard navigation and restored selections;
future custom ranges are also rejected before count and export requests.

Beta 83 fixes confirmed deletion in the native app by forwarding the validated
request through the page bridge, retaining account checks. Dropdown counts stay
on one line and use compact K/M units for large totals, with exact values in
tooltips and accessible names. This release requires a full native runtime rebuild.

Beta 82 preloads All entries, Saved and Not saved totals in the background as
the library initializes, including when restoring saved filters. Opening the
dropdown reuses completed or in-flight totals instead of clearing and requesting
them again. Changes to entries still refresh the counts.

Beta 81 adds totals beside All entries, Saved and Not saved. Counts cover the
complete results under the other active filters and refresh after edits, bookmarks,
deletions and viewing changes. Old filter and account responses cannot replace
current totals.

Beta 80 shows Delete as an icon and gives the entry’s audio, bookmark, trash and
expand icons equal spacing through a shared 32px control size and 4px gap.

Beta 79 gives the entry bookmark an icon-only appearance, without a selected
background or border. The filled bookmark still indicates a saved entry.

Beta 78 makes dropdown menus match their trigger width and edge alignment,
including the compact Profile year selector. Long option labels wrap within the
menu, and calendars retain their independent sizing.

Beta 77 simplifies entries to a right-side bookmark and Delete action, with
Saved / Not saved filters. Deletion removes the entry’s live learning data,
related activity and cached speech, and scrubs retained import and retry payloads.
Previously downloaded exports and separate backups remain independent copies.
Profile uses a compact layout and a relative learning heatmap: each day’s raw
word/phrase encounters are compared with the average on learning days in the
preceding 30 calendar days. Idle days do not dilute that baseline; the first
learning day uses a middle shade. Future dates use faint outlines.

Beta 46 adds a short capture context (`get_settings(for_capture=true)`) that returns
preferences and scene names in one tool call. The desktop reuses validated OAuth
metadata for up to five minutes within an account epoch and uses the existing
authenticated REST routes for hot capture/read operations, avoiding an MCP handshake
for each. Automatic context/save calls each have a 1.5-second foreground budget
(plus a small worker cancellation allowance); explicit saves retain the normal
deadline. Timeouts mean unconfirmed, not saved, and never start a retry loop or
claim a durable background save. Model generation and host tool orchestration are
outside that transport budget. Capture responses include safe phase timings.
The learning Skill skips unsupported cloud profile/history calls and reuses a
fresh context for short follow-ups. The website and hosted backend are unchanged.

Beta 45 gives the packaged learning Skill the display name **Sayrove** and aligns
assistant-facing brand guidance, connection messages and onboarding copy with it.
Legacy integration IDs, account credentials and storage paths remain compatible.

The library filters by Saved: all entries, bookmarked entries or entries not yet
bookmarked. This replaces the former To Learn / Mastered controls in the page.
Bookmarks are independent of encounter counts and review metadata.

Beta 43 brings the export calendar into view when expanded, scrolling only inside
its dialog and respecting reduced-motion preferences. This updates the retained
date control; cloud export remains unavailable in this release.

Beta 42 adds a brief result transition to desktop filter changes, including when
the visible records are identical. Unchanged cards retain their editors and state;
background refreshes remain still, and reduced-motion preferences are respected.
This desktop-only release leaves the hosted website unchanged.

The desktop uses cloud accounts exclusively. The header uses an icon-only Profile
button, optically balanced with Settings while retaining accessible labels. Profile and learning preferences use
shared 560px-wide desktop dialogs with consistent padding and internal scrolling
on smaller screens. Dialogs dismiss through outside clicks or Escape; headers have
no close buttons. Dropdown menus and date calendars float above the dialog without
resizing it. A search clear button appears only while a query is present. Custom English learning guidance saves automatically, including when its text is manually deleted. Profile is a personal account dialog with
a Learning activity view that loads reported activity when opened. Open **Profile → Sign in** to connect the
same account as [Sayrove Web](https://sayrove.up.railway.app). OAuth uses the browser
and PKCE; tokens stay in the macOS Keychain. The desktop does not collect passwords. Reconnecting uses a fresh Keychain entry
when the previous entry is blocked; it retains the new entry across process restarts.
The page distinguishes access denial, required system interaction and app identity
errors without exposing credentials.
Signed-out or offline requests never fall back to a local learning database.

Existing desktop records are imported once after signing in. The import retains
notes, scenes, timestamps, encounter counts, review history and memory state without
creating learning encounters. It is transactional, retry-safe and bound to that
account. Existing cloud edits are preserved when identities overlap; original
legacy data is also retained in a tenant-bound migration archive. The old SQLite
file and a frozen migration copy remain as backups, not an active records mode.
Later account changes do not import that backup again.

Captures, notes, scenes, settings and reviews use cloud storage. Persistent study
rounds, learning-profile/history APIs and file export are not yet exposed by this
cloud release; archived legacy data does not enable those features. Pronunciation
uses the desktop's installed voices for cloud records.

After installing, restart Codex and use a new chat to load the updated runtime
and Skill. Already-running chats can retain the previous plugin process.

Download the **Apple Silicon Mac** ZIP from [GitHub Releases](https://github.com/ZiDiYao/codex-language-memory/releases), extract it, and double-click **Install.command**. Restart Codex and start a new conversation. No Python installation, API key or manual path configuration is needed. The downloaded folder can be deleted after installation.

To upgrade, download the next Beta and run its **Install.command**. The installer validates the package, tests its runtime, backs up the database and switches versions while preserving learning records and settings. Repeating the same installation is safe. It also migrates the earlier source-checkout installation automatically.

- **Check Installation.command**: inspect the installed version and connection.
- **Roll Back.command**: activate the previous packaged version while keeping current data.
- **Uninstall.command**: disconnect MCP and Skill; retain records, backups and release files for recovery.

The repository and release downloads are public. This Beta is not Apple Developer ID signed or notarized; macOS may require its normal Privacy & Security / Open Anyway confirmation. The installer never disables Gatekeeper. Tested on macOS 26.5.1 arm64; other binary targets and clean-machine downloaded-app validation remain outstanding.

Code is installed under `~/Library/Application Support/Codex Language Memory`. Legacy backups and account routing metadata stay under `~/.local/share/codex-language-memory/` (or the existing custom data directory); active learning records live in the account-scoped PostgreSQL database. An existing `CODEX_HOME` is respected. Other Codex settings, servers and skills are preserved. See [installation, upgrade and recovery details](docs/beta-release.md).

This installer connects the local MCP server and Skill directly. It does not publish to or install from the official plugin directory. Portable plugin manifests are included for authoring; avoid registering a second copy through a marketplace.

For source development, Python 3.10+ is supported (tested with 3.12):

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm ci --ignore-scripts
npm run build
codex mcp add language_memory -- "$PWD/.venv/bin/python" "$PWD/server.py"
mkdir -p "$HOME/.agents/skills"
ln -s "$PWD/.agents/skills/language-memory" "$HOME/.agents/skills/language-memory"
```

The source instructions are an alternative to the Beta installer. Inspect an existing registration before replacing it. Database files, environments, credentials and release artifacts are ignored by Git. [Build and test the packaged Beta](docs/beta-release.md#building-and-checking-a-release) before distributing a new version.

## Experimental remote backend

The repository also contains a separate PostgreSQL-backed HTTP service for hosted
learning records, overlapping scenes and account-scoped operations. It exposes
Streamable HTTP MCP and a REST API, validates access tokens from an external OAuth
provider, and includes nonroot Docker images, Compose setup and explicit database
migrations. Choose the new [Node.js implementation](docs/node-backend.md) or the
retained [Python implementation](docs/remote-backend.md). Both use the same
PostgreSQL schema and account identities. Existing local learning data is not
uploaded or migrated automatically.

The Web library supports authenticated browsing, scene/type filters and editing.
Document exports and local pronunciation remain in the desktop version. This is
not a published directory plugin; Auth0 provides authorization. See
[setup, provider requirements, tests and release boundaries](docs/remote-backend.md)
and the [configured Sayrove remote package](packaging/remote/README.md).
That package targets `https://language-memory-api.up.railway.app/mcp` with DCR
authorization through Auth0. Provider configuration and actual Codex OAuth
acceptance remain distinct from deployment health; see [Auth0 setup](docs/auth0-setup.md).

## Try it in Codex

Equivalent requests work in any language; these examples are in English:

1. `Enable learning records in Sayrove.`
2. `What does approach mean in "The new approach worked"?`
3. In a new conversation: `Have I asked about approach before?`
4. `Quiz me on one of my English words.` Codex should ask first, wait for your answer, then explain and record the result.
5. `I know this now.` Or: `Delete that record`, `Pause recording`, `Is recording enabled?`
6. `Open the language learning page`, `Switch the interface to Spanish`, or `How many records do I have in each language?`
7. `Export my English expressions to Word`, `Export all my records as PDF`, or `Prepare a Notion import`.
8. `Explain my Japanese grammar in Chinese, keep it brief, and use travel examples.` Then in another conversation: `Based on my learning history, what should I practice?`

Automatic capture depends on Codex selecting the skill and calling tools. It can miss a point. Use `Remember this` or `Save the language points from this conversation` as explicit fallbacks. The integration does not listen to every message, scan chat history, or inject all records into every conversation. Records enter the current model context when Codex retrieves them.

MCP operations follow the client's approval policy. A rejected write is reported as unsuccessful. The skill only confirms a save after a successful tool result.

## Local page

Beta 35 gives newly appearing search results a short fade and gentle upward motion. Switching filters reuses unchanged cards, so identical results stay still and keep their expanded state. Only new results animate; background synchronization stays quiet and the system's reduced-motion preference is respected. Results from a previous query cannot flash back while a new query is being typed.

Beta 34 adds a small speaker button beside each record title. Click to hear the word or expression; click the same button again to stop, or another record to switch. Pronunciation uses the Mac's installed system voices through its audio output, including headphones. English uses Samantha (US), with Daniel for en-GB records. Chinese, Japanese, Korean, French and Spanish use their corresponding system voices. No API key is required. Unsupported or unavailable voices show an error. Listening never changes learning encounters, mastery or review state.

The desktop plugin also registers **Sayrove** as a native sidebar MCP App. On hosts supporting OpenAI's global UI entrypoint, open the plugin from the sidebar (and pin it if the host offers that option). It renders the same page, with the same markup, styles and controls. The native app uses the MCP bridge instead of a localhost connection. Beta 37 routes both views to the signed-in cloud account; the original SQLite engine remains in source for compatibility and isolated tests. The host controls discovery and pinning: local registration alone does not guarantee a sidebar icon in every Codex version. Restart or reload the plugin after upgrading. Desktop sidebar click-through verification is separate from protocol tests.

Ask Codex to open the learning page. `open_memory_page` returns a local URL that Codex can open in its browser side panel when that capability is available. Otherwise, open the returned URL in a browser.

- Select a language and an optional **Scene** to see its recent learning history. Use **All**, **Word**, **Expression**, or **Grammar** to narrow the same view. **All** also includes correction records. Scenes overlap: a single record can belong to several, and each can mix words and expressions. The page stays a single compact list.
- Codex classifies new learning points from their meaning and context, reusing existing scene names or adding suitable new ones. For example, rinse and washing-related rub belong to **Cleaning & hygiene**, turn on/off a device to **Device controls**, and sneeze/cough/fart to **Body reactions**. These are examples rather than a fixed taxonomy. Conservative local defaults also cover a few common cases for older clients and legacy data. The page does not run a background AI service. Ask Codex to organize older notes semantically, or edit their scenes directly in an expanded record; these edits do not add encounters or change review progress.
- Expand a record into one freely editable note. Its initial text contains the captured title, meaning, explanation, context and examples. Change, add, reorder or remove any text; there are no required sections. The first nonempty line becomes the card title. Edits auto-save quietly after a short pause or on leaving the note. There is no permanent save notice. Failed saves show inline recovery controls; concurrent changes preserve the draft and show a conflict message. Editing does not add encounters or reviews.
- Use the bookmark **Save / Saved** action on the right of a card. **Saved** filters all entries, saved entries or not-saved entries without changing review metadata. **Delete** asks for confirmation, then removes the entry and its related live notes, encounters, views, review data, retained payloads and audio cache. Cancelling keeps the entry. Already downloaded files and independent backups are separate copies.
- Open **Settings** in the top-right corner to change recording, captured types, or interface language. English is the initial interface language. Settings save immediately.
- Scroll to load more records automatically. The visible page checks for database changes every three seconds and when focused. Active edits are preserved. There are no page numbers or Refresh button.
- **Export** starts with language, scene, type, Saved and date filters. Confirm an inclusive date range in the floating calendar, then choose the file format. Saved and Not saved retain their distinct scopes. All matching records are included, even if not loaded on screen; Back preserves the choices.

The current note is returned to Codex and used by full-note exports in every format, including JSON. Terms-only export uses the current note title. Selected-section export explicitly uses the structured fields captured by Codex (original title, meaning, explanation, examples and optional translations/context/correction); it does not parse later freeform note edits. This source distinction is shown in the dialog. Excluded fields are removed before rendering every format, including JSON and both Notion views. User edits, including empty notes, survive repeated encounters. Existing records are converted to note text on read without discarding their original data. Older Betas cannot display custom notes, but preserve them for a subsequent upgrade.

Card headings wrap naturally with the window width and show at most three lines, with an ellipsis only when the text exceeds that space. There is no fixed word limit; titles that fit remain fully visible. Hover and accessible labels retain the full title, and expanded notes retain the complete editable text. Expanded cards keep the same compact header. Notes and previews share a flush-left edge, including fullwidth opening punctuation, without rewriting stored text. Expandable records, menus and dialogs use short transitions. System reduced-motion preferences disable movement. Search updates as you type; background synchronization preserves expanded records and active edits.

The language dropdown contains only languages with saved records. The first saved point adds its language; deleting the last point removes it. Language and type filters combine with search and apply to exports. Every language is eligible for capture, including languages outside the six interface translations. Regional variants share a group while records keep their exact tags. First-language and interface settings remain independent of these groups and do not translate saved content.

The server binds only to loopback and uses a random URL token. The page shares the MCP database. A page started by MCP stops with that MCP process; ask Codex to open it again if its URL expires. To run a standalone page against the same database:

```sh
.venv/bin/python dashboard.py
# Use an isolated database for development:
.venv/bin/python dashboard.py --db /absolute/path/to/test.sqlite3
```

## Export

The export dialog selects groups by language, Saved, scene, type and date added. A floating calendar selects an inclusive start/end range, with month navigation and keyboard controls. Confirm dates commits the range; Choose format advances to the file formats. The page always exports complete editable notes, then asks for the file format. It has no keyword search or content selector and does not inherit the history view's search term.

A compact message shows the last-export cutoff, stored in SQLite for the same filters and marked on the calendar. It also shows the start date, record count and format, so a partial range is not presented as complete earlier coverage. Previews, empty selections and rendering failures do not advance it. Browser history is recorded after writing the download response; Codex file exports are recorded after writing the file. The browser may still cancel saving a delivered response. Earlier Beta exports were not tracked and are not reconstructed. A future end date is capped at the actual export snapshot time.

The page and `export_points` tool support PDF, Excel (`.xlsx`), Word (`.docx`), a Notion import ZIP, and JSON for direct reading. Codex can also read records through `find_points` without generating a file. Tool exports are saved in an `exports` directory beside the database; browser exports download normally. No data is uploaded automatically.

The MCP request supports `content="notes"` (default), `content="terms"`, or `content="sections"` with `fields` such as `["meaning", "examples", "translations"]`. `translations` controls example translations and requires `examples`; `meaning` includes the captured definition/translation. Use `include_metadata=false` for a minimal file. `kinds` supports several types; use it instead of `kind`. `start_at` is inclusive and `end_at` exclusive, both timezone-aware ISO timestamps, with `date_field="created_at"` or `"last_seen_at"`. The page converts local calendar dates to UTC, including daylight-saving changes. Filters are read again at export time so deleted records are not silently included from a stale preview.

The Notion ZIP contains a Markdown page per record and a CSV table, as alternative import views. Follow [Notion's import instructions](https://www.notion.com/help/import-data-into-notion). This creates an import file, not a live Notion connection or published page.

PDF export embeds a local TrueType font that covers the exported characters. macOS Arial Unicode is detected automatically. On other systems, set `LANGUAGE_MEMORY_PDF_FONT` to an installed `.ttf` file covering the required languages. If no suitable font exists, export fails with a clear message instead of silently producing missing-glyph boxes. Word and Excel require suitable fonts in the application opening the document. No proprietary fonts are bundled.

## Guided study with Codex

Say “Help me study my saved English for five minutes” or “What should I practice today?” Codex resolves the learning language, reads your preferences, and starts a small round from the FSRS queue. The default is three points, one question at a time, using your current editable notes.

FSRS determines when a point is due. Codex uses its category, your last actual answer and explicit interests to choose a contextual vocabulary question, expression exercise, grammar contrast or sentence correction. It waits for your answer, explains the specific gap, and records the outcome. Hints and immediate practice after an explanation are assisted; reading an explanation alone is not a scored review. Your Mastered choice stays independent.

The queue includes selection reasons, the most recent attempt and counts before the batch limit. It excludes empty notes and can exclude IDs already practiced or skipped in the current round, so an unchanged assisted/skipped schedule does not create a loop. When nothing is due, a schedule-only question gets the schedule; an explicit request to practice now can select upcoming points and is identified as early practice. It finishes the agreed round and respects “Stop” immediately.

This uses the Skill and MCP tools, with no additional AI service or chat UI. Study rounds live in the existing SQLite database. The current question, hint flag and progress survive process restarts and new chats. Each answer and progress change commit together; retries cannot add another attempt. Concurrent chats must use the current session version, and edited/deleted notes cannot silently receive an answer to an outdated question. Skill activation is model-driven, and the extension does not send proactive messages while you are away.

### Try the persistent round

In a new Codex chat with the updated extension:
1. Say “Help me review my saved English for five minutes.” Codex must call `get_learning_profile`, `start_study` and `prepare_study_question` before asking the first question.
2. Say “Give me a hint.” Codex updates the pending question's assistance flag before giving the hint.
3. Say “Pause here.” Start another chat and say “Continue my English review.” The persisted question and hint flag should return.
4. Answer. Codex calls `submit_study_answer` exactly once (not also `record_review`). The hint-assisted attempt must not alter FSRS timing.
5. Finish the round. Check actual attempts with `get_point_history`; mastery remains your choice.

Developer requests to improve the extension must not start a lesson. If tools are missing in an older chat, reconnect/restart Codex and start a new chat. Tool-level tests establish persistence and idempotency, not guaranteed model selection or grading.

## Capture decisions

Codex identifies the actual learning gap. When settings advertise lightweight capture, it submits only kind, target language, title and necessary original context to `capture_points`. The backend performs normalized deduplication and atomically records the encounter with a durable enrichment job. Its server-side AI prepares the definition, explanation, examples, translations and scenes outside the foreground request. Pending content is shown as being prepared and is excluded from quizzes. Backend enrichment never creates another encounter, review result or mastery change, and cannot overwrite a custom note or resurrect a deleted record.

Older backends retain the rich `save_points` contract: Codex generates the contextual definition, explanation and two to five distinct examples before saving. The same content validation is applied to backend-generated notes; freely edited notes remain unrestricted. Legacy incomplete records can be enriched through `update_point`, preserving existing examples and user edits. Do not use that manual enrichment workflow on pending backend jobs. The page displays job state; it does not run an AI worker in the browser.

| Request | What to capture |
| --- | --- |
| Ask what a word means here | That word's specific contextual meaning |
| Ask why one preposition or grammar form is used | The rule or usage contrast |
| Ask to correct your own sentence | Original, correction, and reason |
| Ask how to express something naturally while learning | A useful phrase or sentence-level expression |
| Translate an unrelated work document | No presumed vocabulary gaps; wait for learning intent or an explicit point |

Only necessary learning context is stored. A translation does not imply every word is unknown. A Japanese word explained in Chinese belongs to the Japanese group. Asking once or answering once does not imply mastery.

## Storage and tools

Each knowledge point has an ID, type, target language, title, stable sense key, meaning, explanation, examples, optional context/correction, creation and last-encounter timestamps, encounter count, mastery, and last review timestamp/result. Mastery is `new` (To Learn) or `mastered` (Mastered). Legacy `learning` records migrate to `new`. Review results never automatically change mastery. Merged encounters preserve each new context in history; the primary meaning also keeps its latest context. Word records retain additional meanings in `additional_senses`.

FSRS-6 (`fsrs==6.3.2`) updates each point's memory state after actual unassisted recall, using default parameters and 90% desired retention. The review queue prioritizes overdue points, then unassessed points. Skipped or assisted attempts are preserved as evidence without changing the schedule; asking a question does not count as a failed quiz. Codex reads observed histories and explicit, language-specific teaching preferences to personalize explanations. No personal parameter fitting or overall proficiency scoring is claimed. See [the learning model and primary references](docs/learning-model.md) for rating semantics, uncertainty, evaluation and migration details.

| Tool | Purpose |
| --- | --- |
| `get_recording`, `set_recording` | Read or change the persistent recording switch |
| `get_settings`, `update_settings` | Read or patch `enabled`, `enabled_types`, and `ui_language` |
| `open_memory_page` | Start or retrieve the local page |
| `open_memory_app` | Open the same UI as a native MCP App; registers a global sidebar entry |
| `memory_app_request` | App-only transport for validated page actions and exports; hidden from model tool selection |
| `list_languages` | List language groups and record counts |
| `list_scenes` | List overlapping scenes and distinct record counts, optionally scoped by language and type |
| `capture_points` | Minimal observed targets; supporting cloud backend deduplicates and enriches asynchronously |
| `save_points` | Batch save with per-item added, merged, skipped, or failed outcomes |
| `find_points` | Search by scene, keyword, type, language, mastery, or missing generated content; follow `next_cursor` for more |
| `review_queue` | Due FSRS points, then unassessed; current notes, latest attempts, scope counts, round exclusions and optional early practice |
| `start_study`, `get_study` | Start or resume a persistent round from saved records |
| `prepare_study_question` | Save the current question and irreversible hint flag before display |
| `submit_study_answer` | Commit one answer and advance progress atomically |
| `set_study_state` | Pause, resume or finish without grading an unanswered question |
| `record_review` | Record an actual quiz attempt idempotently and update FSRS when eligible |
| `get_point_history` | Read encounter contexts, quiz evidence and an explicitly uncalibrated memory estimate |
| `get_learning_profile` | Read language-scoped practice counts, recurring points and stated preferences |
| `update_learning_preferences` | Store or clear explicit explanation language/style, goal and example interests |
| `update_point` | Edit content or user-controlled mastery |
| `delete_point` | Delete by ID |
| `export_points` | Export all matching records locally as PDF, XLSX, DOCX, Notion ZIP, or JSON |

Words are unique by target language and normalized title. Different meanings are retained inside that one record, using stable sense keys, and appear together in its generated editable note. Expressions, grammar and corrections still use type, language, title and sense key. Codex reuses an existing title for inflected forms; the backend does not guess linguistic equivalence between different spellings. A fresh question updates the record’s latest encounter, moves it to the top of unfiltered history, and increases `repeat_priority`. Multiple meanings in one batch count once; exact retries do not add encounters, priority or timestamps. User-edited notes remain unchanged by capture, with new meanings retained in the structured data.

A new encounter gets a new `request_id`. Retries reuse the same ID and exact parameters, so they cannot increment the count again. Saves and receipts commit in one SQLite transaction. Deleting a record leaves a content-free request hash and receipt so retrying the old save cannot recreate it. `source=automatic/explicit` describes a save's origin; it is not a recording-mode preference.

Each quiz attempt also requires a fresh `request_id` through `record_review`. Repeat the same arguments and ID on retry. Legacy `update_point` patches containing `review_result` fail without making changes; migrate them to `record_review`. Existing latest-review summaries are preserved but do not fabricate past FSRS history. Deletion removes the point's encounters, review events and scheduler state together. Preference fields can be forgotten by setting them to null through `update_learning_preferences`.

Paused recording blocks new saves, including explicit ones. Queries, review, edits, and deletion remain available. Type restrictions also apply to explicit saves. Upgrade compatibility ignores retired `capture_mode`, `target_language`, and `target_languages` preferences while preserving existing data, the recording switch, type selection, and UI language.

## Tests and verified boundaries

[Beta 33 verification](docs/beta33-testing.md) covers overlapping scenes, combined scene/type/language filters, simple inline editing, export scope, legacy compatibility and the packaged upgrade.

```sh
.venv/bin/python -m pip install -r requirements-dev.txt
npm ci --ignore-scripts
npm run build
.venv/bin/python -m unittest discover -s tests -v
node --test tests/*.mjs
```

[Beta 15 guided-study results](docs/beta15-testing.md) cover a 25-step final conversation acceptance set, including targeted reruns for issues found during development. There are now 119 Python tests and 17 Node tests. [Code structure and refactor checks](docs/code-structure.md) describe the shared action dispatcher, transactional save helpers and independently tested frontend loading flow. [Beta 26 results](docs/beta26-testing.md) additionally cover MCP process restart, atomic review/progress writes, concurrent retries, hint retention, pause/resume, edits and deletion. [Beta 27 results](docs/beta27-testing.md) cover the native sidebar integration and verification in Codex.

[Beta 14 acceptance results](docs/beta14-testing.md) cover 35 real Codex turns, five replays of model-generated saves through the installed runtime, 86 Python tests, five JavaScript tests, and the packaged installation lifecycle.

The Python tests use isolated databases and cover persistence, query filters, language separation, sense deduplication, partial batches, rollback, concurrent idempotent retries, deletion without resurrection, legacy preference migration, settings validation, local HTTP protections, cursor pagination under concurrent inserts, legacy mastery migration, generated-content requirements, cross-process change detection, complete filtered exports, multilingual Office/Notion content, literal spreadsheet formulas, PDF text/font errors, and an MCP session restart with review/update/delete/export. Learning-model checks cover exact scheduling agreement with upstream FSRS across successful and failed recalls, assisted/skipped attempts, review retries and rollback, chronological prediction scoring, history pagination, language-scoped preferences, deletion cascades, legacy history gaps and clock reversal. These verify software behavior, not educational effectiveness. Node tests check translation completeness and matching placeholders for all six UI locales, language selection, and inclusive local date ranges across daylight-saving changes. Export tests verify date/type filtering, preview counts, and field exclusion in all five formats.

A real Codex CLI conversation was tested against the local user's database: four learning questions produced one automatic `save_points` call with four successful additions, one each for English, Chinese, Japanese, and Korean. No explicit save request was included. These are local acceptance-test records; they are not shipped in the repository.

A separate Codex CLI session, without explicitly naming the skill, retrieved all four records and asked a Japanese question without showing its answer. The Codex browser was used to verify immediate settings writes, persistence after reload, sequential rapid changes, and the French and Spanish interfaces. Earlier CLI/App Server tests also verified a quiz, waiting for an answer, and writing the review result into an isolated database. A further isolated real Codex CLI session automatically captured a French expression with its definition, explanation, and example, then exported it to Word. Browser checks verified both mastery transitions, custom language menus, 65 unique records loaded by scrolling, and automatic synchronization after an MCP content update. PDF and Word samples containing English, Chinese, Japanese, and Korean were rendered and visually inspected. Excel and Notion exports were parsed to verify content and structure; actual Notion import has not been tested.

After upgrading, restart or reconnect the MCP server and open a new Codex conversation to load changed tool schemas and skill instructions. Desktop skill discovery and write approvals should still be checked in your own installed client with the examples above; capture on every turn is not guaranteed.

The FSRS integration was also exercised in real isolated Codex App Server conversations: explicit preferences persisted across chats, personalized questions withheld their answers, unassisted success advanced memory without changing mastery, assisted answers did not train the scheduler, and repeated meaning questions added encounters rather than failed reviews. A progress question retrieved the evidence and declined to infer an overall English level from one practiced sense. A fresh ordinary word lookup automatically loaded the saved teaching preferences. These are observed cases, not a guarantee of model behavior on every turn.

Source identifiers, comments, documentation, and skill instructions are written in English. Localized UI strings and multilingual learning fixtures retain their original languages.

## Official references

- [Codex skills](https://learn.chatgpt.com/docs/build-skills)
- [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
- [Codex hooks and their limits](https://learn.chatgpt.com/docs/hooks)
- [Plugin packaging](https://developers.openai.com/plugins/build/plugins)

This MVP uses a skill and local stdio MCP configuration. It does not require a hosted service, account system, native settings extension, chat UI, vector database, or review-generation service.

### First language and explanations

Settings asks for the user's first language; it is never inferred from the interface
or target language. The UI still defaults to English. Definitions, grammar notes,
feedback and example translations use the confirmed first language by default.
The user can override the explanation language globally in Settings or per learning
language through Codex. Specific preferences take precedence over global ones.
Original expressions and examples stay in the language being studied.
Changing a preference does not instantly translate the library: Codex explains relevant
records in that language in conversation and rewrites stored content when requested.
User edits are preserved. The backend does not make a second AI request.

To add the installed Beta to the native Codex Plugins directory, double-click
**Connect Extension.command**. After its first successful connection, future installs
also refresh the native plugin. See [release operations](docs/beta-release.md).
