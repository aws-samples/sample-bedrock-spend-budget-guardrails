import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { AuditLog } from '../src/pages/AuditLog';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// main.tsx mounts the app inside React.StrictMode, so the audit log's mount
// effect runs twice and starts two queries for the same window. Only the
// latest query may update the page: when the earlier one settles first, the
// table, the error alert and the Refresh loading state must stay as they are
// until the latest query settles.

vi.mock('../src/api/client', () => ({
  api: { queryAuditLog: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

type AuditResponse = Awaited<ReturnType<typeof api.queryAuditLog>>;

interface Pending {
  hours: number;
  resolve: (r: AuditResponse) => void;
  reject: (e: Error) => void;
}

const holdRequests = (): Pending[] => {
  const pending: Pending[] = [];
  vi.mocked(api.queryAuditLog).mockImplementation(
    (_config, hours) =>
      new Promise<AuditResponse>((resolve, reject) => {
        pending.push({ hours, resolve, reject });
      }),
  );
  return pending;
};

const refreshButton = () => {
  const button = createWrapper(document.body).findHeader()?.findActions()?.findButton();
  expect(button).toBeTruthy();
  return button!;
};

const isLoading = () => refreshButton().findLoadingIndicator() !== null;

// Lets a settled request's state updates reach the DOM.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const mountInStrictMode = (): Pending[] => {
  const pending = holdRequests();
  render(<StrictMode><AuditLog config={config} /></StrictMode>);
  expect(pending.map((p) => p.hours)).toEqual([24, 24]);
  expect(isLoading()).toBe(true);
  return pending;
};

describe('AuditLog: the earlier of the two mount queries settles first', () => {
  it('does not show its error or leave the loading state', async () => {
    const pending = mountInStrictMode();

    await act(async () => { pending[0].reject(new Error('earlier mount query failed')); });
    await settle();

    expect(screen.queryByText('earlier mount query failed'), 'error of the earlier mount query is shown').toBeNull();
    expect(isLoading(), 'Refresh left its loading state while the latest query is still running').toBe(true);
  });

  it('does not show its rows or leave the loading state', async () => {
    const pending = mountInStrictMode();

    await act(async () => {
      pending[0].resolve({
        items: [{ '@timestamp': '2026-07-30T00:00:00.000Z', action: 'earlier-mount-row' }],
        hours: 24,
        logGroups: [],
      });
    });
    await settle();

    expect(screen.queryByText('earlier-mount-row'), 'rows of the earlier mount query are shown').toBeNull();
    expect(isLoading(), 'Refresh left its loading state while the latest query is still running').toBe(true);
  });
});
