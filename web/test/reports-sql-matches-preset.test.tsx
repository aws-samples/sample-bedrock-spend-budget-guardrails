import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { Reports } from '../src/pages/Reports';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// The SQL panel on the Reports page shows the query behind the selected
// preset, so SQL returned for one preset is never shown under another.

vi.mock('../src/api/client', () => ({
  api: { startReport: vi.fn(), pollReport: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const TOP_SPENDERS_SQL = 'SELECT principal, SUM(spend) AS spendusd FROM ledger GROUP BY principal';
const SPEND_BY_MODEL_DESCRIPTION = 'SUM(spend) grouped by model id (excludes inference profile rows).';

const selectPreset = (value: string) => {
  const presetSelect = createWrapper(document.body).findAllSelects()
    .find((s) => s.findTrigger().getElement().textContent?.includes('Top spenders'));
  expect(presetSelect).toBeTruthy();
  presetSelect!.openDropdown();
  presetSelect!.selectOptionByValue(value);
};

it('does not show the previous preset’s SQL when the preset changes while a query is starting', async () => {
  let resolveStart!: (r: { executionId: string; sql: string }) => void;
  vi.mocked(api.startReport).mockImplementation(
    () => new Promise((resolve) => { resolveStart = resolve; }),
  );
  vi.mocked(api.pollReport).mockImplementation(() => new Promise(() => {}));

  render(<Reports config={config} />);

  fireEvent.click(screen.getByRole('button', { name: 'Run query' }));
  expect(api.startReport).toHaveBeenCalledWith(config, 'topSpenders', { timeframe: 'thisMonth' });

  selectPreset('spendByModel');
  expect(screen.getByText(SPEND_BY_MODEL_DESCRIPTION)).toBeTruthy();

  await act(async () => {
    resolveStart({ executionId: 'exec-top-spenders', sql: TOP_SPENDERS_SQL });
  });

  expect(screen.getByText(SPEND_BY_MODEL_DESCRIPTION)).toBeTruthy();
  expect(screen.queryByText(TOP_SPENDERS_SQL)).toBeNull();
});

it('does not show the previous preset’s SQL when the preset changes after a query finished', async () => {
  vi.mocked(api.startReport).mockResolvedValue({ executionId: 'exec-top-spenders', sql: TOP_SPENDERS_SQL });
  vi.mocked(api.pollReport).mockResolvedValue({
    state: 'SUCCEEDED', columns: ['principal', 'spendusd'], rows: [{ principal: 'alice', spendusd: '1' }],
  });

  render(<Reports config={config} />);

  fireEvent.click(screen.getByRole('button', { name: 'Run query' }));
  await screen.findByText(TOP_SPENDERS_SQL);
  await screen.findByText('Raw rows');

  selectPreset('spendByModel');

  expect(screen.getByText(SPEND_BY_MODEL_DESCRIPTION)).toBeTruthy();
  expect(screen.queryByText(TOP_SPENDERS_SQL)).toBeNull();
});
