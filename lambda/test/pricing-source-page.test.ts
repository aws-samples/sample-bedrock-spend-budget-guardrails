import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchSourcePage } from '../src/pricing-refresher/source-page.js';

/**
 * The daily price re-check fetches only official AWS Bedrock pricing pages.
 * Every redirect hop is checked before it is followed, so a redirect can never
 * point the refresher at another host.
 */
const CARD = 'https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-2-astra.html';
const redirect = (location: string) => new Response(null, { status: 301, headers: { location } });

describe('fetchSourcePage', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('follows a redirect that stays on AWS Bedrock pages', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(redirect('/bedrock/latest/userguide/model-card-openai-gpt-6-2-astra-v2.html'))
      .mockResolvedValueOnce(new Response('<p>card</p>', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchSourcePage(CARD)).resolves.toBe('<p>card</p>');
    expect(fetchMock.mock.calls[1][0]).toBe('https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-2-astra-v2.html');
  });

  it('refuses a redirect that leaves AWS Bedrock pages, without fetching it', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(redirect('https://example.com/bedrock/pricing/'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchSourcePage(CARD)).rejects.toThrow(/not an AWS Bedrock pricing page/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a page larger than the cap', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('x'.repeat(10_000_001), { status: 200 })));
    await expect(fetchSourcePage(CARD)).rejects.toThrow(/too large/);
  });
});
