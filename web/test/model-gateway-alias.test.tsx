import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { friendlyModelName, ModelCell, modelWithAliases, parseTarget } from '../src/components/Model';

// Live row shape, 2026-12-28 (alias anonymized): `model#my-chatbot` is the
// alias an Amazon Bedrock gateway gave Claude Haiku 4.5, not a model.
const HAIKU = 'anthropic.claude-haiku-4-5-20251001-v1:0';
const haikuName = friendlyModelName(HAIKU);
describe('Bedrock gateway aliases are never labelled as models', () => {
  it('parses an alias target as a model-grain row flagged alias, so totals still count it', () => {
    expect(parseTarget('model#my-chatbot')).toEqual({ display: 'my-chatbot', kind: 'model', alias: true });
    expect(parseTarget('model#anthropic.claude-haiku-4-5-20251001-v1:0')).toEqual({
      display: 'anthropic.claude-haiku-4-5-20251001-v1:0',
      kind: 'model',
    });
    expect(parseTarget('model#*')).toEqual({ display: 'all models', kind: 'model' });
  });

  it('names an alias as an alias in charts and reports', () => {
    expect(friendlyModelName('my-chatbot')).toBe('my-chatbot (gateway alias)');
    expect(haikuName).toMatch(/^Claude Haiku 4/);
  });

  it('shows the model and the alias it was reached through', () => {
    expect(modelWithAliases(HAIKU, ['my-chatbot'])).toBe(`${haikuName} (via my-chatbot)`);
    expect(modelWithAliases(HAIKU)).toBe(haikuName);
  });

  it('renders an unresolved alias row with a gateway alias badge, not a model badge', () => {
    render(<ModelCell target="model#my-chatbot" />);
    expect(screen.getByText('gateway alias')).toBeTruthy();
    expect(screen.getByText('my-chatbot (model not recorded)')).toBeTruthy();
    expect(screen.queryByText('model')).toBeNull();
  });

  it('renders a resolved row as the model, via the alias', () => {
    render(<ModelCell target={`model#${HAIKU}`} gatewayAliases={['my-chatbot']} />);
    expect(screen.getByText('model')).toBeTruthy();
    expect(screen.getByText(`${haikuName} (via my-chatbot)`)).toBeTruthy();
  });
});
