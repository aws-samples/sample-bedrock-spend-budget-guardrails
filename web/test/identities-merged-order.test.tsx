import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { Identities } from '../src/pages/Identities';
import type { BbgConfig } from '../src/config';

// Since v2.4.0, GET /admin/identities sorts each page newest-first but not the
// whole walk: a later page can hold a newer row than the first page. The
// Identities page sorts the merged list itself, so the newest identity is on
// top whichever page it came from.

vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn(async () => ({})),
  signOut: vi.fn(async () => undefined),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const row = (name: string, lastSeen: string) => ({ principal: `principal#sourceIdentity#${name}`, lastSeen });

it('lists identities newest-first across pages, not in page order', async () => {
  const pageOne = { items: [row('bob', '2026-07-30T00:02:00.000Z'), row('alice', '2026-07-30T00:01:00.000Z')], periodHours: 1, cursor: 'page-2' };
  const pageTwo = { items: [row('carol', '2026-07-30T00:05:00.000Z'), row('dave', '2026-07-30T00:00:00.000Z')], periodHours: 1 };
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    new Response(JSON.stringify(url.includes('&cursor=') ? pageTwo : pageOne), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

  render(<MemoryRouter><Identities config={config} /></MemoryRouter>);
  await screen.findAllByText('carol');

  const order = createWrapper(document.body).findTable()!.findRows()
    .map((r) => ['alice', 'bob', 'carol', 'dave'].find((n) => r.getElement().textContent?.includes(n)));
  expect(order).toEqual(['carol', 'bob', 'alice', 'dave']);
});
