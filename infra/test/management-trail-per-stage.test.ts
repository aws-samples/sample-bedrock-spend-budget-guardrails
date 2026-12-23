/**
 * `bbg:createManagementEventsTrail` takes a plain boolean (every stage) or a
 * per-stage map, the same shape as `bbg:domainNames`. A stage the map does
 * not name keeps the default: BBG creates its own trail. This lets one stage
 * (dev) rely on another stage's multi-region trail in the same account, so a
 * two-stage install uses one CloudTrail trail slot instead of two (the
 * "Trails per region" quota is 5 and cannot be raised).
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { DataStack } from '../lib/data-stack.js';
import { MeteringStack, createsManagementEventsTrail } from '../lib/metering-stack.js';

const trailsFor = (stagePrefix: string, setting: unknown): number => {
  const context: Record<string, unknown> = { 'aws:cdk:bundling-stacks': [] };
  if (setting !== undefined) context['bbg:createManagementEventsTrail'] = setting;
  const app = new cdk.App({ context });
  const env = { account: '111122223333', region: 'us-west-2' };
  const data = new DataStack(app, 'Data', { env, stagePrefix });
  const metering = new MeteringStack(app, 'Metering', {
    env, stagePrefix, data, meteredRegion: 'us-west-2', isHomeRegion: true,
    stackName: `${stagePrefix}-bbg-metering-us-west-2`,
  });
  return Object.keys(Template.fromStack(metering).findResources('AWS::CloudTrail::Trail')).length;
};

describe('createsManagementEventsTrail', () => {
  it('defaults to true when unset', () => {
    expect(createsManagementEventsTrail(undefined, 'dev')).toBe(true);
  });

  it('honours a plain boolean or its string form for every stage', () => {
    expect(createsManagementEventsTrail(false, 'dev')).toBe(false);
    expect(createsManagementEventsTrail('false', 'prod')).toBe(false);
    expect(createsManagementEventsTrail(true, 'dev')).toBe(true);
    expect(createsManagementEventsTrail('true', 'prod')).toBe(true);
  });

  it('reads a per-stage map, with an unnamed stage keeping the default', () => {
    const map = { dev: false, prod: true };
    expect(createsManagementEventsTrail(map, 'dev')).toBe(false);
    expect(createsManagementEventsTrail(map, 'prod')).toBe(true);
    expect(createsManagementEventsTrail({ dev: 'false' }, 'dev')).toBe(false);
    expect(createsManagementEventsTrail({ dev: false }, 'prod')).toBe(true);
  });
});

describe('MeteringStack management-events trail', () => {
  it('creates the trail by default', () => {
    expect(trailsFor('prod', undefined)).toBe(1);
  });

  it('skips the trail for a stage set to false in the per-stage map', () => {
    expect(trailsFor('dev', { dev: false, prod: true })).toBe(0);
    expect(trailsFor('prod', { dev: false, prod: true })).toBe(1);
  });

  it('keeps the trail log bucket on delete in every stage, with no auto-delete of its objects', () => {
    for (const stagePrefix of ['dev', 'prod']) {
      const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
      const env = { account: '111122223333', region: 'us-west-2' };
      const data = new DataStack(app, 'Data', { env, stagePrefix });
      const metering = new MeteringStack(app, 'Metering', {
        env, stagePrefix, data, meteredRegion: 'us-west-2', isHomeRegion: true,
        stackName: `${stagePrefix}-bbg-metering-us-west-2`,
      });
      const t = Template.fromStack(metering);
      const buckets = Object.values(t.findResources('AWS::S3::Bucket', {
        Properties: { BucketName: `${stagePrefix}-bbg-mgmt-trail-111122223333-us-west-2` },
      }));
      expect(buckets).toHaveLength(1);
      expect(buckets[0].DeletionPolicy).toBe('Retain');
      expect(buckets[0].UpdateReplacePolicy).toBe('Retain');
      const tags = (buckets[0].Properties.Tags ?? []) as Array<{ Key: string }>;
      expect(tags.some((tag) => tag.Key === 'aws-cdk:auto-delete-objects')).toBe(false);
    }
  });

  it('still skips the trail for every stage with a plain false', () => {
    expect(trailsFor('dev', false)).toBe(0);
    expect(trailsFor('prod', false)).toBe(0);
  });
});
