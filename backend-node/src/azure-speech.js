import { SpeechError } from './speech.js';

export const AZURE_DEFAULT_VOICE = 'en-US-JennyNeural';
const VOICES = Object.freeze({ 'en-US-JennyNeural': 'en-US', 'en-GB-SoniaNeural': 'en-GB' });
const REGIONAL_VOICES = Object.freeze({ 'en-us': 'en-US-JennyNeural', 'en-gb': 'en-GB-SoniaNeural' });

/** Azure public-cloud regional hosts are fixed; operators supply a region, never an endpoint. */
export function validateAzure({ apiKey, region, voice = AZURE_DEFAULT_VOICE, baseUrl, maxBytes = 2 * 1024 * 1024 }) {
  if ((apiKey != null && (typeof apiKey !== 'string' || apiKey.length > 1024 || /[\x00-\x20\x7f-\uffff]/.test(apiKey)))
      || (region != null && (typeof region !== 'string' || !/^[a-z][a-z0-9]{1,49}$/.test(region)))
      || (apiKey && !region) || !Object.hasOwn(VOICES, voice) || baseUrl != null
      || !Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new Error('invalid_azure_speech_configuration');
}

function escapedText(text) {
  if (typeof text !== 'string' || !text.trim() || [...text.trim()].length > 500)
    throw new SpeechError('speech_text_unavailable', 422);
  for (const point of text) {
    const code = point.codePointAt(0);
    if ((code < 32 && ![9, 10, 13].includes(code)) || (code >= 0xd800 && code <= 0xdfff) || code === 0xfffe || code === 0xffff)
      throw new SpeechError('speech_text_unavailable', 422);
  }
  return text.trim().replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[char]));
}

export function createAzureProvider({ apiKey, region, voice = AZURE_DEFAULT_VOICE, baseUrl,
  fetchImpl = fetch, maxBytes = 2 * 1024 * 1024 }) {
  validateAzure({ apiKey, region, voice, baseUrl, maxBytes });
  if (!apiKey) return null;
  const url = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
  return async ({ text, language, signal }) => {
    if (typeof language !== 'string' || language.toLowerCase().split('-')[0] !== 'en')
      throw new SpeechError('speech_language_unavailable', 422);
    const selectedVoice = REGIONAL_VOICES[language.toLowerCase()] ?? voice;
    const locale = VOICES[selectedVoice];
    const body = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}"><voice name="${selectedVoice}">${escapedText(text)}</voice></speak>`;
    let response;
    try {
      response = await fetchImpl(url, { method: 'POST', redirect: 'error', signal,
        headers: { 'Ocp-Apim-Subscription-Key': apiKey, 'Content-Type': 'application/ssml+xml; charset=utf-8',
          'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'Sayrove',
          Accept: 'audio/mpeg', 'Accept-Encoding': 'identity' }, body });
      const type = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
      if (!response.ok || response.redirected || !['audio/mpeg', 'audio/mp3'].includes(type)) throw new SpeechError();
      const declared = response.headers.get('content-length');
      if (declared != null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw new SpeechError();
      if (!response.body) throw new SpeechError();
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body) {
        signal?.throwIfAborted();
        length += chunk.byteLength;
        if (length > maxBytes) throw new SpeechError();
        chunks.push(Buffer.from(chunk));
      }
      signal?.throwIfAborted();
      if (!length || (declared != null && Number(declared) !== length)) throw new SpeechError();
      const bytes = Buffer.concat(chunks);
      if (!(bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)))
        throw new SpeechError();
      return { bytes, mimeType: 'audio/mpeg' };
    } catch {
      // Upstream bodies and network exceptions can contain credentials. Never propagate them.
      throw new SpeechError();
    } finally { try { await response?.body?.cancel(); } catch { /* Already consumed or closed. */ } }
  };
}
