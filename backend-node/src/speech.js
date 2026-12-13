import { createOxfordProvider } from './oxford-speech.js';
import { AZURE_DEFAULT_VOICE, createAzureProvider } from './azure-speech.js';
import { createHash } from 'node:crypto';

export class SpeechError extends Error {
  constructor(code = 'speech_unavailable', status = 503) { super(code); this.code = code; this.status = status; }
}

/** null means unrestricted; absent metadata never grants playback. */
export function speechLanguages(speech) {
  if (speech?.enabled !== true) return [];
  if (speech.supportedLanguages === null) return null;
  return Array.isArray(speech.supportedLanguages) ? [...speech.supportedLanguages] : [];
}

const MAX_TEXT = 500;
const AUDIO_TYPES = new Set(['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3']);
const DEEPSEEK_LANGUAGES = new Set(['zh', 'yue', 'en', 'ja', 'ko', 'ms', 'ar', 'id', 'th', 'vi']);
const WAV_STREAM_SIZES = new Set([0x7ffffffe, 0x7fffffff, 0xfffffffe, 0xffffffff]);

/** Finalize bounded PCM16 WAV streams without disguising finite-size corruption. */
export function normalizePcmWav(bytes, maxBytes = 2 * 1024 * 1024) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 44 || bytes.length > maxBytes
      || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE')
    throw new SpeechError();
  const riffSize = bytes.readUInt32LE(4);
  const streamingRiff = WAV_STREAM_SIZES.has(riffSize);
  if (!streamingRiff && riffSize + 8 !== bytes.length) throw new SpeechError();
  let offset = 12, format, data, streamingData = false;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) throw new SpeechError();
    const id = bytes.toString('ascii', offset, offset + 4);
    const declaredSize = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const unknownSize = id === 'data' && WAV_STREAM_SIZES.has(declaredSize);
    // A streaming data chunk runs to EOF. Other chunks must always declare a
    // finite, fully present payload, including their RIFF word-alignment pad.
    const size = unknownSize ? bytes.length - start : declaredSize;
    const end = start + size;
    const next = end + (size % 2);
    if (end > bytes.length || next > bytes.length) throw new SpeechError();
    if (id === 'fmt ') {
      if (format || data || (size !== 16 && size !== 18)) throw new SpeechError();
      const codec = bytes.readUInt16LE(start), channels = bytes.readUInt16LE(start + 2);
      const sampleRate = bytes.readUInt32LE(start + 4), byteRate = bytes.readUInt32LE(start + 8);
      const blockAlign = bytes.readUInt16LE(start + 12), bits = bytes.readUInt16LE(start + 14);
      if (codec !== 1 || ![1, 2].includes(channels) || bits !== 16
          || sampleRate < 8000 || sampleRate > 192000 || blockAlign !== channels * 2
          || byteRate !== sampleRate * blockAlign || (size === 18 && bytes.readUInt16LE(start + 16) !== 0))
        throw new SpeechError();
      format = { blockAlign };
    } else if (id === 'data') {
      if (!format || data || !size || size % format.blockAlign) throw new SpeechError();
      data = { sizeOffset: offset + 4, size };
      streamingData = unknownSize;
    }
    offset = next;
  }
  if (!format || !data) throw new SpeechError();
  if (!streamingRiff && !streamingData) return bytes;
  const normalized = Buffer.from(bytes);
  if (streamingRiff) normalized.writeUInt32LE(bytes.length - 8, 4);
  if (streamingData) normalized.writeUInt32LE(data.size, data.sizeOffset);
  return normalized;
}

function endpoint(baseUrl, path) {
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error('invalid_speech_configuration'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash)
    throw new Error('invalid_speech_configuration');
  return `${url.href.replace(/\/+$/, '')}/${path}`;
}

