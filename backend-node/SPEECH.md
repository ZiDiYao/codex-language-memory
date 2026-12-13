# Backend pronunciation

`GET /v1/points/:id/audio` authorizes the caller using the normal REST JWT and
retrieves the point through that verified tenant. AI providers speak only the current
editable `note_title` (or original title when the field is absent), never a text
or URL supplied in the audio request. Empty or excessively long titles are
rejected. No query parameters or request body are accepted.

A successful response is audio bytes with `audio/wav` (DeepSeek) or `audio/mpeg`
(compatible providers), `Cache-Control: private, no-store`, `nosniff`, and
`X-Sayrove-Speech-Source: ai` (synthesis) or `dictionary` (Oxford recordings). The client fetches with its bearer token and plays
the returned bytes using Web Audio, activating its reusable audio context in the
original speaker click before waiting for the backend. On browsers without Web
Audio, standalone pages use a Blob URL and native MCP Apps use a bounded
`data:audio` source explicitly declared in the resource CSP. A blocked playback
keeps its prepared audio for a second click rather than fetching it again.
No public audio URL, provider credential, or local operating-system voice is needed.
The listening UI identifies the active source as AI-generated or Oxford human-recorded pronunciation.

## Azure Speech

Configure these values in the hosted **backend service variables**, keeping the
key out of frontend configuration, source control and Docker images:

```sh
SAYROVE_SPEECH_PROVIDER=azure
AZURE_SPEECH_KEY=your-server-side-secret
AZURE_SPEECH_REGION=eastus
SAYROVE_SPEECH_VOICE=en-US-JennyNeural
```

Remove any previous `SAYROVE_SPEECH_BASE_URL`; Azure uses the fixed regional
Microsoft TTS host and rejects custom endpoints. Existing wordbook and Quiz
speaker buttons use the same authenticated audio routes. English words and
sentences are supported; no database migration is needed. The standard neural
voices are `en-US-JennyNeural` and `en-GB-SoniaNeural`. Plain `en` uses the
configured voice; explicit `en-US` or `en-GB` selects its corresponding voice.
Other languages return `speech_language_unavailable`.

The provider sends escaped SSML and the key in a request header to
`https://<region>.tts.speech.microsoft.com/cognitiveservices/v1`. It returns
validated, bounded MP3 audio under the existing cancellation, rate and cache
limits. Provider errors never expose upstream bodies or credentials.
See [Azure text-to-speech REST documentation](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/rest-text-to-speech).

## Oxford human recordings (Sandbox)

```sh
SAYROVE_SPEECH_PROVIDER=oxford
OXFORD_APP_ID=your-server-side-app-id
OXFORD_APP_KEY=your-server-side-app-key
SAYROVE_SPEECH_BASE_URL=https://od-api-sandbox.oxforddictionaries.com/api/v2
SAYROVE_SPEECH_VOICE=en-gb
```

`en-gb` and `en-us` are supported defaults. An explicit `en-GB` or `en-US`
record language selects its corresponding dialect; plain `en` uses the configured
voice. Dictionary playback queries the original saved English `title`, rather
than a translated or descriptive `note_title`. Only exact headwords with audio
are accepted. Other languages return `speech_language_unavailable`.

The backend calls `GET /entries/{dialect}/{word}?fields=pronunciations` with
`app_id` and `app_key` headers, then retrieves the MP3 from the fixed Oxford
HTTPS audio host **without credentials**. Only the official Sandbox and
production API roots are accepted; redirects are rejected for both requests.
Responses retain the existing tenant authorization, rate limits, cancellation,
15-second deadline and 2-MiB audio bound. Dictionary JSON is limited to 1 MiB.
Oxford JSON and audio bypass the service cache entirely; no disk or database
cache is used. Temporary bytes exist only during request/playback processing.
The settings response exposes only the source and publisher, never credentials.

Sandbox supports only A-initial headwords. Other targets return
`speech_sandbox_limited` (422); missing clips return `speech_not_found` (422),
and distinct homograph readings return `speech_pronunciation_ambiguous` (422).
There is no synthesized fallback. These errors have localized UI messages.
The default voice is an installation setting, not a saved learner preference.

Local credentials are in the ignored, owner-readable server file
`backend-node/.env.oxford-sandbox.local`. Do not add it to a frontend env file,
source control or Docker image. Run the isolated live check from the repository
root (requires network and loopback access):

```sh
node --env-file=backend-node/.env.oxford-sandbox.local backend-node/scripts/check-oxford-speech.js
```

