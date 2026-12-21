import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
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

const TOP_SPENDERS_SQL = 'SELECT principal, SUM(spend) AS spendusd FROM ledger GROUP BY principal';

// When the preset is switched while "Run query" is still waiting for Athena
// to accept the query, the page describes the new preset. The old preset's
// query that is accepted afterwards is not shown under it: neither its SQL
// nor its rows, and the Run query button stops loading.
it('drops the SQL and rows of a query whose preset was switched away from while it was starting', async () => {
  let resolveStart!: (v: { executionId: string; sql: string }) => void;
  vi.mocked(api.startReport).mockImplementation(
    () => new Promise((resolve) => { resolveStart = resolve; }),
  );
  vi.mocked(api.pollReport).mockResolvedValue({
    state: 'SUCCEEDED',
    columns: ['principal', 'spendusd'],
    rows: [{ principal: 'arn:aws:iam::123456789012:user/alice', spendusd: '1.5' }],
  });

  render(<Reports config={config} />);

  // Run the default preset (Top spenders); startReport stays in flight.
  fireEvent.click(screen.getByRole('button', { name: 'Run query' }));
  expect(api.startReport).toHaveBeenCalledWith(config, 'topSpenders', { timeframe: 'thisMonth' });

  // While it is in flight, pick "Spend by model" in the preset selector.
  const presetSelect = createWrapper(document.body)
    .findAllSelects()
    .find((s) => s.findTrigger().getElement().textContent?.includes('Top spenders'));
  expect(presetSelect).toBeTruthy();
  presetSelect!.openDropdown();
  presetSelect!.selectOptionByValue('spendByModel');
  expect(presetSelect!.findTrigger().getElement().textContent).toContain('Spend by model');

  // The Top spenders query is accepted and then finishes.
  resolveStart({ executionId: 'exec-top-spenders', sql: TOP_SPENDERS_SQL });
  // Let the start/poll round trip settle: the Run query button stops spinning
  // once nothing is in flight any more.
  await waitFor(() =>
    expect(createWrapper(document.body).findButton()!.findLoadingIndicator()).toBeNull(),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));

  // The selector still says "Spend by model" ...
  expect(presetSelect!.findTrigger().getElement().textContent).toContain('Spend by model');
  // ... so the Top spenders SQL and rows must not be shown under it.
  expect({
    topSpendersSqlShown: screen.queryByText(TOP_SPENDERS_SQL) !== null,
    rawRowsShown: screen.queryByText('Raw rows') !== null,
    topSpendersRowShown: screen.queryByText('arn:aws:iam::123456789012:user/alice') !== null,
  }).toEqual({ topSpendersSqlShown: false, rawRowsShown: false, topSpendersRowShown: false });
});
