import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AdminBudgets } from '../src/pages/AdminBudgets';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

vi.mock('../src/api/client', () => ({
  api: { listBudgets: vi.fn(), listSpend: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

// The CUR + AWS Budgets Action backstop is turned off in every install. The
// Budgets page says so in one greyed line, so nobody reads it as a second
// line of enforcement.
it('shows the CUR Budgets Action backstop as off, greyed, on the Budgets page', async () => {
  const config: BbgConfig = {
    region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
    apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
  };
  vi.mocked(api.listBudgets).mockResolvedValue({ items: [] });
  vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: [] });
  render(<MemoryRouter><AdminBudgets config={config} embedded /></MemoryRouter>);
  const line = await screen.findByText(/AWS Budgets Action \(CUR\) backstop: off\./);
  expect(line.textContent).toContain("It doesn't block spend yet, because AWS's IAM-principal cost tags work differently.");
  expect(line.textContent).toContain("The guard's own meter still enforces every budget.");
  // Cloudscape's inactive-status text colour: the greyed style.
  expect(line.closest('[class*="color-text-status-inactive"]')).not.toBeNull();
});