/** Providers receive only a bounded saved title, never arbitrary client text. */
export function createSpeechProvider({ provider, apiKey, appId, region, model, voice, baseUrl, fetchImpl = fetch, maxBytes = 2 * 1024 * 1024 }) {
  if (provider === 'oxford') return createOxfordProvider({ appId, apiKey, voice, baseUrl, fetchImpl, maxBytes });
  if (provider === 'azure') return createAzureProvider({ apiKey, region, voice, baseUrl, fetchImpl, maxBytes });
  if (provider === 'disabled' || !apiKey || (provider === 'openai-compatible' && !model)) return null;
  const deepseek = provider === 'deepseek';
  if (!deepseek && provider !== 'openai-compatible') throw new Error('invalid_speech_configuration');
  if (typeof apiKey !== 'string' || !apiKey.trim() || typeof voice !== 'string' || !voice.trim()
      || (!deepseek && (typeof model !== 'string' || !model.trim()))) throw new Error('invalid_speech_configuration');
  const url = endpoint(baseUrl ?? (deepseek ? 'https://api.deepseek.com' : ''), deepseek ? 'v1/tools/tts' : 'audio/speech');
  return async function synthesize({ text, signal }) {
    const body = deepseek ? { text, voice_id: voice, format: 'wav', filter_markdown: true }
      : { model, input: text, voice, response_format: 'mp3' };
    let response;
    try {
      response = await fetchImpl(url, { method: 'POST', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Accept-Encoding': 'identity' }, body: JSON.stringify(body) });
      if (!response.ok || response.redirected) throw new SpeechError();
      const type = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
      if (!AUDIO_TYPES.has(type) || (deepseek ? !['audio/wav', 'audio/x-wav'].includes(type) : !['audio/mpeg', 'audio/mp3'].includes(type)))
        throw new SpeechError();
      const declared = response.headers.get('content-length');
      if (declared != null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw new SpeechError();
      const chunks = [];
      let length = 0;
      if (!response.body) throw new SpeechError();
      for await (const chunk of response.body) {
        signal?.throwIfAborted();
        length += chunk.byteLength;
        if (length > maxBytes) throw new SpeechError();
        chunks.push(Buffer.from(chunk));
      }
      signal?.throwIfAborted();
      if (!length || (declared != null && Number(declared) !== length)) throw new SpeechError();
      let bytes = Buffer.concat(chunks);
      if (deepseek) {
        bytes = normalizePcmWav(bytes, maxBytes);
      } else if (!(bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) {
        throw new SpeechError();
      }
      return { bytes, mimeType: deepseek ? 'audio/wav' : 'audio/mpeg' };
    } catch {
      try { await response?.body?.cancel(); } catch { /* Reader may already be closed. */ }
      throw new SpeechError();
    }
  };
}

/** Bounded per-process cache and single-flight synthesis; callers still authorize each record. */
export function createSpeechService({ provider = 'disabled', apiKey = null, appId = null, region = null, model = null, voice, baseUrl,
  fetchImpl, maxBytes = 2 * 1024 * 1024, maxCacheBytes = 16 * 1024 * 1024, maxEntries = 64,
  timeoutMs = 15000, ttlMs = 24 * 60 * 60 * 1000, maxConcurrent = 2, requestsPerMinute = 30, clock = Date.now } = {}) {
  voice ??= provider === 'azure' ? AZURE_DEFAULT_VOICE : provider === 'oxford' ? 'en-gb' : 'stella';
  const dictionary = provider === 'oxford';
  const synthesize = createSpeechProvider({ provider, apiKey, appId, region, model, voice, baseUrl, fetchImpl, maxBytes });
  for (const number of [maxBytes, maxCacheBytes, maxEntries, timeoutMs, ttlMs, maxConcurrent, requestsPerMinute])
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('invalid_speech_configuration');
  const cache = new Map(), pending = new Map(), activeTenants = new Map(), limits = new Map();
  let cachedBytes = 0, active = 0;
  function evict(key) { const found = cache.get(key); if (found) { cachedBytes -= found.bytes.length; cache.delete(key); } }
  function cacheValue(key, value) {
    if (value.bytes.length > maxCacheBytes) return;
    while (cache.size >= maxEntries || cachedBytes + value.bytes.length > maxCacheBytes) evict(cache.keys().next().value);
    cache.set(key, { ...value, expires: clock() + ttlMs }); cachedBytes += value.bytes.length;
  }
  function wait(job, signal) {
    job.waiters++;
    return new Promise((resolve, reject) => {
      let finished = false;
      function settle(fn, value) {
        if (finished) return;
        finished = true; signal?.removeEventListener('abort', abort); job.waiters--;
        if (!job.waiters && !job.done) job.controller.abort();
        fn(value);
      }
      const abort = () => settle(reject, new SpeechError('speech_cancelled', 499));
      job.promise.then((value) => settle(resolve, value), (error) => settle(reject, error));
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
  return {
    enabled: synthesize !== null,
    source: !synthesize ? 'disabled' : dictionary ? 'dictionary' : 'ai',
    attribution: synthesize && dictionary ? 'oxford' : null,
    supportedLanguages: synthesize === null ? [] : dictionary || provider === 'azure' ? Object.freeze(['en']) : provider === 'deepseek' ? Object.freeze([...DEEPSEEK_LANGUAGES]) : null,
    async audio({ principal, record, signal }) {
      if (!synthesize) throw new SpeechError();
      if (signal?.aborted) throw new SpeechError('speech_cancelled', 499);
      if (provider === 'deepseek' && !DEEPSEEK_LANGUAGES.has(record.language?.toLowerCase().split('-')[0]))
        throw new SpeechError('speech_language_unavailable', 422);
      if ((dictionary || provider === 'azure') && record.language?.toLowerCase().split('-')[0] !== 'en')
        throw new SpeechError('speech_language_unavailable', 422);
      const title = dictionary ? record.title : typeof record.note_title === 'string' ? record.note_title : record.title;
      if (typeof title !== 'string' || !title.trim() || [...title.trim()].length > MAX_TEXT || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(title))
        throw new SpeechError('speech_text_unavailable', 422);
      const text = title.trim();
      const tenant = JSON.stringify([principal.issuer, principal.subject]);
      const key = createHash('sha256').update(JSON.stringify([tenant, record.id, provider, model, voice, baseUrl ?? null, region, record.language, text])).digest('hex');
      for (const [old, value] of cache) if (value.expires <= clock()) evict(old);
      const saved = cache.get(key);
      if (saved) { cache.delete(key); cache.set(key, saved); return { bytes: saved.bytes, mimeType: saved.mimeType }; }
      const existing = pending.get(key);
      if (existing && !existing.controller.signal.aborted) return wait(existing, signal);
      if (active >= maxConcurrent || activeTenants.has(tenant)) throw new SpeechError('speech_busy', 429);
      let limit = limits.get(tenant);
      if (!limit || limit.expires <= clock()) {
        if (limits.size >= 256) limits.delete(limits.keys().next().value);
        limit = { count: 0, expires: clock() + 60000 }; limits.set(tenant, limit);
      }
      if (limit.count >= requestsPerMinute) throw new SpeechError('speech_busy', 429);
      limit.count++;
      active++; activeTenants.set(tenant, true);
      const controller = new AbortController(), job = { controller, tenant, recordId: record.id, waiters: 0, done: false, promise: null };
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let abortJob;
      const expired = new Promise((_resolve, reject) => {
        abortJob = () => reject(new SpeechError());
        controller.signal.addEventListener('abort', abortJob, { once: true });
      });
      job.promise = Promise.race([Promise.resolve().then(() => synthesize({ text, language: record.language, signal: controller.signal })), expired]).then((value) => {
        controller.signal.throwIfAborted();
        if (!dictionary) cacheValue(key, { ...value, tenant, recordId: record.id });
        return value;
      }).catch((error) => { throw error instanceof SpeechError ? error : new SpeechError(); }).finally(() => {
        job.done = true; clearTimeout(timer); controller.signal.removeEventListener('abort', abortJob);
        pending.delete(key); active--; activeTenants.delete(tenant);
      });
      pending.set(key, job);
      return wait(job, signal);
    },
    forget({ principal, recordId }) {
      const tenant = JSON.stringify([principal.issuer, principal.subject]);
      for (const [key, value] of cache) if (value.tenant === tenant && value.recordId === recordId) evict(key);
      for (const job of pending.values()) if (job.tenant === tenant && job.recordId === recordId) job.controller.abort();
    },
    close() { for (const job of pending.values()) job.controller.abort(); cache.clear(); cachedBytes = 0; },
  };
}
