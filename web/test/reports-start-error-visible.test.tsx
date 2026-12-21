import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Reports } from '../src/pages/Reports';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

vi.mock('../src/api/client', () => ({
  api: { startReport: vi.fn(), pollReport: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

// When the report API refuses to start a query (an expired session, a 4xx/5xx
// from the API), the Reports page stops the "Run query" spinner and shows the
// error message, so the user knows why no results appeared.
it('shows the error when starting a report query fails', async () => {
  let rejectStart: (err: Error) => void = () => {};
  vi.mocked(api.startReport).mockImplementation(
    () => new Promise((_resolve, reject) => { rejectStart = reject; }),
  );
  render(<Reports config={config} />);

  const runButton = screen.getByRole('button', { name: /Run query/ });
  fireEvent.click(runButton);

  // While the start request is in flight the button shows its loading state.
  await waitFor(() => expect(api.startReport).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(runButton.getAttribute('aria-disabled')).toBe('true'));

  await act(async () => { rejectStart(new Error('Session expired')); });

  // The button leaves its loading state once the start request has failed.
  // The error is set in the same render, so it must be on the page by now.
  await waitFor(() => expect(runButton.getAttribute('aria-disabled')).not.toBe('true'));
  expect(api.pollReport).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('Session expired');
});

// When the query starts but the first status check fails, the page stops the
// spinner and shows that error too.
it('shows the error when the first status check of a report query fails', async () => {
  vi.mocked(api.startReport).mockResolvedValue({ executionId: 'exec-1', sql: 'SELECT 1' });
  let rejectPoll: (err: Error) => void = () => {};
  vi.mocked(api.pollReport).mockImplementation(
    () => new Promise((_resolve, reject) => { rejectPoll = reject; }),
  );
  render(<Reports config={config} />);

  const runButton = screen.getByRole('button', { name: /Run query/ });
  fireEvent.click(runButton);

  await waitFor(() => expect(api.pollReport).toHaveBeenCalledTimes(1));
  expect(runButton.getAttribute('aria-disabled')).toBe('true');

  await act(async () => { rejectPoll(new Error('API 502: Bad Gateway')); });

  await waitFor(() => expect(runButton.getAttribute('aria-disabled')).not.toBe('true'));
  expect(api.pollReport).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain('API 502: Bad Gateway');
});
