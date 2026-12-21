import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { AdminBudgets } from '../src/pages/AdminBudgets';
import { api, type BudgetRow } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// An edit sends the whole thresholds array whenever a step changes, and
// `PUT /admin/budget` has no version check, so an edit must start from the
// values the budget's last save stored. The edit dialog stays open until its
// save settles (dismissing it does nothing, like the disabled Cancel), and
// the table only ever shows the list of the most recently started refresh.
// Either way the next edit of the budget opens on the saved values and a
// second save keeps the first one.

vi.mock('../src/api/client', () => ({
  api: {
    listBudgets: vi.fn(), listSpend: vi.fn(), updateBudget: vi.fn(), toggleBudget: vi.fn(),
  },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const TARGET = 'model#amazon.nova-micro-v1:0';
const row = (name: string): BudgetRow => ({
  principal: `principal#sourceIdentity#${name}`,
  target: TARGET,
  limitUsd: 10,
  action: 'deny',
  enabled: true,
  thresholds: [{ at: 80, action: 'warn' }, { at: 100, action: 'block' }],
});

type Held = { land: () => void };

/**
 * In-memory budget API. `PUT` and toggle requests reach the server only when
 * the test lands them. A list returns the rows as they are when it is
 * requested; with `holdLists` set, its response arrives only when the test
 * delivers it.
 */
const serveBudgets = (initial: BudgetRow[]) => {
  let rows = initial;
  const puts: Held[] = [];
  const toggles: Held[] = [];
  const lists: Held[] = [];
  const state = { holdLists: false };
  vi.mocked(api.listBudgets).mockImplementation(() => {
    const items = structuredClone(rows);
    if (!state.holdLists) return Promise.resolve({ items });
    return new Promise((resolve) => { lists.push({ land: () => resolve({ items }) }); });
  });
  vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: [] });
  vi.mocked(api.updateBudget).mockImplementation((_config, principal, target, body) =>
    new Promise<BudgetRow>((resolve) => {
      puts.push({
        land: () => {
          rows = rows.map((r) =>
            r.principal === principal && r.target === target ? ({ ...r, ...structuredClone(body) } as BudgetRow) : r);
          resolve(structuredClone(rows.find((r) => r.principal === principal)!));
        },
      });
    }));
  vi.mocked(api.toggleBudget).mockImplementation((_config, principal, target) =>
    new Promise<BudgetRow>((resolve) => {
      toggles.push({
        land: () => {
          rows = rows.map((r) =>
            r.principal === principal && r.target === target ? { ...r, enabled: !r.enabled } : r);
          resolve(structuredClone(rows.find((r) => r.principal === principal)!));
        },
      });
    }));
  const stored = (name: string): BudgetRow => rows.find((r) => r.principal.endsWith(`#${name}`))!;
  return { stored, puts, toggles, lists, state };
};

const rowOf = async (name: string): Promise<HTMLElement> => (await screen.findByText(name)).closest('tr')!;

const openEdit = async (name: string): Promise<HTMLElement> => {
  fireEvent.click(within(await rowOf(name)).getByRole('button', { name: 'Edit' }));
  return screen.findByRole('dialog');
};

const save = (dialog: HTMLElement): void => {
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
};

/** Lets every settled request's continuation run. */
const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

describe('the next edit of a budget starts from its last save', () => {
  it('keeps the dialog open while its save is in flight, and keeps both saves', async () => {
    const server = serveBudgets([row('team-a')]);
    render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);

    let dialog = await openEdit('team-a');
    fireEvent.change(within(dialog).getByDisplayValue('80'), { target: { value: '90' } });
    save(dialog);
    await waitFor(() => expect(server.puts).toHaveLength(1));
    createWrapper(document.body).findModal()!.findDismissButton().click();
    await settle();
    expect(screen.queryByRole('dialog')).not.toBeNull();

    server.puts[0].land();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    dialog = await openEdit('team-a');
    expect(within(dialog).queryByDisplayValue('90')).not.toBeNull();
    fireEvent.change(within(dialog).getByDisplayValue('100'), { target: { value: '120' } });
    save(dialog);
    await waitFor(() => expect(server.puts).toHaveLength(2));
    server.puts[1].land();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(server.stored('team-a').thresholds).toEqual([
      { at: 90, action: 'warn' },
      { at: 120, action: 'block' },
    ]);
  });

  it('ignores a list read before the save that arrives after the post-save list', async () => {
    const server = serveBudgets([row('team-a'), row('team-b')]);
    render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);
    await rowOf('team-a');
    server.state.holdLists = true;

    // Disable team-b; its request is still on its way while team-a is edited.
    const more = createWrapper(await rowOf('team-b')).findButtonDropdown()!;
    more.openDropdown();
    more.findItemById('toggle')!.click();
    await waitFor(() => expect(server.toggles).toHaveLength(1));

    let dialog = await openEdit('team-a');
    fireEvent.change(within(dialog).getByDisplayValue('80'), { target: { value: '90' } });

    // The toggle's refresh reads the list before team-a's save lands.
    server.toggles[0].land();
    await waitFor(() => expect(server.lists).toHaveLength(1));
    save(dialog);
    await waitFor(() => expect(server.puts).toHaveLength(1));
    server.puts[0].land();
    await waitFor(() => expect(server.lists).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // The post-save list arrives first, the older list after it.
    server.lists[1].land();
    await settle();
    server.lists[0].land();
    await settle();
    server.state.holdLists = false;

    dialog = await openEdit('team-a');
    fireEvent.change(within(dialog).getByDisplayValue('100'), { target: { value: '120' } });
    save(dialog);
    await waitFor(() => expect(server.puts).toHaveLength(2));
    server.puts[1].land();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(server.stored('team-a').thresholds).toEqual([
      { at: 90, action: 'warn' },
      { at: 120, action: 'block' },
    ]);
  });
});
