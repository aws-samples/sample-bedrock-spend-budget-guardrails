import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn(async () => ({ tokens: undefined })),
  signOut: vi.fn(async () => undefined),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

// The identities API stops each page before Lambda's response limit and hands
// back a cursor for the rest. An install with more pages than the client's
// page budget must still get every identity, or at least be told the list is
// incomplete; it must not get a short list that looks complete.
it('listIdentities returns every identity, or flags the list as incomplete, when the API has more pages than the page budget', async () => {
  const totalPages = 25;
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const cursor = url.searchParams.get('cursor');
    const page = cursor === null ? 0 : Number(cursor);
    const next = page + 1 < totalPages ? String(page + 1) : undefined;
    return new Response(
      JSON.stringify({
        items: [{ principal: `arn:aws:iam::111122223333:role/caller-${page}` }],
        periodHours: 1,
        ...(next !== undefined ? { cursor: next } : {}),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await api.listIdentities(config, 1);

  const returned = result.items.length;
  const flaggedIncomplete =
    (result as { truncated?: boolean }).truncated === true ||
    typeof (result as { cursor?: string }).cursor === 'string';
  expect(
    { returned, flaggedIncomplete, requests: fetchMock.mock.calls.length },
  ).toSatisfy(
    (r: { returned: number; flaggedIncomplete: boolean }) =>
      r.returned === totalPages || r.flaggedIncomplete,
  );
});
