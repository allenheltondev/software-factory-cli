/**
 * The platform's kill switch (#68): an SSM parameter, `/updraft/kill-switch`, that stops every job.
 * While it is on, the launcher starts nothing and the broker serves running jobs nothing more
 * (start, credentials, GitHub tokens), so they end within minutes; finish and terminate still work.
 *
 * Values `on`, `true`, `1` or `engaged` (any case) turn it on; anything else is off, and so is no
 * parameter at all (the stack does not create one, so a deploy never resets it). A parameter that
 * exists but cannot be read counts as on: what it guards is spend and abuse. A failed read is tried
 * once more at once, and is remembered only briefly, so one network error does not stop every job
 * for as long as a real answer would be kept.
 */
export interface KillSwitch {
  engaged(): Promise<boolean>;
  /**
   * What was read, for diagnostics only (tenants/readiness-service.ts): `unreadable` is a switch
   * that could not be read, which engaged() treats as on. Dispatch decides by engaged() alone.
   */
  state?(): Promise<KillSwitchState>;
}

export type KillSwitchState = 'on' | 'off' | 'unreadable';

export const OFF_SWITCH: KillSwitch = { engaged: async () => false };

export const KILL_SWITCH_PARAMETER = '/updraft/kill-switch';

export function isEngagedValue(value: string | undefined | null): boolean {
  return typeof value === 'string' && ['on', 'true', '1', 'engaged'].includes(value.trim().toLowerCase());
}

/**
 * Reads the parameter at most once per `ttlMs` (per container). `read` resolves to the value, or
 * null when there is no such parameter; it throws when the parameter cannot be read.
 */
export function createKillSwitch({
  read,
  now = Date.now,
  ttlMs = 30_000,
  unreadableTtlMs = 2_000,
  log = (entry) => console.log(JSON.stringify(entry)),
}: {
  read: () => Promise<string | null>;
  now?: () => number;
  ttlMs?: number;
  unreadableTtlMs?: number;
  log?: (entry: Record<string, unknown>) => void;
}): KillSwitch {
  let cached: { state: KillSwitchState; at: number } | undefined;
  async function state(): Promise<KillSwitchState> {
    if (cached && now() - cached.at < (cached.state === 'unreadable' ? unreadableTtlMs : ttlMs)) return cached.state;
    let value: KillSwitchState;
    try {
      value = isEngagedValue(await read().catch(() => read())) ? 'on' : 'off';
    } catch (err) {
      log({ warning: 'the kill switch could not be read; treating it as on', message: (err as Error)?.message });
      value = 'unreadable';
    }
    cached = { state: value, at: now() };
    return value;
  }
  return {
    async engaged() {
      return (await state()) !== 'off';
    },
    state,
  };
}
