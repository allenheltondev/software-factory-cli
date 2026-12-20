import { describe, expect, it } from 'vitest';
import { parseOnBehalfOf } from './run-event.js';

describe('run-event --on-behalf-of / --applied-by', () => {
  it('takes both, or neither', () => {
    expect(parseOnBehalfOf({})).toBeUndefined();
    expect(parseOnBehalfOf({ onBehalfOf: 'pat', appliedBy: 'updraft[bot]' })).toEqual({ actor: 'pat', via: 'updraft[bot]' });
    expect(() => parseOnBehalfOf({ onBehalfOf: 'pat' })).toThrow(/go together/);
    expect(() => parseOnBehalfOf({ appliedBy: 'updraft[bot]' })).toThrow(/go together/);
  });

  it('wants a login, and an App bot login as the one that applied it', () => {
    expect(() => parseOnBehalfOf({ onBehalfOf: 'not a login', appliedBy: 'updraft[bot]' })).toThrow(/--on-behalf-of/);
    expect(() => parseOnBehalfOf({ onBehalfOf: 'pat', appliedBy: 'mallory' })).toThrow(/--applied-by/);
  });
});
