import { SpeechError } from './speech.js';

export const OXFORD_SANDBOX = 'https://od-api-sandbox.oxforddictionaries.com/api/v2';
export const OXFORD_PRODUCTION = 'https://od-api.oxforddictionaries.com/api/v2';
export function validateOxford({ baseUrl = OXFORD_SANDBOX, voice = 'en-gb', appId, apiKey }) {
  if (![OXFORD_SANDBOX, OXFORD_PRODUCTION].includes(baseUrl) || !['en-gb', 'en-us'].includes(voice)
      || [appId, apiKey].some(value => value != null && (typeof value !== 'string' || /[\r\n]/.test(value))))
    throw new Error('invalid_oxford_configuration');
}
const normalize = text => text.normalize('NFKC').replace(/[’‘]/g, "'").trim().toLowerCase();

async function readBounded(response, maxBytes, types, signal) {
  try {
    if (!response.ok || response.redirected || !types.includes((response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()))
      throw new SpeechError();
    const declared = response.headers.get('content-length');
    if (declared != null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw new SpeechError();
    if (!response.body) throw new SpeechError();
    let length = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      signal?.throwIfAborted(); length += chunk.byteLength;
      if (length > maxBytes) throw new SpeechError();
      chunks.push(Buffer.from(chunk));
    }
    signal?.throwIfAborted();
    if (!length || (declared != null && Number(declared) !== length)) throw new SpeechError();
    return Buffer.concat(chunks);
  } finally { try { await response.body?.cancel(); } catch { /* Already consumed. */ } }
}

export function oxfordPronunciation(data, text, voice) {
  if (!Array.isArray(data?.results)) throw new SpeechError();
  const candidates = [];
  const dialect = voice === 'en-us' ? 'American English' : 'British English';
  function collect(node) {
    for (const p of node.pronunciations ?? []) {
      if (p.dialects?.length && !p.dialects.includes(dialect)) continue;
      if (p.audioFile) candidates.push(p);
    }
  }
  for (const result of data.results) {
    if (typeof result.id !== 'string' || normalize(result.id) !== normalize(text)) continue;
    for (const lexical of result.lexicalEntries ?? []) {
      if (typeof lexical.text !== 'string' || normalize(lexical.text) !== normalize(text)) continue;
      collect(lexical);
      for (const entry of lexical.entries ?? []) collect(entry);
    }
  }
  if (!candidates.length) throw new SpeechError('speech_not_found', 422);
  // Without grammatical context, never choose an arbitrary homograph reading.
  if (new Set(candidates.map(p => p.phoneticSpelling || p.audioFile)).size > 1)
    throw new SpeechError('speech_pronunciation_ambiguous', 422);
  const raw = candidates[0].audioFile;
  let url;
  try { url = new URL(raw); } catch { throw new SpeechError(); }
  if (url.origin !== 'https://audio.oxforddictionaries.com' || url.username || url.password || url.search || url.hash
      || !/^\/en\/mp3\/[A-Za-z0-9_-]+\.mp3$/.test(url.pathname)) throw new SpeechError();
  return url.href;
}

export function createOxfordProvider({ appId, apiKey, voice = 'en-gb', baseUrl = OXFORD_SANDBOX,
  fetchImpl = fetch, maxBytes = 2 * 1024 * 1024 }) {
  validateOxford({ appId, apiKey, voice, baseUrl });
  if (!appId?.trim() || !apiKey?.trim()) return null;
  return async ({ text, language, signal }) => {
    const word = normalize(text);
    if (!/^[a-z][a-z '\-]*$/.test(word)) throw new SpeechError('speech_not_found', 422);
    if (baseUrl === OXFORD_SANDBOX && !word.startsWith('a')) throw new SpeechError('speech_sandbox_limited', 422);
    const region = language?.toLowerCase();
    const selectedVoice = ['en-gb', 'en-us'].includes(region) ? region : voice;
    try {
      const response = await fetchImpl(`${baseUrl}/entries/${selectedVoice}/${encodeURIComponent(word)}?fields=pronunciations`, {
        method: 'GET', redirect: 'error', signal,
        headers: { app_id: appId, app_key: apiKey, Accept: 'application/json', 'Accept-Encoding': 'identity' },
      });
      if (response.status === 404) {
        try { await response.body?.cancel(); } catch { /* Ignore. */ }
        throw new SpeechError('speech_not_found', 422);
      }
      const data = JSON.parse((await readBounded(response, 1024 * 1024, ['application/json'], signal)).toString('utf8'));
      const audioUrl = oxfordPronunciation(data, word, selectedVoice);
      // Credentials are sent only to the dictionary API, never to the media host.
      const audio = await fetchImpl(audioUrl, { method: 'GET', redirect: 'error', signal,
        headers: { Accept: 'audio/mpeg', 'Accept-Encoding': 'identity' } });
      const bytes = await readBounded(audio, maxBytes, ['audio/mpeg', 'audio/mp3'], signal);
      if (!(bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) throw new SpeechError();
      return { bytes, mimeType: 'audio/mpeg' };
    } catch (error) {
      if (error instanceof SpeechError) throw error;
      throw new SpeechError();
    }
  };
}
