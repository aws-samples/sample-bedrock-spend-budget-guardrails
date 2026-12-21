import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdminActivity } from '../src/pages/AdminActivity';
import { api, type ActivityItem, type ActivityResponse } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// A "Load more" cursor belongs to the lookback window that produced it: it
// resumes a newest-first byDay query after a given sort key, so it only
// makes sense with the same `days`. Switching windows starts the list over.

vi.mock('../src/api/client', () => ({
  api: { listActivity: vi.fn(), listPrincipalActivity: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-06-30T12:00:00Z');

// 3 events in the last 7 days, 57 older ones within the year: the 7-day
// window fits on one page, the 365-day window takes two.
const events: ActivityItem[] = Array.from({ length: 60 }, (_, i) => ({
  ts: new Date(NOW - (i < 3 ? (i + 1) * DAY : (10 + i) * DAY)).toISOString(),
  type: 'budget-warn',
  summary: `event ${i}`,
  principal: `arn:aws:iam::111122223333:role/r${i}`,
}));

// Newest-first paging over the stored events; the cursor carries only the
// sort key of the last row returned, like the byDay GSI's LastEvaluatedKey.
const page = (days: number, cursor?: string, limit = 50): ActivityResponse => {
  const from = NOW - days * DAY;
  const inWindow = events.filter((e) => Date.parse(e.ts) >= from);
  const rest = cursor ? inWindow.filter((e) => e.ts < cursor) : inWindow;
  const items = rest.slice(0, limit);
  return { items, cursor: rest.length > limit ? items[items.length - 1].ts : undefined };
};

const lookback = () => createWrapper(document.body).findSelect()!;
const pickDays = (value: string) => {
  lookback().openDropdown();
  lookback().selectOptionByValue(value);
};
const rowCount = () => createWrapper(document.body).findTable()!.findRows().length;

it('Load more never sends a 365-day cursor with days=7 after switching back to Last 7 days', async () => {
  let failNextSevenDay = false;
  vi.mocked(api.listActivity).mockImplementation(async (_cfg, opts = {}) => {
    const days = opts.days ?? 7;
    if (days === 7 && failNextSevenDay) {
      failNextSevenDay = false;
      throw new Error('Network error');
    }
    return page(days, opts.cursor);
  });

  render(<AdminActivity config={config} />);
  await waitFor(() => expect(rowCount()).toBe(3));

  // Last 365 days: first page of 50, with a cursor for page 2.
  pickDays('365');
  await waitFor(() => expect(rowCount()).toBe(50));
  expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy();

  // Back to Last 7 days; that request fails transiently.
  failNextSevenDay = true;
  pickDays('7');
  await screen.findByText(/Network error/);
  expect(lookback().findTrigger().getElement().textContent).toContain('Last 7 days');

  // Follow any "Load more" the page still offers.
  const loadMore = screen.queryByRole('button', { name: 'Load more' });
  if (loadMore) {
    fireEvent.click(loadMore);
    await waitFor(() => expect(vi.mocked(api.listActivity).mock.calls.length).toBe(4));
    await waitFor(() => expect(screen.queryByText(/Network error/)).toBeNull());
  }

  // No 7-day request resumes from a cursor, and the table never shows the
  // empty state while the 7-day window has events.
  const cursorsSentWithDays7 = vi.mocked(api.listActivity).mock.calls
    .filter(([, opts]) => opts?.days === 7 && opts.cursor !== undefined)
    .map(([, opts]) => opts?.cursor);
  expect({
    cursorFrom365Days: page(365).cursor,
    cursorsSentWithDays7,
    emptyStateShown: screen.queryByText('No activity in this window.') !== null,
    rowsShown: rowCount(),
  }).toEqual({
    cursorFrom365Days: page(365).cursor,
    cursorsSentWithDays7: [],
    emptyStateShown: false,
    rowsShown: expect.any(Number) as number,
  });
  // Adapted from C2's repro, which asked for rows here: the only rows left
  // would be the 365-day window's, listed under "Last 7 days" (C2 F-24/F-25
  // call that a bug on Identities). The failed window shows no rows and says
  // it could not be loaded, next to the error.
  expect(rowCount()).toBe(0);
  expect(screen.getByText('This window could not be loaded.')).toBeTruthy();
});

it('Load more never sends a 365-day cursor with days=7 when the 365-day page lands after switching back', async () => {
  let release365: () => void = () => {};
  const gate365 = new Promise<void>((resolve) => { release365 = resolve; });
  vi.mocked(api.listActivity).mockImplementation(async (_cfg, opts = {}) => {
    const days = opts.days ?? 7;
    if (days === 365 && opts.cursor === undefined) await gate365;
    return page(days, opts.cursor);
  });

  render(<AdminActivity config={config} />);
  await waitFor(() => expect(rowCount()).toBe(3));

  // Last 365 days is still loading when the admin goes back to Last 7 days.
  pickDays('365');
  pickDays('7');
  await waitFor(() => expect(vi.mocked(api.listActivity).mock.calls.length).toBe(3));
  release365();
  // Adapted from C2's repro, which waited for the late 365-day page to
  // replace the 7-day rows: a stale response must change nothing (C2 F-02).
  await new Promise((r) => setTimeout(r, 50));
  expect(rowCount()).toBe(3);
  expect(lookback().findTrigger().getElement().textContent).toContain('Last 7 days');

  // Follow any "Load more" the page still offers.
  const loadMore = screen.queryByRole('button', { name: 'Load more' });
  if (loadMore) {
    fireEvent.click(loadMore);
    await waitFor(() => expect(vi.mocked(api.listActivity).mock.calls.length).toBe(4));
    await waitFor(() => expect(rowCount()).not.toBe(50));
  }

  const cursorsSentWithDays7 = vi.mocked(api.listActivity).mock.calls
    .filter(([, opts]) => opts?.days === 7 && opts.cursor !== undefined)
    .map(([, opts]) => opts?.cursor);
  expect({
    cursorsSentWithDays7,
    emptyStateShown: screen.queryByText('No activity in this window.') !== null,
  }).toEqual({
    cursorsSentWithDays7: [],
    emptyStateShown: false,
  });
  expect(rowCount()).toBeGreaterThan(0);
});
