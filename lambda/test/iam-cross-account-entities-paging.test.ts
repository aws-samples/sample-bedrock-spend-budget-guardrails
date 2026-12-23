import { afterEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { IAMClient, ListEntitiesForPolicyCommand } from '@aws-sdk/client-iam';

import { listPolicyEntitiesIfExists } from '../src/shared/iam-cross-account.js';

const POLICY_ARN = 'arn:aws:iam::222222222222:policy/bbg-deny-2025-01';

const iamMock = mockClient(IAMClient);

describe('listPolicyEntitiesIfExists', () => {
  afterEach(() => {
    iamMock.reset();
  });

  // ListEntitiesForPolicy is paged (MaxItems defaults to 100). Callers detach
  // every listed entity before DeletePolicy, so a truncated first page is
  // re-read from the start as one page of up to 1000 (C2 scan 6 F-16): pages
  // read at different times are never merged.
  it('re-reads a truncated listing as one page and returns every entity', async () => {
    iamMock
      .on(ListEntitiesForPolicyCommand, { PolicyArn: POLICY_ARN })
      .resolves({
        PolicyRoles: [{ RoleName: 'role-page-1', RoleId: 'R1' }],
        PolicyUsers: [{ UserName: 'user-page-1', UserId: 'U1' }],
        PolicyGroups: [],
        IsTruncated: true,
        Marker: 'page-2',
      })
      .on(ListEntitiesForPolicyCommand, { PolicyArn: POLICY_ARN, MaxItems: 1000 })
      .resolves({
        PolicyRoles: [
          { RoleName: 'role-page-1', RoleId: 'R1' },
          { RoleName: 'role-page-2', RoleId: 'R2' },
        ],
        PolicyUsers: [{ UserName: 'user-page-1', UserId: 'U1' }],
        PolicyGroups: [{ GroupName: 'group-page-2', GroupId: 'G2' }],
        IsTruncated: false,
      });

    const result = await listPolicyEntitiesIfExists(new IAMClient({}), POLICY_ARN, []);

    expect(result?.PolicyRoles?.map((r) => r.RoleName)).toEqual(['role-page-1', 'role-page-2']);
    expect(result?.PolicyUsers?.map((u) => u.UserName)).toEqual(['user-page-1']);
    expect(result?.PolicyGroups?.map((g) => g.GroupName)).toEqual(['group-page-2']);
    expect(result?.IsTruncated).not.toBe(true);
    expect(result?.Marker).toBeUndefined();
    const calls = iamMock.commandCalls(ListEntitiesForPolicyCommand);
    expect(calls).toHaveLength(2);
    expect(calls[1].args[0].input.Marker).toBeUndefined();
  });

  it('returns a single untruncated page as is', async () => {
    iamMock.on(ListEntitiesForPolicyCommand).resolves({
      PolicyRoles: [{ RoleName: 'only-role', RoleId: 'R1' }],
      PolicyUsers: [],
      PolicyGroups: [],
      IsTruncated: false,
    });

    const result = await listPolicyEntitiesIfExists(new IAMClient({}), POLICY_ARN, []);

    expect(result?.PolicyRoles?.map((r) => r.RoleName)).toEqual(['only-role']);
    expect(iamMock.commandCalls(ListEntitiesForPolicyCommand)).toHaveLength(1);
  });

  it('returns undefined when the policy does not exist', async () => {
    iamMock
      .on(ListEntitiesForPolicyCommand)
      .rejects(Object.assign(new Error('no such policy'), { name: 'NoSuchEntityException' }));

    await expect(listPolicyEntitiesIfExists(new IAMClient({}), POLICY_ARN, [])).resolves.toBeUndefined();
  });
});
