/**
 * PrincipalActivityModal — the per-principal timeline is the principal's full
 * history. /admin/principal-activity pages its results (default limit 50) and
 * returns a `cursor` while older events exist; the modal follows it so events
 * beyond the first page are shown too.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { PrincipalActivityModal } from '../src/components/PrincipalActivityModal';
import { api, type ActivityItem } from '../src/api/client';
import type { BbgConfig } from '../src/config';

vi.mock('../src/api/client', () => ({
  api: { listPrincipalActivity: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};
const principal = 'principal#arn:aws:iam::111122223333:role/Analyst';

const event = (n: number): ActivityItem => ({
  ts: new Date(Date.UTC(2026, 6, 30) - n * 60_000).toISOString(),
  type: 'threshold.warning',
  summary: `Warning event ${n}`,
});

it('shows every event of a principal whose timeline spans more than one page', async () => {
  // 60 events, newest first: the server returns 50 plus a cursor, then the last 10.
  const all = Array.from({ length: 60 }, (_, i) => event(i + 1));
  vi.mocked(api.listPrincipalActivity).mockImplementation(async (_config, _principal, limit = 50, cursor) => {
    const start = cursor === 'page-2' ? 50 : 0;
    const page = all.slice(start, start + limit);
    return start + limit < all.length ? { items: page, cursor: 'page-2' } : { items: page };
  });

  render(<PrincipalActivityModal config={config} principal={principal} onDismiss={() => {}} />);
  await screen.findByText('Warning event 1');
  await waitFor(
    () => expect(screen.queryByText('Warning event 60'), 'oldest event (second page) shown').not.toBeNull(),
    { timeout: 1000, onTimeout: (error) => error },
  );
  expect(screen.getByText('Warning event 50')).toBeTruthy();
  expect(vi.mocked(api.listPrincipalActivity).mock.calls.map(([, p, , cursor]) => [p, cursor]))
    .toEqual([[principal, undefined], [principal, 'page-2']]);
});
