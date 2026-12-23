import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { AuditLog } from '../src/pages/AuditLog';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

vi.mock('../src/api/client', () => ({
  api: { queryAuditLog: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

// The audit table lists the events of the window the selector names. When
// the query for a newly selected window fails, the page shows the error and
// must not keep listing (and counting) the previous window's events under
// the new window's label.

interface AuditResponse {
  items: Array<Record<string, string>>;
  hours: number;
  logGroups: string[];
}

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

// Lets a settled request's state updates reach the DOM.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

it('does not list the previous window\'s audit events after the query for a new window fails', async () => {
  const pending = holdRequests();
  render(<AuditLog config={config} />);
  await waitFor(() => expect(pending).toHaveLength(1));
  expect(pending[0].hours).toBe(24);

  pending[0].resolve({
    items: [{ action: 'budget.update', detail: 'event from the 24-hour window' }],
    hours: 24,
    logGroups: [],
  });
  await screen.findByText('event from the 24-hour window');

  const select = createWrapper(document.body).findSelect()!;
  select.openDropdown();
  select.selectOptionByValue('1');
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(pending[1].hours).toBe(1);

  pending[1].reject(new Error('Logs Insights query failed'));
  await screen.findByText('Logs Insights query failed');
  await settle();

  const wrapper = createWrapper(document.body);
  expect(wrapper.findSelect()!.findTrigger().getElement().textContent).toContain('Last 1 hour');
  expect(screen.queryByText('event from the 24-hour window')).toBeNull();
  expect(wrapper.findHeader()!.findCounter()?.getElement().textContent).not.toContain('(1)');
});
