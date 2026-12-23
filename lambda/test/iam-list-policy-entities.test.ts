import { afterEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  IAMClient,
  ListEntitiesForPolicyCommand,
  type ListEntitiesForPolicyCommandInput,
} from '@aws-sdk/client-iam';

import { listPolicyEntitiesIfExists } from '../src/shared/iam-cross-account.js';

const POLICY_ARN = 'arn:aws:iam::111122223333:policy/bbg-deny-example';
const DEFAULT_PAGE_SIZE = 2;
const MAX_PAGE_SIZE = 1000;

/**
 * In-memory ListEntitiesForPolicy whose Marker is a position in the current
 * sorted attachment list. Pages hold `MaxItems` entities (at most 1000, as in
 * IAM), or DEFAULT_PAGE_SIZE without it. `beforeRequest` runs before each page
 * is served, so a test can apply a concurrent detach between two requests.
 */
const positionalMarkerIam = (attached: string[], beforeRequest: (call: number) => void = () => {}) => {
  const iam = new IAMClient({ region: 'us-east-1' });
  const mock = mockClient(iam);
  let call = 0;
  mock.on(ListEntitiesForPolicyCommand).callsFake((input: ListEntitiesForPolicyCommandInput) => {
    beforeRequest(call++);
    const start = input.Marker ? Number(input.Marker) : 0;
    const size = Math.min(input.MaxItems ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
    const sorted = [...attached].sort();
    const slice = sorted.slice(start, start + size);
    const next = start + size;
    const truncated = next < sorted.length;
    return {
      PolicyUsers: [],
      PolicyGroups: [],
      PolicyRoles: slice.map((RoleName) => ({ RoleName, RoleId: `id-${RoleName}` })),
      IsTruncated: truncated,
      Marker: truncated ? String(next) : undefined,
    };
  });
  return { iam, mock };
};

describe('listPolicyEntitiesIfExists pagination', () => {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it('lists a role that stays attached while a role on an already-read page is detached', async () => {
    const attached = ['role-a', 'role-b', 'role-c'];
    const { iam, mock } = positionalMarkerIam(attached, (call) => {
      // Another Lambda (rollover / release) detaches role-a after the first
      // page was read and before the next request.
      if (call === 1) attached.splice(attached.indexOf('role-a'), 1);
    });
    restore = () => mock.restore();

    const out = await listPolicyEntitiesIfExists(iam, POLICY_ARN, []);

    expect(out?.IsTruncated).toBe(false);
    const listed = (out?.PolicyRoles ?? []).map((r) => r.RoleName);
    // role-b and role-c were attached for the whole listing; a caller that
    // detaches every listed entity before DeletePolicy must see both.
    expect(listed).toEqual(expect.arrayContaining(['role-b', 'role-c']));
  });

  it('refuses a listing that does not fit one page instead of merging pages', async () => {
    const attached = Array.from({ length: MAX_PAGE_SIZE + 1 }, (_, i) => `role-${String(i).padStart(4, '0')}`);
    const { iam, mock } = positionalMarkerIam(attached);
    restore = () => mock.restore();

    await expect(listPolicyEntitiesIfExists(iam, POLICY_ARN, [])).rejects.toThrow(/does not fit one page/);
  });
});

// C2 scan 6 F-17 and F-18: a truncated listing is re-read from the start as one
// page and never followed by Marker, so a repeated Marker cannot loop and a
// truncated page without a Marker cannot end in a partial listing marked complete.
describe('listPolicyEntitiesIfExists: no Marker paging', () => {
  it('sends at most two requests and never a Marker when IAM keeps returning the same Marker (F-17)', async () => {
    const iam = new IAMClient({ region: 'us-east-1' });
    const mock = mockClient(iam);
    mock.on(ListEntitiesForPolicyCommand).resolves({
      PolicyRoles: [{ RoleName: 'agent-role', RoleId: 'AROAEXAMPLE' }],
      IsTruncated: true,
      Marker: 'M',
    });
    try {
      await expect(listPolicyEntitiesIfExists(iam, POLICY_ARN, [])).rejects.toThrow(/does not fit one page/);
      const calls = mock.commandCalls(ListEntitiesForPolicyCommand);
      expect(calls).toHaveLength(2);
      expect(calls.map((c) => c.args[0].input.Marker)).toEqual([undefined, undefined]);
    } finally {
      mock.restore();
    }
  });

  it('re-reads a truncated page that has no Marker as one full page (F-18)', async () => {
    const iam = new IAMClient({ region: 'us-east-1' });
    const mock = mockClient(iam);
    mock
      .on(ListEntitiesForPolicyCommand)
      .resolvesOnce({ PolicyRoles: [{ RoleName: 'role-1', RoleId: 'R1' }], IsTruncated: true })
      .resolves({
        PolicyRoles: [
          { RoleName: 'role-1', RoleId: 'R1' },
          { RoleName: 'role-2', RoleId: 'R2' },
        ],
        IsTruncated: false,
      });
    try {
      const out = await listPolicyEntitiesIfExists(iam, POLICY_ARN, []);
      expect(out?.PolicyRoles?.map((r) => r.RoleName)).toEqual(['role-1', 'role-2']);
      expect(mock.commandCalls(ListEntitiesForPolicyCommand)[1].args[0].input.MaxItems).toBe(MAX_PAGE_SIZE);
    } finally {
      mock.restore();
    }
  });
});
