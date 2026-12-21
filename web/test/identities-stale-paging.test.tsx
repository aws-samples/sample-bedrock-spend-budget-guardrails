/**
 * Identities page — abandoned loads stop paging. When the lookback window
 * changes or the page unmounts, the load for the old window is cancelled:
 * listIdentities must not request any further `/admin/identities?...&cursor=`
 * page for it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { Identities } from '../src/pages/Identities';
import type { BbgConfig } from '../src/config';

vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn(async () => ({ tokens: undefined })),
  signOut: vi.fn(async () => undefined),
}));

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

interface Pending {
  url: string;
  resolve: (body: unknown) => void;
}

let pending: Pending[] = [];
let requested: string[] = [];

const okResponse = (body: unknown): Response =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as unknown as Response;

beforeEach(() => {
  pending = [];
  requested = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) => {
      const url = String(input);
      requested.push(url);
      return new Promise<Response>((resolve) => {
        pending.push({ url, resolve: (body) => resolve(okResponse(body)) });
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

const takePending = (match: (url: string) => boolean): Pending => {
  const i = pending.findIndex((p) => match(p.url));
  expect(i, `no pending request matching; pending: ${pending.map((p) => p.url).join(', ')}`).toBeGreaterThanOrEqual(0);
  return pending.splice(i, 1)[0];
};

const isOldWindow = (url: string) => url.includes('periodHours=1');

describe('Identities lookback loading', () => {
  it('stops paging the old window after the lookback changes', async () => {
    render(<MemoryRouter><Identities config={config} /></MemoryRouter>);
    await waitFor(() => expect(requested.some(isOldWindow)).toBe(true));

    // The admin picks "Last 6 hours" while the 1-hour first page is in flight.
    const select = createWrapper(document.body).findSelect();
    expect(select).toBeTruthy();
    select!.openDropdown();
    // The lookback Select renders its dropdown with expandToViewport.
    select!.selectOptionByValue('6', { expandToViewport: true });
    await waitFor(() => expect(requested.some((u) => u.includes('periodHours=6'))).toBe(true));
    const before = requested.length;

    // The stale 1-hour first page now arrives, with a cursor to a next page.
    takePending(isOldWindow).resolve({ items: [], periodHours: 1, cursor: 'page-2' });
    await flush();

    const staleFollowUps = requested.slice(before).filter(isOldWindow);
    expect(staleFollowUps).toEqual([]);
  });

  it('stops paging after the page unmounts', async () => {
    const { unmount } = render(<MemoryRouter><Identities config={config} /></MemoryRouter>);
    await waitFor(() => expect(requested.length).toBe(1));
    unmount();
    const before = requested.length;

    // Answer every request the old load still makes with one more cursor.
    // Bounded so the test always finishes.
    for (let n = 0; n < 30 && pending.length > 0; n++) {
      const p = pending.shift()!;
      p.resolve({ items: [{ principal: `p${n}` }], periodHours: 1, cursor: `page-${n + 2}` });
      await flush();
    }

    expect(requested.slice(before)).toEqual([]);
  });
});
