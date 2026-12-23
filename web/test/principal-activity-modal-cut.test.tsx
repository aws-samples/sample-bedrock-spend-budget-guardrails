/**
 * PrincipalActivityModal follows the cursor for at most 20 pages (C2 scan 5b
 * F-03). A timeline longer than that says the oldest events are not loaded;
 * one that ends inside the budget says nothing.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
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

/** One event per page; a cursor while the page number is below `pages`. */
const stubPages = (pages: number) =>
  vi.mocked(api.listPrincipalActivity).mockImplementation(async (_c, _p, _l, cursor) => {
    const n = cursor ? Number(cursor.replace('page-', '')) : 1;
    return n < pages ? { items: [event(n)], cursor: `page-${n + 1}` } : { items: [event(n)] };
  });

it('says older events are not loaded when the timeline outruns 20 pages', async () => {
  stubPages(1000);
  render(<PrincipalActivityModal config={config} principal={principal} onDismiss={() => {}} />);
  expect(await screen.findByText('Showing the newest 20 events; older events are not loaded.')).toBeTruthy();
  expect(api.listPrincipalActivity).toHaveBeenCalledTimes(20);
  expect(screen.getByText('Warning event 20')).toBeTruthy();
  expect(screen.queryByText('Warning event 21')).toBeNull();
});

it('shows no such note when the timeline ends inside the budget', async () => {
  stubPages(3);
  render(<PrincipalActivityModal config={config} principal={principal} onDismiss={() => {}} />);
  await screen.findByText('Warning event 3');
  expect(api.listPrincipalActivity).toHaveBeenCalledTimes(3);
  expect(screen.queryByText(/older events are not loaded/)).toBeNull();
});