This checks the actual authenticated REST path with ephemeral in-memory fixtures
and live British/American recordings. It does not write learner records, audio
files or keys. To start the real backend locally, load its normal database/Auth0
configuration first and add this env file:

```sh
cd backend-node
node --env-file=.env.oxford-sandbox.local src/main.js
```

For hosting, supply the same variables through the **backend** service secret
settings and deploy the reviewed source. The local file does not configure an
already running hosted service. Production uses
`https://od-api.oxforddictionaries.com/api/v2` and requires the corresponding
Oxford plan and authorization. Do not enable persistent caching without the
required license. See [Oxford FAQ](https://developer.oxforddictionaries.com/faq)
and [authentication](https://developer.oxforddictionaries.com/documentation/making-requests-to-the-api).

## DeepSeek

The current official [TTS guide](https://api-docs.deepseek.com/guides/tts/) and
[API reference](https://api-docs.deepseek.com/api/tts/) document a separate speech
endpoint using the same DeepSeek API key:

```sh
SAYROVE_SPEECH_PROVIDER=deepseek
SAYROVE_SPEECH_VOICE=stella
DEEPSEEK_API_KEY=your-existing-server-side-secret
```

`stella` and `tide` are the available voices. The provider sends `text`,
`voice_id`, `format=wav` and `filter_markdown=true` to
`https://api.deepseek.com/v1/tools/tts`; it does not send a model or language
parameter. Supported language families are Chinese, Cantonese, English,
Japanese, Korean, Malay, Arabic, Indonesian, Thai and Vietnamese. Unsupported
languages receive `speech_language_unavailable` rather than an OS-voice fallback.

Speech is disabled by default, even when an enrichment key exists. The setting
must be explicitly enabled. Missing credentials leave audio unavailable and
advertise `_capabilities.cloud_speech=false`; no fabricated audio is returned.
No additional database migration is required.

## Other speech providers

An explicit `/audio/speech`-compatible adapter preserves provider/model expansion:

```sh
SAYROVE_SPEECH_PROVIDER=openai-compatible
SAYROVE_SPEECH_API_KEY=your-speech-provider-secret
SAYROVE_SPEECH_MODEL=your-supported-speech-model
SAYROVE_SPEECH_VOICE=your-supported-voice
SAYROVE_SPEECH_BASE_URL=https://your-speech-provider.example/v1
```

This sends `model`, `input`, `voice`, and `response_format=mp3`. No automatic
cross-vendor credential or model fallback is performed. Roots require HTTPS and
cannot contain credentials, a query or fragment; redirects are rejected.

## Bounds and caching

For AI providers, the per-process cache is bounded to 64 entries / 16 MiB with a 24-hour TTL.
Keys include the verified tenant, provider, model, voice, API root, Azure region, record
language and current title. Every request still reauthorizes and rereads the
record, so another tenant or a deleted record cannot obtain a cached result.
Editing a title selects a new cache key. Identical simultaneous requests share
one synthesis, but canceling one listener does not cancel other listeners.

Defaults are two global synthesis jobs, one job per tenant, and 30 new synthesis
requests per minute per tenant. Cached playback does not consume this budget.
Each synthesis has a 15-second deadline and a 2-MiB decoded-audio limit. Known
WAV/content-length truncation, bad MIME types, redirects and provider failures
are rejected and never cached. Recognized streaming RIFF/data length sentinels
are finalized using the validated PCM16 payload size; finite-size corruption is
never repaired. Disconnecting the final listener cancels provider
work; shutdown also aborts active jobs.

Errors remain JSON: `speech_unavailable` (503), `speech_busy` (429),
`speech_text_unavailable` or `speech_language_unavailable` (422), and ordinary
authenticated `not_found` (404). Provider bodies, API keys and raw titles are
never copied to error messages or logs.

Tests use fake audio and isolated signed JWT / HTTP fixtures. They do not
contact a paid speech endpoint or create production learning records.


## Client language availability

`GET /v1/settings` and MCP `get_settings` advertise `_capabilities.speech_languages`
from the configured speech service: an array of supported language families,
`[]` when disabled, or explicit `null` for a provider without a language restriction.
Missing metadata is not an unrestricted grant. The current Azure and Oxford adapters
advertise `["en"]`; Azure's wider voice catalog does not imply that this adapter has
configured voices for those languages. Cards and Quiz playback hide and disable
unsupported controls, including regional codes such as `ko-KR`, and recheck the
saved record's language before requesting audio. Audio questions carry their saved
source language so existing rounds honor current provider capabilities too.
