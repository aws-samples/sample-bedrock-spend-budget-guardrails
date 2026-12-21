import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { Identities } from '../src/pages/Identities';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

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

const alice = { principal: 'principal#sourceIdentity#alice', lastSeen: '2026-07-30T00:00:00.000Z' };
const bob = { principal: 'principal#sourceIdentity#bob', lastSeen: '2026-07-30T00:01:00.000Z' };
const bobSeenAgain = { ...bob, lastSeen: '2026-07-30T00:02:00.000Z' };

// GET /admin/identities: the first page carries a cursor, and the follow-up
// page repeats a principal from the first page (the identity was seen again
// between the two page reads).
const stubPagedIdentities = () => {
  const fetchMock = vi.fn(async (url: string) => {
    const page = url.includes('&cursor=')
      ? { items: [bobSeenAgain], periodHours: 1 }
      : { items: [alice, bob], periodHours: 1, cursor: 'page-2' };
    return new Response(JSON.stringify(page), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

it('listIdentities returns each principal once, with its latest row, when a later page repeats it', async () => {
  const fetchMock = stubPagedIdentities();
  const data = await api.listIdentities(config, 1);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(data.items).toEqual([alice, bobSeenAgain]);
});

it('Identities page counts and lists a principal repeated across pages once', async () => {
  stubPagedIdentities();
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  render(<MemoryRouter><Identities config={config} /></MemoryRouter>);
  await screen.findAllByText('alice');
  const duplicateKeyWarnings = consoleError.mock.calls.filter(args =>
    args.some(a => String(a).includes('same key')));
  expect({
    bobRows: screen.getAllByText('bob').length,
    counter: screen.getByRole('heading', { name: /Identities/ }).textContent,
    duplicateKeyWarnings: duplicateKeyWarnings.length,
  }).toEqual({ bobRows: 1, counter: 'Identities (2)', duplicateKeyWarnings: 0 });
});
