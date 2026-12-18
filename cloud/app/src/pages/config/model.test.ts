import { describe, expect, it } from 'vitest';
import { effortField } from './model';

describe('effortField', () => {
  it.each(['mistral-5-flash', 'mistral-5-0-flash', 'mistral-5-nano', 'mistral-5-0-nano'])('suggests low, high and max for %s', (model) => {
    expect(effortField({ adapter: 'vibe', model })).toEqual({ hint: 'low, high or max. Empty: the API default (high)', list: 'mistral-5-effort-levels' });
  });

  it('keeps the general levels for another Vibe model and for the other agents', () => {
    expect(effortField({ adapter: 'vibe', model: 'mistral-medium-latest' }).list).toBe('effort-levels');
    expect(effortField({ adapter: 'vibe' }).hint).toContain('xhigh');
    expect(effortField({ adapter: 'claude', model: 'mistral-5-flash' })).toEqual({ hint: 'For example low, medium or high', list: 'effort-levels' });
  });
});
