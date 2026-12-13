# Vocabulary images

Word images are globally paused while backend review is being prepared.
`SAYROVE_WORD_IMAGES_ENABLED` defaults to `false` and accepts only the exact
strings `true` or `false`. Leave it false until review is available. The backend
does not construct the image classifiers, verifier or retrieval service, start
image retries, search, download, or return cached image bytes while paused. The
frontend shows its image placeholder. Existing image jobs, cached images and
individual learner settings remain intact.
The frontend has an independent release gate that defaults off; setting the
backend flag alone does not re-enable visible images.

An image endpoint still authenticates and authorizes its saved record or current
Quiz question, then returns `{status: 'ok', image: {status: 'disabled'}}` without
an image lookup, settings read or Quiz cue update. REST and MCP settings advertise
`word_images: false`. Startup checks only the ordinary application schema while
paused. The following retrieval details describe the retained implementation,
which runs only after explicit backend enablement.

`src/word-images.js` supplies one sense-specific picture to both Quiz and expanded vocabulary records. Pictures come from Wikimedia Commons; Sayrove does not generate image assets.

The selected enrichment text provider can classify the exact `kind`, `language`, `title`, `sense_key` and `meaning`. It decides whether a literal picture would clarify that use and, if so, supplies up to two short English search queries. Abstract concepts, discourse markers, grammar, figurative meanings and uncertain decisions do not request a picture. Notes, full explanations, examples, chat context and learner identity are excluded from the classifier input and from public searches. The classifier only creates search terms, never image URLs. Without configured text-model credentials, a small explicit set of ordinary concrete English subjects and everyday actions can still be searched; other unknown terms remain unavailable.

The Commons [search generator](https://www.mediawiki.org/wiki/API:Search) and [imageinfo module](https://www.mediawiki.org/wiki/API:Imageinfo) return at most five candidates per query, with thumbnail dimensions and attribution metadata. Two searches run concurrently, and duplicate source pages are removed. Only attributed CC BY, CC BY-SA, CC0 and public-domain pictures with a Creative Commons license link are accepted. Metadata that identifies an AI-generated asset is rejected.

One additional call to the configured text provider verifies the remaining candidates against the exact meaning. It receives at most ten generated candidate IDs and bounded plain-text titles, descriptions and categories; it receives no media URLs, notes, examples, full explanations or chat context. The metadata is treated as untrusted data. It must establish the intended meaning as the principal depicted subject: a pub named The Bunch of Grapes cannot illustrate the fruit, an Apple logo cannot illustrate an apple, and a financial bank cannot illustrate a river bank. Title or category word matches alone are insufficient. The verifier ranks at most three supplied IDs; unknown or duplicate IDs, malformed output, refusal, uncertainty and timeout fail closed. Only approved candidates may be downloaded. This is metadata verification, not pixel inspection, so mislabeled metadata can still mislead it. Missing a picture is preferable to showing an unsupported subject.

Before semantic verification, conservative guards also reject incidental venues, logos and portraits when they do not match the intended subject. Without a configured verifier, only the explicit concrete English fallback vocabulary is eligible, all descriptive query tokens must appear in the title or description, and category membership cannot establish relevance. A ready result carries `verification_policy: 'word-image-subject.v2'` only after these subject checks; the durable cache rejects old ready results without this policy tag.

Only HTTPS thumbnails on `upload.wikimedia.org/wikipedia/commons/` or `thumb.wikimedia.org/wikipedia/commons/` are downloaded. The latter is now returned by the Commons API; its known `utm_source`, `utm_campaign` and `utm_content` parameters are stripped. Other query parameters are rejected. Redirects, SVG, unsupported MIME types, invalid raster signatures and files exceeding 1 MiB are rejected. JSON metadata is limited to 512 KiB. The returned `data_url` embeds the downloaded JPEG, PNG or WebP, so the existing Web and MCP image CSPs need no remote image exception. The image result also includes the original URL, Commons source page, plain-text author, license and license link. Credit should remain visible next to the picture. `alt` is the generic `Visual clue`; it does not put the target spelling into the Quiz accessibility text.

Classification, concurrent searches, one semantic verification and thumbnail download share one twelve-second deadline. Failure or timeout returns `{status: 'unavailable'}`; an intentional nonvisual decision returns `{status: 'not_needed'}`. Clients should omit the picture area for either result and retain the ordinary sentence/meaning cue. These outcomes do not create learning encounters or assessments.

The in-process cache keys the exact word and meaning, shares pending requests, and keeps up to 64 results within a 20 MiB data budget. Ready and intentional nonvisual results expire after one day; unavailable results expire after 30 seconds to permit recovery. Editing the title or meaning changes the key. Restarting the service clears the cache. Caller cancellation leaves a shared request alive for another consumer. The service performs no database writes.

```js
const textOptions = {
  provider: config.enrichmentProvider,
  apiKey: config.enrichmentApiKey,
  model: config.enrichmentModel,
  baseUrl: config.enrichmentBaseUrl ?? undefined,
};
const classifier = createWordImageClassifier(textOptions);
const candidateVerifier = createWordImageCandidateVerifier(textOptions);
const images = createWordImageService({ classifier, candidateVerifier });
const result = await images.lookup(point);
```

Inject `fetchImpl`, `classifier`, `candidateVerifier`, `now`, deadline and cache limits in isolated tests. `node --test test/word-images.test.js` verifies semantic skipping, main-subject matching, fruit versus venue/logo and river versus financial bank regressions, deduplicated single-call verification, uncertain result rejection, attribution, source and byte validation, cache invalidation, coalescing, cancellation, provider contracts and timeouts without contacting any provider or writing learner data.

## Application integration

`GET /v1/points/{record_id}/image` authorizes the saved record and looks up its exact sense. `GET /v1/quiz/sessions/{session_id}/questions/{question_id}/image` authorizes the current, unanswered image question. Both return `{status: 'ok', image: result}` and recheck the record/question and current preference after retrieval. Missing or foreign records return 404; edited or advanced questions return 409. Requests accept identifiers only, never client-supplied search terms or image URLs. Network work runs outside database transactions.

`word_images_enabled` defaults to `true` in existing accounts and persists with the other learner settings. It is subordinate to the global backend flag; no account can override the pause. When the backend is enabled, `/v1/settings` advertises `word_images` support. Turning the learner setting off suppresses lookups and hides pictures in both Quiz and expanded records. It does not disable recording or remove vocabulary. Desktop/MCP and Web use the same authenticated backend; unsupported older servers hide this setting.

The UI fetches pictures asynchronously when a word is expanded or an image question appears. It keeps the sentence and meaning usable while loading and omits an empty frame on skipped or failed lookups. Ready images show source, author and license; Quiz uses generic accessibility text and source labels. Question, account, source and preference changes fence late responses. The Quiz stores only served cue availability in its existing prompt, never thumbnail bytes, and image retrieval does not submit an answer or create a learning encounter.

## Durable retry deployment

Production runs `node src/deploy-migrate.js` before startup. It applies the base migration and, only when the global image flag is true, installs the separate `word-images.v1` schema. Paused deployments leave the image schema and cache untouched. Experimental schemas are not installed. Enabled applications check both schemas before accepting traffic. See [Durable image retries](WORD_IMAGE_JOBS.md) for retained backoff, retention and worker behavior.
