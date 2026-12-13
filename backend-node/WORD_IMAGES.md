# Vocabulary images

`src/word-images.js` supplies one sense-specific picture to both Quiz and expanded vocabulary records. Pictures come from Wikimedia Commons; Sayrove does not generate image assets.

The selected enrichment text provider can classify the exact `kind`, `language`, `title`, `sense_key` and `meaning`. It decides whether a literal picture would clarify that use and, if so, supplies up to two short English search queries. Abstract concepts, discourse markers, grammar, figurative meanings and uncertain decisions do not request a picture. Notes, full explanations, examples, chat context and learner identity are excluded from the classifier input and from public searches. The classifier only creates search terms, never image URLs. Without configured text-model credentials, a small explicit set of ordinary concrete English subjects and everyday actions can still be searched; other unknown terms remain unavailable.

The Commons [search generator](https://www.mediawiki.org/wiki/API:Search) and [imageinfo module](https://www.mediawiki.org/wiki/API:Imageinfo) return at most five candidates per query, with thumbnail dimensions and attribution metadata. Candidate descriptions must contain every descriptive query token. Only attributed CC BY, CC BY-SA, CC0 and public-domain pictures with a Creative Commons license link are accepted. Metadata that identifies an AI-generated asset is rejected. Metadata filtering is conservative and cannot guarantee semantic relevance or detect every mislabeled asset; no result is preferable to a known wrong sense.

Only HTTPS thumbnails on `upload.wikimedia.org/wikipedia/commons/` or `thumb.wikimedia.org/wikipedia/commons/` are downloaded. The latter is now returned by the Commons API; its known `utm_source`, `utm_campaign` and `utm_content` parameters are stripped. Other query parameters are rejected. Redirects, SVG, unsupported MIME types, invalid raster signatures and files exceeding 1 MiB are rejected. JSON metadata is limited to 512 KiB. The returned `data_url` embeds the downloaded JPEG, PNG or WebP, so the existing Web and MCP image CSPs need no remote image exception. The image result also includes the original URL, Commons source page, plain-text author, license and license link. Credit should remain visible next to the picture. `alt` is the generic `Visual clue`; it does not put the target spelling into the Quiz accessibility text.

Classification, search and thumbnail download share one eight-second deadline. Failure or timeout returns `{status: 'unavailable'}`; an intentional nonvisual decision returns `{status: 'not_needed'}`. Clients should omit the picture area for either result and retain the ordinary sentence/meaning cue. These outcomes do not create learning encounters or assessments.

The in-process cache keys the exact word and meaning, shares pending requests, and keeps up to 64 results within a 20 MiB data budget. Ready and intentional nonvisual results expire after one day; unavailable results expire after 30 seconds to permit recovery. Editing the title or meaning changes the key. Restarting the service clears the cache. Caller cancellation leaves a shared request alive for another consumer. The service performs no database writes.

```js
const classifier = createWordImageClassifier({
  provider: config.enrichmentProvider,
  apiKey: config.enrichmentApiKey,
  model: config.enrichmentModel,
  baseUrl: config.enrichmentBaseUrl ?? undefined,
});
const images = createWordImageService({ classifier });
const result = await images.lookup(point);
```

Inject `fetchImpl`, `classifier`, `now`, deadline and cache limits in isolated tests. `node --test test/word-images.test.js` verifies semantic skipping, sense matching, attribution, source and byte validation, cache invalidation, coalescing, cancellation, provider contracts and timeouts without contacting any provider or writing learner data.

## Application integration

`GET /v1/points/{record_id}/image` authorizes the saved record and looks up its exact sense. `GET /v1/quiz/sessions/{session_id}/questions/{question_id}/image` authorizes the current, unanswered image question. Both return `{status: 'ok', image: result}` and recheck the record/question and current preference after retrieval. Missing or foreign records return 404; edited or advanced questions return 409. Requests accept identifiers only, never client-supplied search terms or image URLs. Network work runs outside database transactions.

`word_images_enabled` defaults to `true` in existing accounts and persists with the other learner settings. `/v1/settings` advertises `word_images` support. Turning the setting off suppresses lookups and hides pictures in both Quiz and expanded records. It does not disable recording or remove vocabulary. Desktop/MCP and Web use the same authenticated backend; unsupported older servers hide this setting.

The UI fetches pictures asynchronously when a word is expanded or an image question appears. It keeps the sentence and meaning usable while loading and omits an empty frame on skipped or failed lookups. Ready images show source, author and license; Quiz uses generic accessibility text and source labels. Question, account, source and preference changes fence late responses. The Quiz stores only served cue availability in its existing prompt, never thumbnail bytes, and image retrieval does not submit an answer or create a learning encounter.

## Durable retry deployment

Production runs `node src/deploy-migrate.js` before startup. It applies the base migration and then installs the separate `word-images.v1` schema; experimental schemas are not installed. The application checks both schemas before accepting traffic. See [Durable image retries](WORD_IMAGE_JOBS.md) for backoff, retention and worker behavior.
