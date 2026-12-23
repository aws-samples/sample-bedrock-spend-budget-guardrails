import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { Identities } from '../src/pages/Identities';
import type { BbgConfig } from '../src/config';

// C2 scan 5b F-28, on the page: when listIdentities stops at its page budget
// with rows left, the Identities page says the list is incomplete ("(N+)" and
// a warning) instead of showing a short list that looks complete.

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

const WARNING = 'Not every identity in this window was loaded. Pick a shorter window to see them all.';

/** GET /admin/identities: one new principal per page; a cursor on every page up to `pages`. */
const stubPages = (pages: number) => {
  let n = 0;
  const fetchMock = vi.fn(async () => {
    n += 1;
    const page = {
      items: [{ principal: `principal#sourceIdentity#user${n}`, lastSeen: '2026-07-30T00:00:00.000Z' }],
      periodHours: 1,
      ...(n < pages ? { cursor: `page-${n + 1}` } : {}),
    };
    return new Response(JSON.stringify(page), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

const counter = () => screen.getByRole('heading', { name: /Identities/ }).textContent;

it('marks a list cut off at the page budget with "(N+)" and a warning', async () => {
  const fetchMock = stubPages(1000);
  render(<MemoryRouter><Identities config={config} /></MemoryRouter>);
  await screen.findByText(WARNING);
  expect(fetchMock).toHaveBeenCalledTimes(21);
  expect(counter()).toBe('Identities (21+)');
});

it('shows a complete list with a plain count and no warning', async () => {
  stubPages(3);
  render(<MemoryRouter><Identities config={config} /></MemoryRouter>);
  await screen.findAllByText('user3');
  expect(counter()).toBe('Identities (3)');
  expect(screen.queryByText(WARNING)).toBeNull();
});
