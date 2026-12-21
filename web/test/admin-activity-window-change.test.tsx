import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { AdminActivity } from '../src/pages/AdminActivity';
import { api, type ActivityResponse } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// Changing the lookback window while the previous window's page is still in
// flight must leave the feed showing the window the Select shows. A slower
// response for the old window arrives after the new one; it must not replace
// the rows, the "Load more" cursor, or the error of the selected window.

vi.mock('../src/api/client', () => ({
  api: { listActivity: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

interface Pending {
  days: number | undefined;
  cursor: string | undefined;
  resolve: (r: ActivityResponse) => void;
  reject: (e: Error) => void;
}

const holdRequests = (): Pending[] => {
  const pending: Pending[] = [];
  vi.mocked(api.listActivity).mockImplementation(
    (_config, opts = {}) =>
      new Promise<ActivityResponse>((resolve, reject) => {
        pending.push({ days: opts.days, cursor: opts.cursor, resolve, reject });
      }),
  );
  return pending;
};

const pageFor = (days: number): ActivityResponse => ({
  items: [{
    ts: '2026-07-30T00:00:00.000Z',
    type: 'threshold.warning',
    summary: `row from the ${days}-day window`,
    principal: 'principal#sourceIdentity#alice',
  }],
  cursor: `cursor-${days}`,
});

const selectWindow = (value: string) => {
  const select = createWrapper(document.body).findSelect();
  expect(select).toBeTruthy();
  select!.openDropdown();
  select!.selectOptionByValue(value);
};

// Lets a settled request's state updates reach the DOM.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const startSevenThenSwitchTo365 = async (pending: Pending[]) => {
  render(<AdminActivity config={config} />);
  await waitFor(() => expect(pending).toHaveLength(1));
  expect(pending[0].days).toBe(7);
  selectWindow('365');
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(pending[1].days).toBe(365);
  expect(createWrapper(document.body).findSelect()!.findTrigger().getElement().textContent)
    .toContain('Last 365 days');
};

describe('AdminActivity lookback window change while a page is loading', () => {
  it('keeps the selected window’s rows and cursor when the old window responds last', async () => {
    const pending = holdRequests();
    await startSevenThenSwitchTo365(pending);

    pending[1].resolve(pageFor(365));
    await screen.findByText('row from the 365-day window');

    // The 7-day request was issued first and answers last.
    pending[0].resolve(pageFor(7));
    await settle();

    expect(createWrapper(document.body).findSelect()!.findTrigger().getElement().textContent)
      .toContain('Last 365 days');
    expect(screen.queryByText('row from the 7-day window')).toBeNull();
    expect(screen.getByText('row from the 365-day window')).toBeTruthy();

    // "Load more" must continue the selected window, not the 7-day one.
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(pending).toHaveLength(3));
    expect({ days: pending[2].days, cursor: pending[2].cursor })
      .toEqual({ days: 365, cursor: 'cursor-365' });
  });

  it('keeps the selected window’s error when the old window responds last', async () => {
    const pending = holdRequests();
    await startSevenThenSwitchTo365(pending);

    pending[1].reject(new Error('365-day query failed'));
    await screen.findByText(/365-day query failed/);

    pending[0].resolve(pageFor(7));
    await settle();

    expect(screen.queryByText(/365-day query failed/)).not.toBeNull();
    expect(screen.queryByText('row from the 7-day window')).toBeNull();
  });
});
