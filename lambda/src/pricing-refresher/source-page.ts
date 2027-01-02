/**
 * Fetches one official AWS pricing page (a Bedrock model card or the Bedrock
 * pricing page) for the daily re-check of reviewed prices. Kept in its own
 * module so tests replace it without touching the network.
 */
const ALLOWED = /^https:\/\/(?:docs\.aws\.amazon\.com\/bedrock\/|aws\.amazon\.com\/bedrock\/pricing\/)/;

const MAX_REDIRECTS = 3;
// The Bedrock pricing page is about 1 MB; anything far larger is not a pricing page.
const MAX_CHARS = 10_000_000;

export const fetchSourcePage = async (url: string): Promise<string> => {
  // The URLs come from the reviewed registry in code, never from input. Refuse
  // anything else anyway, and check every redirect hop before following it, so
  // a bad entry or redirect can never point the refresher elsewhere.
  let current = url;
  for (let hop = 0; ; hop++) {
    if (!ALLOWED.test(current)) throw new Error(`not an AWS Bedrock pricing page: ${current}`);
    const res = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (location) {
      await res.body?.cancel();
      if (hop >= MAX_REDIRECTS) throw new Error(`${url} redirected more than ${MAX_REDIRECTS} times`);
      current = new URL(location, current).href;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`${current} answered ${res.status}`);
    }
    return readCapped(res, current);
  }
};

/** The body as text, refused past MAX_CHARS bytes while it streams. */
const readCapped = async (res: Response, url: string): Promise<string> => {
  const tooLarge = () => new Error(`${url} is too large for a pricing page`);
  if (Number(res.headers.get('content-length') ?? 0) > MAX_CHARS) {
    await res.body?.cancel();
    throw tooLarge();
  }
  if (!res.body) return '';
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  // Leaving the loop by throwing cancels the stream.
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_CHARS) throw tooLarge();
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
};
