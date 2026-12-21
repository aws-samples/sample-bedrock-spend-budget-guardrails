import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdminActivity } from '../src/pages/AdminActivity';
import { api, type ActivityItem } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// 'Load more' on the central activity feed appends the next server page to
// the rows already listed, and the header counter counts every row loaded.

vi.mock('../src/api/client', () => ({
  api: { listActivity: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const item = (summary: string, ts: string): ActivityItem => ({
  ts, type: 'threshold.warning', summary,
  principal: 'principal#sourceIdentity#person-a',
});

it('load more keeps the rows already shown and appends the next page', async () => {
  const page1 = [
    item('first page row A', '2024-05-03T00:00:00Z'),
    item('first page row B', '2024-05-02T00:00:00Z'),
  ];
  const page2 = [item('second page row C', '2024-05-01T00:00:00Z')];
  vi.mocked(api.listActivity).mockImplementation(async (_config, opts = {}) =>
    opts.cursor === 'page-2' ? { items: page2 } : { items: page1, cursor: 'page-2' });

  render(<AdminActivity config={config} />);
  await screen.findByText('first page row A');
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));

  // The next page is requested with the cursor from the first response.
  await waitFor(() =>
    expect(api.listActivity).toHaveBeenCalledWith(config, { days: 7, cursor: 'page-2' }));
  await screen.findByText('second page row C');
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());

  // Rows from the first page are still listed after loading more, and the
  // header counter reflects every row loaded so far.
  const shownRows = screen.queryAllByText(/page row/).map(el => el.textContent);
  expect({ shownRows, counter: screen.queryByText(/^\(\d+\)$/)?.textContent?.trim() }).toEqual({
    shownRows: ['first page row A', 'first page row B', 'second page row C'],
    counter: '(3)',
  });
});

it('refresh after load more reloads the list from the first page without duplicating rows', async () => {
  const page1 = [
    item('first page row A', '2024-05-03T00:00:00Z'),
    item('first page row B', '2024-05-02T00:00:00Z'),
  ];
  const page2 = [item('second page row C', '2024-05-01T00:00:00Z')];
  vi.mocked(api.listActivity).mockImplementation(async (_config, opts = {}) =>
    opts.cursor === 'page-2' ? { items: page2 } : { items: page1, cursor: 'page-2' });

  const { container } = render(<AdminActivity config={config} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
  await screen.findByText('second page row C');

  const refresh = createWrapper(container).findHeader()!.findActions()!.findButton()!;
  fireEvent.click(refresh.getElement());

  // The first page is fetched again and replaces the accumulated rows.
  await waitFor(() => expect(api.listActivity).toHaveBeenCalledTimes(3));
  expect(vi.mocked(api.listActivity).mock.calls[2][1]).toEqual({ days: 7, cursor: undefined });
  await waitFor(() => expect(screen.queryByText('second page row C')).toBeNull());
  const shownRows = screen.queryAllByText(/page row/).map(el => el.textContent);
  expect({ shownRows, counter: screen.queryByText(/^\(\d+\)$/)?.textContent?.trim() }).toEqual({
    shownRows: ['first page row A', 'first page row B'],
    counter: '(2)',
  });
  expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy();
});
