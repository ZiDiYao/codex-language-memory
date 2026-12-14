import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool, checkSchema } from "./database.js";
import { startEnrichmentWorker } from "./enrichment.js";
import { createEnricher } from "./providers/index.js";
import { Repository } from "./repository.js";
import { createSpeechService } from "./speech.js";
import { startQuizWorker } from "./quiz.js";
import { createWordImageClassifier, createWordImageCandidateVerifier, createWordImageService } from './word-images.js';
import { createPersistentWordImageService, checkWordImageSchema } from './word-image-jobs.js';
import { createEmailAuthService } from './email-auth.js';
import { createTokenVerifier } from './auth.js';

export async function start(environment = process.env) {
  const config = loadConfig(environment);
  const provider = createEnricher({ provider: config.enrichmentProvider, apiKey: config.enrichmentApiKey,
    model: config.enrichmentModel, baseUrl: config.enrichmentBaseUrl ?? undefined });
  const pool = createPool(config.database);
  let wordImages;
  if (config.wordImagesEnabled) {
    const imageProvider = { provider: config.enrichmentProvider, apiKey: config.enrichmentApiKey,
      model: config.enrichmentModel, baseUrl: config.enrichmentBaseUrl ?? undefined };
    wordImages = createPersistentWordImageService({ pool, service: createWordImageService({
      classifier: createWordImageClassifier(imageProvider), candidateVerifier: createWordImageCandidateVerifier(imageProvider) }) });
  }
  const speech = createSpeechService({ provider: config.speechProvider, apiKey: config.speechApiKey, appId: config.speechAppId,
    model: config.speechModel, voice: config.speechVoice, region: config.speechRegion, baseUrl: config.speechBaseUrl ?? undefined });
  const readiness = async () => await checkSchema(pool) && (!wordImages || await checkWordImageSchema(pool));
  try { if (!await readiness()) throw new Error('schema_required'); }
  catch { speech.close(); await wordImages?.close(); await pool.end(); throw new Error('Application schema startup unavailable'); }
  const emailAuth = config.emailAuth.enabled
    ? createEmailAuthService({ config: config.emailAuth, verifyToken: createTokenVerifier(config) }) : undefined;
  const handler = createApp({ config, repositoryFactory: (principal) => new Repository(pool, principal), readiness, speech, wordImages, emailAuth });
  const server = createServer(handler);
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.on("clientError", (_error, socket) => { socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); });
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(config.port, config.host, resolve); });
  } catch {
    emailAuth?.close();
    speech.close();
    await wordImages?.close();
    await pool.end();
    throw new Error("Cloud service startup failed");
  }
  const worker = startEnrichmentWorker({ pool, provider });
  const quizWorker = startQuizWorker({ pool });
  if (wordImages) { wordImages.start(); console.info('word_image_retry_started'); }
  else console.info('word_images_paused');
  let closing;
  function close() {
    closing ??= (async () => {
      // An open MCP SSE response must not prevent a deployment from stopping.
      const forceClose = setTimeout(() => server.closeAllConnections(), 5000);
      forceClose.unref();
      try { await new Promise((resolve) => server.close(resolve)); }
      finally { clearTimeout(forceClose); emailAuth?.close(); speech.close(); await wordImages?.close(); await worker.close(); await quizWorker.close(); await pool.end(); }
    })();
    return closing;
  }
  return { server, pool, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const service = await start();
    let closing = false;
    for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, async () => {
      if (closing) return;
      closing = true;
      try { await service.close(); }
      catch { console.error("cloud_shutdown_failed"); process.exitCode = 1; }
    });
  } catch {
    // Configuration/database exceptions may contain credentials. Emit only a fixed code.
    console.error("cloud_startup_failed");
    process.exitCode = 1;
  }
}
