import { describe, expect, it } from 'vitest';
import { parsePrincipal } from '../src/components/Principal';

describe('unknown-caller gateway key', () => {
  it('says the caller is unknown and why, naming the gateway', () => {
    const p = parsePrincipal('principal#unattributed#111122223333#gateway/gw_jwt');
    expect(p.display).toBe('unknown caller (via gateway gw_jwt)');
    expect(p.type).toBe('Unknown');
    expect(p.full).toContain('authorized the caller with a token');
    expect(parsePrincipal('principal#unattributed#111122223333#gateway/unknown').display)
      .toBe('unknown caller (via a Bedrock gateway)');
  });
});
