import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { Reports } from '../src/pages/Reports';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// Picking another preset while an Athena query is still running abandons that
// query (the poll loop is cancelled and its result ignored). The Run query
// button must come back out of its loading state afterwards, so the admin can
// run the newly picked preset.

vi.mock('../src/api/client', () => ({
  api: { startReport: vi.fn(), pollReport: vi.fn() },
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

type PollResult = Awaited<ReturnType<typeof api.pollReport>>;

const runButton = () => {
  const button = createWrapper(document.body)
    .findAllButtons()
    .find((b) => b.getElement().textContent?.includes('Run query'));
  expect(button).toBeTruthy();
  return button!;
};

const presetSelect = () => {
  const select = createWrapper(document.body)
    .findAllSelects()
    .find((s) => s.findTrigger().getElement().textContent?.includes('Top spenders'));
  expect(select).toBeTruthy();
  return select!;
};

const isLoading = () => runButton().findLoadingIndicator() !== null;

describe('Reports: switching preset while a query is running', () => {
  it('re-enables Run query when the preset changes while a poll is in flight', async () => {
    vi.mocked(api.startReport).mockResolvedValue({ executionId: 'exec-1', sql: 'SELECT 1' });
    let resolvePoll: (r: PollResult) => void = () => undefined;
    vi.mocked(api.pollReport).mockImplementation(
      () => new Promise<PollResult>((resolve) => { resolvePoll = resolve; }),
    );

    render(<Reports config={config} />);
    runButton().click();
    await waitFor(() => expect(api.pollReport).toHaveBeenCalledWith(config, 'exec-1'));
    expect(isLoading()).toBe(true);

    // The admin picks another preset while the first query is still polling.
    presetSelect().openDropdown();
    presetSelect().selectOptionByValue('spendByModel');
    expect(screen.getByText(/Spend by model/)).toBeTruthy();

    // The abandoned poll then completes; its result is ignored.
    await act(async () => { resolvePoll({ state: 'SUCCEEDED', columns: [], rows: [] }); });

    expect(isLoading(), 'Run query button is still in its loading state').toBe(false);
    runButton().click();
    await waitFor(() => expect(api.startReport).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.startReport).mock.calls[1][1]).toBe('spendByModel');
  });

  it('re-enables Run query when the preset changes while waiting to re-poll', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(api.startReport).mockResolvedValue({ executionId: 'exec-1', sql: 'SELECT 1' });
      vi.mocked(api.pollReport).mockResolvedValue({ state: 'RUNNING' });

      render(<Reports config={config} />);
      runButton().click();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(api.pollReport).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/Athena running/)).toBeTruthy();

      // The admin picks another preset during the 1.5 s wait before the next poll.
      presetSelect().openDropdown();
      presetSelect().selectOptionByValue('spendByModel');
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(api.pollReport).toHaveBeenCalledTimes(1);

      expect(isLoading(), 'Run query button is still in its loading state').toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // Adapted from C2 scan 5b F-05's repro. C2's case kept Run query loading and
  // then polled the abandoned run, which would show the old preset's SQL and
  // rows under the new one (C2 F-29, F-30). A preset change abandons the run
  // whether it is starting or polling, so the late start is dropped.
  it('releases Run query when the preset changes while a re-run is starting, and drops the late start', async () => {
    vi.mocked(api.startReport).mockResolvedValueOnce({ executionId: 'exec-1', sql: 'SELECT 1' });
    vi.mocked(api.pollReport).mockResolvedValue({ state: 'SUCCEEDED', columns: [], rows: [] });

    render(<Reports config={config} />);
    runButton().click();
    await waitFor(() => expect(isLoading()).toBe(false));

    let resolveStart: (r: { executionId: string; sql: string }) => void = () => undefined;
    vi.mocked(api.startReport).mockImplementationOnce(
      () => new Promise((resolve) => { resolveStart = resolve; }),
    );
    runButton().click();
    await waitFor(() => expect(api.startReport).toHaveBeenCalledTimes(2));

    // The second query has not started yet when the admin picks another preset.
    presetSelect().openDropdown();
    presetSelect().selectOptionByValue('spendByModel');
    expect(isLoading()).toBe(false);

    // The abandoned start returns late: it is not polled and the button stays free.
    await act(async () => { resolveStart({ executionId: 'exec-2', sql: 'SELECT 2' }); });
    await new Promise((r) => setTimeout(r, 50));
    expect(api.pollReport).not.toHaveBeenCalledWith(config, 'exec-2');
    expect(isLoading()).toBe(false);
    expect(screen.queryByText('SELECT 2')).toBeNull();
  });
});
