import { isDeepStrictEqual } from 'node:util';
import { createLauncher, pullRequestLease } from '../jobs/launch.js';
import { dispatchRules } from '../tenants/dispatch.js';
import { createNativeModeStore, createNativeStore, type Worker } from '../native/store.js';
import { createNativeSettingsService } from '../native/settings.js';
import { createNativeControl } from '../native/control.js';
import { nativeJobToken } from '../native/route.js';
import { effectiveRegistryHosts } from '../native/registries.js';
import { hashToken } from '../broker/broker.js';
import { createJobStopper } from '../jobs/stop.js';
import type { GitHubFlows } from '../flows/github.js';
import type { NativeRoute } from '../native/route.js';
import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { createDynamoStore } from './dynamo.js';
import { NativeEnqueueRejectedError, type Job, type Member, type Quotas, type Tenant } from './store.js';

/**
 * The real DynamoDB store against a stand-in document client: an in-memory table that understands
 * exactly the expressions the store sends (and throws on anything else, so a new one gets added
 * here deliberately). `failWhen` makes chosen writes fail, as a throttle or a timeout would.
 */
type Item = Record<string, unknown>;
type Values = Record<string, unknown>;

function fakeTable() {
  const items = new Map<string, Item>();
  const key = (k: Item) => `${String(k.pk)}|${String(k.sk)}`;
  let failWhen: ((name: string, input: Item) => boolean) | null = null;
  /** Written, but not yet visible to an eventually consistent read. */
  const hidden = new Set<string>();
  const visible = (k: string, input: Item) => input.ConsistentRead === true || !hidden.has(k);

  function condition(expr: string | undefined, item: Item | undefined, values: Values = {}): boolean {
    if (!expr) return true;
    if (expr === 'credentialId = :credential') return !!item && item.credentialId === values[':credential'];
    if (expr === 'attribute_exists(pk) AND attribute_not_exists(credentialId) AND updatedAt = :at') return !!item && item.credentialId === undefined && item.updatedAt === values[':at'];
    if (expr === 'attribute_not_exists(pk) OR jobId = :parent') return !item || item.jobId === values[':parent'];
    if (expr === '#v = :v AND attribute_not_exists(active) AND attribute_not_exists(settling) AND attribute_not_exists(fenced)') return !!item && item.version === values[':v'] && !item.active && !item.settling && item.fenced === undefined;
    if (expr.endsWith(' AND native.generation = :generation')) return condition(expr.slice(0, -' AND native.generation = :generation'.length), item, values) && (item?.native as Item | undefined)?.generation === values[':generation'];
    if (expr === 'generation = :g AND microvmId = :vm AND imageVersion = :image AND attribute_not_exists(retiring)') return item?.generation === values[':g'] && item?.microvmId === values[':vm'] && item?.imageVersion === values[':image'] && item?.retiring === undefined;
    if (expr === 'native.generation = :old AND tokenHash = :previous AND attribute_not_exists(microvmId) AND attribute_not_exists(startedAt) AND attribute_not_exists(stopRequestedAt) AND #status = :launched') return (item?.native as Item | undefined)?.generation === values[':old'] && item?.tokenHash === values[':previous'] && item?.microvmId === undefined && item?.startedAt === undefined && item?.stopRequestedAt === undefined && item?.status === values[':launched'];
    if (expr === 'installationId = :installation AND #status = :launched AND attribute_not_exists(stopRequestedAt) AND attribute_not_exists(microvmId) AND attribute_exists(launchingAt) AND expiresAt > :at AND imageVersion = :image') return !!item && item.installationId === values[':installation'] && item.status === values[':launched'] && item.stopRequestedAt === undefined && item.microvmId === undefined && item.launchingAt !== undefined && Number(item.expiresAt) > Number(values[':at']) && item.imageVersion === values[':image'];
    if (expr === 'installationId = :installation AND attribute_not_exists(releasedAt) AND attribute_not_exists(#stop)') return item?.installationId === values[':installation'] && item?.releasedAt === undefined && item?.stop === undefined;
    if (expr === 'attribute_not_exists(pk) OR expiresAt <= :now') return !item || Number(item.expiresAt) <= Number(values[':now']);
    if (expr === 'requestId = :r AND expiresAt > :now') return !!item && item.requestId === values[':r'] && Number(item.expiresAt) > Number(values[':now']);
    if (expr === 'requestId = :r') return !!item && item.requestId === values[':r'];
    if (expr === 'attribute_exists(#stop)') return item?.stop !== undefined;
    if (expr === 'attribute_not_exists(pk) OR (jobId = :job AND #at = :pat)') return !item || (item.jobId === values[':job'] && item.at === values[':pat']);
    if (expr === 'jobId = :job AND #at = :pat') return !!item && item.jobId === values[':job'] && item.at === values[':pat'];
    if (expr === 'jobId = :job AND #at = :pat AND attribute_not_exists(confirmedAt)') return !!item && item.jobId === values[':job'] && item.at === values[':pat'] && item.confirmedAt === undefined;
    if (expr === 'jobId = :job AND #at = :pat AND confirmedAt = :confirmed') return !!item && item.jobId === values[':job'] && item.at === values[':pat'] && item.confirmedAt === values[':confirmed'];
    if (expr === 'attribute_exists(#stop.confirmedAt)') return (item?.stop as Item | undefined)?.confirmedAt !== undefined;
    if (expr === 'attribute_not_exists(pk) OR jobId = :job') return !item || item.jobId === values[':job'];
    if (expr === '#enabled = :enabled AND routingVersion = :routingVersion') {
      return item?.enabled === values[':enabled'] && item?.routingVersion === values[':routingVersion'];
    }
    if (expr === '#enabled = :enabled AND (attribute_not_exists(routingVersion) OR routingVersion = :routingVersion)') {
      return item?.enabled === values[':enabled'] && (item?.routingVersion === undefined || item.routingVersion === values[':routingVersion']);
    }
    if (expr === '#enabled = :enabled') return item?.enabled === values[':enabled'];
    if (expr === 'routingVersion = :routingVersion') return item?.routingVersion === values[':routingVersion'];
    if (expr === '(attribute_not_exists(routingVersion) OR routingVersion = :routingVersion)') return item?.routingVersion === undefined || item.routingVersion === values[':routingVersion'];
    if (expr === 'attribute_not_exists(pk) OR attribute_exists(pk)') return true;
    if (expr === 'revision = :revision AND #state = :approved') return item?.revision === values[':revision'] && item?.state === values[':approved'];
    if (expr === 'revision = :revision') return item?.revision === values[':revision'];
    if (expr === 'attribute_not_exists(revision) OR revision = :revision') return item?.revision === undefined || item.revision === values[':revision'];
    if (expr === '#v = :v') return item?.version === values[':v'];
    if (expr === '#v = :v AND attribute_not_exists(active) AND attribute_not_exists(settling)') {
      return item?.version === values[':v'] && !item?.active && !item?.settling;
    }
    if (expr === '#v = :v AND microvmId = :vm AND attribute_not_exists(active) AND attribute_not_exists(settling)') {
      return item?.version === values[':v'] && item?.microvmId === values[':vm'] && !item?.active && !item?.settling;
    }
    if (expr === 'attribute_not_exists(pk) OR #version = :guard') return !item || item.version === values[':guard'];
    if (expr === 'attribute_not_exists(pk)') return !item;
    if (expr === 'attribute_exists(pk)') return Boolean(item);
    if (
      expr ===
      'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled) AND (attribute_not_exists(activeConfigVersion) OR activeConfigVersion < :v)'
    ) {
      return Boolean(item) && item!.disabledReason !== values[':uninstalled'] && (item!.activeConfigVersion === undefined || (item!.activeConfigVersion as number) < (values[':v'] as number));
    }
    const activation =
      'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled) AND (attribute_not_exists(activeConfigVersion) OR activeConfigVersion < :v)';
    if (expr === `${activation} AND attribute_not_exists(activeConfigVersion)`) return condition(activation, item, values) && item!.activeConfigVersion === undefined;
    if (expr === `${activation} AND activeConfigVersion = :expected`) return condition(activation, item, values) && item!.activeConfigVersion === values[':expected'];
    if (expr === '#status = :ready') return item?.status === values[':ready'];
    if (expr === 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)') {
      return Boolean(item) && (item!.disabledReason === undefined || item!.disabledReason !== values[':uninstalled']);
    }
    if (expr === 'attribute_not_exists(pk) OR #sub = :sub') return !item || item.sub === values[':sub'];
    if (expr === 'attribute_not_exists(githubUserId) OR githubUserId = :id') return !item || item.githubUserId === undefined || item.githubUserId === values[':id'];
    if (expr === 'attribute_not_exists(pk) OR #ttl < :now') return !item || (item.ttl as number) < (values[':now'] as number);
    if (expr === 'attribute_not_exists(jobs) OR jobs < :limit') return !item || item.jobs === undefined || (item.jobs as number) < (values[':limit'] as number);
    if (expr === 'attribute_not_exists(seconds) OR seconds < :limit') {
      return !item || item.seconds === undefined || (item.seconds as number) < (values[':limit'] as number);
    }
    if (expr === 'attribute_exists(pk) AND attribute_not_exists(startedAt) AND attribute_not_exists(stopRequestedAt) AND #status <> :finished') {
      return Boolean(item) && item!.startedAt === undefined && item!.stopRequestedAt === undefined && item!.status !== values[':finished'];
    }
    if (expr === 'attribute_exists(pk) AND attribute_not_exists(stopRequestedAt)') return Boolean(item) && item!.stopRequestedAt === undefined;
    if (expr === 'attribute_exists(pk) AND attribute_not_exists(releasedAt)') return Boolean(item) && item!.releasedAt === undefined;
    if (expr === 'attribute_exists(pk) AND attribute_not_exists(firstJobAt)') return Boolean(item) && item!.firstJobAt === undefined;
    if (expr === 'attribute_exists(pk) AND attribute_not_exists(telemetrySnapshot)') return Boolean(item) && item!.telemetrySnapshot === undefined;
    if (expr === 'attribute_exists(pk) AND attribute_not_exists(retriedAs) AND (attribute_not_exists(retryReservedUntil) OR retryReservedUntil < :now)') {
      return Boolean(item) && item!.retriedAs === undefined && (item!.retryReservedUntil === undefined || (item!.retryReservedUntil as number) < (values[':now'] as number));
    }
    if (expr === 'attribute_exists(pk) AND attribute_not_exists(retriedAs) AND retryChild = :child AND retryReservedUntil < :now') {
      return Boolean(item) && item!.retriedAs === undefined && item!.retryChild === values[':child'] && typeof item!.retryReservedUntil === 'number' && item!.retryReservedUntil < (values[':now'] as number);
    }
    if (expr === 'retryToken = :token') return Boolean(item) && item!.retryToken === values[':token'];
    if (expr === 'attribute_exists(pk) AND attribute_not_exists(retriedAs) AND retryToken = :token') {
      return Boolean(item) && item!.retriedAs === undefined && item!.retryToken === values[':token'];
    }
    if (expr === 'attribute_not_exists(pk) OR jobId = :job OR #ttl < :now') {
      return !item || item.jobId === values[':job'] || (item.ttl as number) < (values[':now'] as number);
    }
    if (expr === 'attribute_exists(pk) AND #status <> :finished AND attribute_not_exists(stopRequestedAt) AND activity = :observed') {
      return Boolean(item) && item!.status !== values[':finished'] && item!.stopRequestedAt === undefined && isDeepStrictEqual(item!.activity, values[':observed']);
    }
    if (expr === 'attribute_exists(pk) AND #status <> :finished') return Boolean(item) && item!.status !== values[':finished'];
    if (expr === 'jobId = :job') return Boolean(item) && item!.jobId === values[':job'];
    if (expr === 'attribute_exists(pk) AND updatedAt <= :started') return Boolean(item) && String(item!.updatedAt) <= String(values[':started']);
    if (expr === 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled) AND attribute_not_exists(adminDisabledAt)') {
      return Boolean(item) && item!.disabledReason !== values[':uninstalled'] && item!.adminDisabledAt === undefined;
    }
    if (expr === 'attribute_exists(adminDisabledAt) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)') {
      return Boolean(item) && item!.adminDisabledAt !== undefined && item!.disabledReason !== values[':uninstalled'];
    }
    if (expr === 'attribute_exists(pk) AND disabledReason = :suspended') return Boolean(item) && item!.disabledReason === values[':suspended'];
    if (expr === 'attribute_exists(pk) AND attribute_not_exists(disabledReason)') return Boolean(item) && item!.disabledReason === undefined;
    if (expr === 'phase = :reserved') return Boolean(item) && item!.phase === values[':reserved'];
    if (expr === 'attribute_exists(pk) AND phase = :phase') return Boolean(item) && item!.phase === values[':phase'];
    if (expr === 'attribute_not_exists(pk) OR attribute_not_exists(version)') return !item || item.version === undefined;
    if (expr === 'version = :v') return item?.version === values[':v'];
    throw new Error(`fake table: unsupported condition ${expr}`);
  }

  /** SET (with if_not_exists), ADD and REMOVE clauses, in any order. */
  function update(item: Item, expr: string, names: Record<string, string> = {}, values: Values = {}): Item {
    const next = { ...item };
    const name = (n: string) => names[n] ?? n;
    // Commas outside parentheses separate the actions of a clause.
    const actions = (body: string) => {
      const out: string[] = [];
      let depth = 0;
      let current = '';
      for (const ch of body) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === ',' && depth === 0) {
          out.push(current.trim());
          current = '';
        } else current += ch;
      }
      if (current.trim()) out.push(current.trim());
      return out;
    };
    for (const [, kind, body = ''] of expr.matchAll(/(SET|ADD|REMOVE)\s+(.*?)(?=\s+(?:SET|ADD|REMOVE)\s|$)/g)) {
      for (const action of actions(body)) {
        if (kind === 'REMOVE') delete next[name(action)];
        else if (kind === 'ADD') {
          const [attr = '', value = ''] = action.split(/\s+/);
          const current = next[name(attr)];
          next[name(attr)] = (typeof current === 'number' ? current : 0) + (values[value] as number);
        } else {
          const [lhs = '', rhs = ''] = action.split('=').map((x) => x.trim());
          const ifNotExists = /^if_not_exists\((\S+?),\s*(\S+?)\)$/.exec(rhs);
          if (lhs.startsWith('#stop.')) {
            const stop = { ...(next.stop as Item) }; const field = name(lhs.split('.')[1]!);
            stop[field] = ifNotExists ? stop[field] ?? values[ifNotExists[2]!] : values[rhs]; next.stop = stop;
          } else if (lhs.startsWith('native.')) {
            next.native = { ...(next.native as Item), [lhs.split('.')[1]!]: values[rhs] };
          } else next[name(lhs)] = ifNotExists ? (next[name(ifNotExists[1]!)] ?? values[ifNotExists[2]!]) : values[rhs];
        }
      }
    }
    return next;
  }

  const ccf = () => new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });

  const client = {
    async send(command: { constructor: { name: string }; input: Item }) {
      const name = command.constructor.name;
      const input = command.input;
      if (failWhen?.(name, input)) throw new Error(`injected failure: ${name}`);
      const values = input.ExpressionAttributeValues as Values | undefined;
      switch (name) {
        case 'GetCommand': {
          const k = key(input.Key as Item);
          return { Item: visible(k, input) ? items.get(k) : undefined };
        }
        case 'PutCommand': {
          const item = input.Item as Item;
          if (!condition(input.ConditionExpression as string, items.get(key(item)), values)) throw ccf();
          items.set(key(item), { ...item });
          return {};
        }
        case 'UpdateCommand': {
          const k = key(input.Key as Item);
          const existing = items.get(k);
          if (!condition(input.ConditionExpression as string, existing, values)) throw ccf();
          const next = update(existing ?? { ...(input.Key as Item) }, String(input.UpdateExpression), input.ExpressionAttributeNames as Record<string, string>, values);
          items.set(k, next);
          return input.ReturnValues === 'ALL_NEW' ? { Attributes: { ...next } } : {};
        }
        case 'DeleteCommand': {
          const k = key(input.Key as Item);
          const old = items.get(k);
          if (!condition(input.ConditionExpression as string, old, values)) throw ccf();
          items.delete(k);
          return { Attributes: input.ReturnValues === 'ALL_OLD' ? old : undefined };
        }
        case 'QueryCommand': {
          if (input.IndexName) {
            const pk = values?.[':pk'];
            return { Items: [...items.values()].filter((i) => i.GSI1PK === pk && String(i.GSI1SK).startsWith(String(values?.[':prefix']))) };
          }
          const pk = values?.[':pk'] ?? values?.[':p'];
          const prefix = values?.[':q'] !== undefined ? String(values[':q']) : String(input.KeyConditionExpression).includes('begins_with(sk, :prefix)') ? String(values?.[':prefix']) : '';
          const until = String(input.KeyConditionExpression).includes('sk <= :until') ? String(values?.[':until']) : null;
          const between = String(input.KeyConditionExpression).includes('sk BETWEEN :from AND :to') ? [String(values?.[':from']), String(values?.[':to'])] : null;
          let found = [...items.values()]
            .filter((i) => i.pk === pk && String(i.sk).startsWith(prefix) && (until === null || String(i.sk) <= until) && (!between || (String(i.sk) >= between[0]! && String(i.sk) <= between[1]!)) && visible(key(i), input))
            .sort((a, b) => String(a.sk).localeCompare(String(b.sk)));
          if (input.ScanIndexForward === false) found.reverse();
          // The one query filter the store sends (getJobSummary).
          if (input.FilterExpression === 'jobId = :job') found = found.filter((i) => i.jobId === values?.[':job']);
          else if (input.FilterExpression === 'deliveryId = :d') found = found.filter((i) => i.deliveryId === values?.[':d']);
          else if (input.FilterExpression === '#status = :finished AND ttl > :now') {
            found = found.filter((i) => i.status === values?.[':finished'] && Number(i.ttl) > Number(values?.[':now']));
          } else if (input.FilterExpression) throw new Error(`unsupported filter: ${String(input.FilterExpression)}`);
          if (typeof input.Limit === 'number') found = found.slice(0, input.Limit);
          return { Items: input.ProjectionExpression === 'detail.steps' ? found.map((i) => ({ detail: i.detail }))
            : input.ProjectionExpression ? found.map((i) => ({ pk: i.pk, sk: i.sk, ttl: i.ttl })) : found.map((i) => ({ ...i })) };
        }
        case 'ScanCommand': {
          // FilterExpression 'sk = :meta AND begins_with(pk, :tenant)', the one scan the store makes.
          const found = [...items.values()].filter((i) => i.sk === values?.[':meta'] && String(i.pk).startsWith(String(values?.[':tenant'])));
          return { Items: found.map((i) => ({ ...i })) };
        }
        case 'TransactWriteCommand': {
          const ops = input.TransactItems as Item[];
          const reasons = ops.map((op) => {
            const [kind, body] = Object.entries(op)[0] as [string, Item];
            const target = kind === 'Put' ? (body.Item as Item) : (body.Key as Item);
            const ok = condition(body.ConditionExpression as string, items.get(key(target)), body.ExpressionAttributeValues as Values);
            return { Code: ok ? 'None' : 'ConditionalCheckFailed' };
          });
          if (reasons.some((r) => r.Code !== 'None')) {
            throw new TransactionCanceledException({ message: 'Transaction cancelled', $metadata: {}, CancellationReasons: reasons });
          }
          for (const op of ops) {
            const [kind, body] = Object.entries(op)[0] as [string, Item];
            if (kind === 'Put') items.set(key(body.Item as Item), { ...(body.Item as Item) });
            if (kind === 'Delete') items.delete(key(body.Key as Item));
            if (kind === 'Update') {
              const k = key(body.Key as Item);
              items.set(k, update(items.get(k) ?? { ...(body.Key as Item) }, String(body.UpdateExpression), body.ExpressionAttributeNames as Record<string, string>, body.ExpressionAttributeValues as Values));
            }
          }
          return {};
        }
        default:
          throw new Error(`fake table: unsupported command ${name}`);
      }
    },
  };

  return {
    client: client as unknown as DynamoDBDocumentClient,
    rawClient: client,
    items,
    fail(fn: ((name: string, input: Item) => boolean) | null) {
      failWhen = fn;
    },
    hideFromEventual(k: string) {
      hidden.add(k);
    },
  };
}

const tenant: Tenant = {
  installationId: 55,
  accountId: 900,
  accountLogin: 'acme',
  accountType: 'Organization',
  status: 'active',
  createdAt: '2026-11-19T00:00:00.000Z',
  createdBy: 'sub-a',
};
const member = (sub: string): Member => ({ installationId: 55, sub, role: 'owner', githubUserId: 1, githubLogin: sub, addedAt: tenant.createdAt });
const DEADLINE = Date.UTC(2026, 11, 19);
const QUOTAS: Quotas = { concurrentJobs: 10, jobsPerDay: 100, microvmMinutesPerMonth: 100_000, platformConcurrentJobs: 10 };
const TTL = Math.ceil(DEADLINE / 1000);

async function seeded() {
  const table = fakeTable();
  const store = createDynamoStore('T', table.client);
  await store.putTenantWithMember(tenant, member('sub-a'));
  await store.putTenantWithMember(tenant, member('sub-b'));
  const memberTtls = () => ['sub-a', 'sub-b'].map((s) => table.items.get(`TENANT#55|MEMBER#${s}`)?.ttl);
  return { table, store, memberTtls };
}

describe('dynamo store: named limits within the slots', () => {
  const quotas: Quotas = { concurrentJobs: 9, platformConcurrentJobs: 20, jobsPerDay: 100, microvmMinutesPerMonth: 10_000 };
  const setup = () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    const until = Date.now() + 3_600_000;
    const reserve = (jobId: string, limits?: Record<string, number>, q = quotas) =>
      store.reserveJob({ installationId: 55, jobId, holdUntil: until, day: '2026-12-21', month: '2026-12', quotas: q, ...(limits ? { limits } : {}) });
    return { table, store, reserve, until };
  };
  const granted = (rs: { ok: boolean }[]) => rs.filter((r) => r.ok).length;

  it('admits exactly the limit when reservations race, and other work beside it', async () => {
    const { store, reserve } = setup();
    const rs = await Promise.all([
      ...Array.from({ length: 6 }, (_, i) => reserve(`job_a${i}`, { 'agent:a': 3 })),
      ...Array.from({ length: 4 }, (_, i) => reserve(`job_b${i}`, { 'agent:b': 4 })),
    ]);
    expect(granted(rs.slice(0, 6))).toBe(3);
    expect(granted(rs.slice(6))).toBe(4);
    expect(rs.slice(0, 6).filter((r) => !r.ok)).toEqual(Array(3).fill({ ok: false, limit: 'agent_concurrency', holders: { 'agent:a': [expect.any(String), expect.any(String), expect.any(String)] } }));
    expect(await store.heldLimits(55)).toEqual({ 'agent:a': 3, 'agent:b': 4 });
  });

  it('admits the whole global limit when as many jobs start together', async () => {
    const { reserve } = setup();
    const rs = await Promise.all(Array.from({ length: 14 }, (_, i) => reserve(`job_${i}`)));
    expect(granted(rs)).toBe(9);
    expect(rs.filter((r) => !r.ok)).toEqual(Array(5).fill({ ok: false, limit: 'concurrent_jobs' }));
  });

  it('writes no guard and no names for a job without limits', async () => {
    const { table, reserve } = setup();
    await reserve('job_plain');
    expect(table.items.has('TENANT#55|SLOTLIMITS')).toBe(false);
    expect(table.items.get('TENANT#55|SLOT#0000')).not.toHaveProperty('holds');
  });

  it('counts jobs still in higher slots after the limit is lowered', async () => {
    const { table, reserve } = setup();
    for (let i = 0; i < 4; i++) await reserve(`job_${i}`);
    table.items.delete('TENANT#55|SLOT#0000');
    expect(await reserve('job_next', undefined, { ...quotas, concurrentJobs: 3 })).toEqual({ ok: false, limit: 'concurrent_jobs' });
  });

  it('keeps the names while the slot is held again, and frees them with it', async () => {
    const { store, reserve, until } = setup();
    const r = await reserve('job_kept', { 'agent:a': 1 });
    if (!r.ok) throw new Error('refused');
    const job: Job = { jobId: 'job_kept', installationId: 55, repositoryId: 99, repository: 'acme/web', issue: 1, tokenHash: 'h', configVersion: 1, deliveryId: 'd',
      eventName: 'issues', status: 'launched', createdAt: new Date().toISOString(), expiresAt: until, imageVersion: '3', tenantSlot: r.tenantSlot, platformSlot: r.platformSlot, holds: ['agent:a'] };
    await store.putJob(job);
    const kept = (await store.getJob('job_kept'))!;
    expect(kept.holds).toEqual(['agent:a']);
    expect(await store.holdSlots(kept, until + 1000)).toBe(true);
    expect(await store.heldLimits(55)).toEqual({ 'agent:a': 1 });
    expect(await reserve('job_other', { 'agent:a': 1, 'worker:w': 1 })).toEqual({ ok: false, limit: 'agent_concurrency', holders: { 'agent:a': ['job_kept'] } });
    await store.releaseJob(kept);
    expect(await store.heldLimits(55)).toEqual({});
    expect(await reserve('job_other', { 'agent:a': 1 })).toMatchObject({ ok: true });
  });
});

describe('dynamo store: native queue admission', () => {
  async function cancellationFixture() {
    const table = fakeTable(); const store = createDynamoStore('T', table.client); const workers = createNativeStore('T', table.client);
    const clock = Date.now(); const secret = 's'.repeat(43);
    const route: NativeRoute = { installationId: 55, workerId: 'test-worker', microvmId: 'mvm-shared', imageVersion: '3', controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/test' };
    await store.putTenantWithMember(tenant, member('owner'));
    table.items.set('NATIVE#55#test-worker|MODE', { pk: 'NATIVE#55#test-worker', sk: 'MODE', enabled: true });
    const settings = { region: 'us-east-1', bucket: 'b', imageArn: 'image', executionRoleArn: 'role', ingressConnectorArn: 'in', egressConnectorArn: 'out', logGroup: 'logs', brokerFunctionName: 'broker', maximumDurationSeconds: 3600, watchdogReserveSeconds: 60 };
    const terminate = vi.fn(async () => {});
    const control = createNativeControl({ store, workers, route, secret: async () => secret, settings, terminateMicrovm: terminate,
      microvmState: async () => 'RUNNING', disabled: async () => false, now: () => clock, log: () => {} });
    const stop = createJobStopper({ store, native: control, terminateMicrovm: terminate, microvmState: async () => 'RUNNING', now: () => clock, log: () => {} });
    const input = (op: string) => ({ action: 'worker', op, workerId: route.workerId, token: secret, session: 'session-0123456789', microvmId: route.microvmId, imageVersion: route.imageVersion, workerVersion: '104', auth: 'connected' });
    await control.handle(input('register'));
    async function enqueue(id: string, issue: number) {
      const r = await store.reserveJob({ installationId: 55, jobId: id, holdUntil: clock + 3600000, day: '2026-11-25', month: '2026-11', quotas: { concurrentJobs: 10, platformConcurrentJobs: 10, jobsPerDay: 100, microvmMinutesPerMonth: 10000 } });
      if (!r.ok) throw new Error('fixture reservation failed');
      const job: Job = { jobId: id, installationId: 55, repositoryId: 99, repository: 'acme/web', issue, tokenHash: hashToken(nativeJobToken(secret, id)), configVersion: 1, deliveryId: id,
        eventName: 'issues', status: 'launched', createdAt: new Date(clock).toISOString(), expiresAt: clock + 3600000, imageVersion: '3', native: { workerId: route.workerId }, tenantSlot: r.tenantSlot, platformSlot: r.platformSlot };
      await store.putJob(job); await store.markLaunching(id); return (await store.getJob(id))!;
    }
    return { table, store, workers, control, stop, input, enqueue, terminate, clock };
  }

  it('reads a job stored as a benchmark job before team runs as the pinned team run it was', async () => {
    const s = await cancellationFixture();
    const job = await s.enqueue('job_legacy0001', 9);
    const legacy = { benchmark: { runId: 'pilot', caseId: 'task-1', arm: 'alpha', team: 'alpha', trial: 2 }, benchmarkBaseSha: 'a'.repeat(40) };
    s.table.items.set(`JOB#${job.jobId}|META`, { ...s.table.items.get(`JOB#${job.jobId}|META`)!, ...legacy });
    for (const [k, item] of s.table.items) if (item.pk === 'TENANT#55' && item.jobId === job.jobId) s.table.items.set(k, { ...item, ...legacy });
    const expected = { pinnedBaseSha: 'a'.repeat(40), teamRun: { runKey: 'pilot:task-1:2', team: 'alpha', tags: { benchmarkId: 'pilot', taskId: 'task-1', trial: 2 }, legacy: legacy.benchmark } };
    expect(await s.store.getJob(job.jobId)).toMatchObject(expected);
    expect(await s.store.getJobSummary(55, job.jobId)).toMatchObject(expected);
  });

  it('rotates only a never-started queued job into the exact replacement session', async () => {
    const s = await cancellationFixture();
    const job = await s.enqueue('job_upgrade01', 9);
    const old = { ...job, native: { ...job.native!, generation: 'generation-old' } };
    s.table.items.set(`JOB#${job.jobId}|META`, { ...s.table.items.get(`JOB#${job.jobId}|META`)!, native: old.native });
    const target: NativeRoute = { installationId: 55, workerId: 'test-worker', generation: 'generation-new', microvmId: 'mvm-new', imageVersion: '4', controlSecretArn: '' };
    const session = { pk: 'TENANT#55', sk: 'CLAUDE_SESSION', generation: target.generation, microvmId: target.microvmId, imageVersion: target.imageVersion };
    s.table.items.set('TENANT#55|CLAUDE_SESSION', { ...session, retiring: true });
    expect(await s.workers.rebindQueued!(old, target, 'new-token-hash')).toBe(false);
    expect((await s.store.getJob(job.jobId))?.tokenHash).toBe(old.tokenHash);
    s.table.items.set('TENANT#55|CLAUDE_SESSION', session);
    s.table.items.get(`JOB#${job.jobId}|META`)!.startedAt = s.clock;
    expect(await s.workers.rebindQueued!(old, target, 'new-token-hash')).toBe(false);
    delete s.table.items.get(`JOB#${job.jobId}|META`)!.startedAt;
    expect(await s.workers.rebindQueued!(old, target, 'new-token-hash')).toBe(true);
    expect(await s.store.getJob(job.jobId)).toMatchObject({ tokenHash: 'new-token-hash', imageVersion: '4', native: { generation: 'generation-new' }, expiresAt: job.expiresAt });
    expect(await s.workers.rebindQueued!(old, target, 'stale-token-hash')).toBe(false);
    expect(await s.workers.queued(55, 'test-worker')).toContain(job.jobId);
  });

  it('preserves a queued job when revocation wins the approval/assignment race', async () => {
    const s = await cancellationFixture();
    const job = await s.enqueue('job_rollout01', 9);
    const worker = { ...(await s.workers.get(55, 'test-worker'))!, workerVersion: 'tenant-browser-1' };
    await s.workers.put(worker, worker.version);
    s.table.items.set('NATIVE_IMAGE#3|POLICY', { pk: 'NATIVE_IMAGE#3', sk: 'POLICY', revision: 2, state: 'revoked' });
    const oldApproval = { imageVersion: '3', revision: 1, state: 'approved' as const, protocol: 'tenant-browser-1', reason: 'Compatible' };
    expect(await s.workers.assign(job, worker, s.clock, s.clock + 60000, oldApproval)).toBe(false);
    expect((await s.store.getJob(job.jobId))?.microvmId).toBeUndefined();
    expect((await s.workers.get(55, 'test-worker'))?.active).toBeUndefined();
    expect(await s.workers.queued(55, 'test-worker')).toContain(job.jobId);
  });

  it('serializes a queued stop before assignment and advances the next issue on the same session', async () => {
    const s = await cancellationFixture(); const target = await s.enqueue('job_aaaStop0001', 7); const next = await s.enqueue('job_bbbNext0001', 8);
    const assign = s.workers.assign.bind(s.workers);
    vi.spyOn(s.workers, 'assign').mockImplementationOnce(async (...args) => {
      expect(args[0].jobId).toBe(target.jobId);
      expect(await s.stop.request(55, target.jobId, 'pat', 'cancel queue')).toMatchObject({ state: 'canceled' });
      return assign(...args); // stale poll loses the actual DynamoDB transaction
    });
    expect(await s.control.handle(s.input('poll'))).toMatchObject({ request: { microvmId: 'mvm-shared', payload: { broker: { jobId: next.jobId } } } });
    expect((await s.store.getJob(target.jobId))?.microvmId).toBeUndefined();
    expect((await s.workers.get(55, 'test-worker'))?.active?.jobId).toBe(next.jobId);
    expect((await s.store.listActiveJobs()).map((j) => j.jobId)).toEqual([next.jobId]);
    expect(s.terminate).not.toHaveBeenCalled();
  });

  it('holds capacity when assignment wins, then hands off the same healthy session after settlement', async () => {
    const s = await cancellationFixture(); const target = await s.enqueue('job_aaaStop0001', 7); const next = await s.enqueue('job_bbbNext0001', 8);
    expect(await s.control.handle(s.input('poll'))).toMatchObject({ request: { payload: { broker: { jobId: target.jobId } } } });
    expect(await s.stop.request(55, target.jobId, 'pat', 'stop assigned')).toMatchObject({ state: 'stopping' });
    expect(await s.store.listActiveJobs()).toHaveLength(2);
    expect(await s.control.handle(s.input('heartbeat'))).toMatchObject({ cancel: true });
    await s.store.finishJob(target.jobId, 'canceled');
    expect(await s.control.complete((await s.store.getJob(target.jobId))!)).toBe(true);
    expect(await s.control.handle(s.input('poll'))).toMatchObject({ request: { microvmId: 'mvm-shared', payload: { broker: { jobId: next.jobId } } } });
    expect((await s.store.getJob(target.jobId))?.stop).toMatchObject({ reconnectRequired: false });
    expect(s.terminate).not.toHaveBeenCalled();
  });

  it.each(['launch', 'start', 'assign'] as const)('rejects a mapped issue pause at transactional %s admission', async (boundary) => {
    const s = await cancellationFixture(); const owner = await s.enqueue('job_owner0001', 7);
    const sibling = { ...owner, jobId: 'job_sibling01', deliveryId: 'sibling', issue: undefined, pullRequest: 12, workflowIssue: 7, microvmId: undefined };
    delete sibling.launchingAt;
    const r = await s.store.reserveJob({ installationId: 55, jobId: sibling.jobId, holdUntil: sibling.expiresAt, day: '2026-11-25', month: '2026-11', quotas: { concurrentJobs: 10, platformConcurrentJobs: 10, jobsPerDay: 100, microvmMinutesPerMonth: 10000 } });
    if (!r.ok) throw new Error('fixture reservation failed'); sibling.tenantSlot = r.tenantSlot; sibling.platformSlot = r.platformSlot;
    await s.store.putJob(sibling); if (boundary !== 'launch') await s.store.markLaunching(sibling.jobId);
    const send = s.table.rawClient.send.bind(s.table.rawClient); let intercepted = false;
    vi.spyOn(s.table.rawClient, 'send').mockImplementation(async (command) => {
      if (!intercepted && command.constructor.name === 'TransactWriteCommand') {
        intercepted = true;
        await s.store.requestJobStop(owner, { requestedAt: s.clock, by: 'pat', reason: 'stop source issue' }, [7]);
      }
      return send(command);
    });
    if (boundary === 'launch') await expect(s.store.markLaunching(sibling.jobId)).rejects.toThrow('paused');
    if (boundary === 'start') expect(await s.store.startJob(sibling, sibling.expiresAt)).toEqual({ result: 'retired' });
    if (boundary === 'assign') expect(await s.workers.assign((await s.store.getJob(sibling.jobId))!, (await s.workers.get(55, 'test-worker'))!, s.clock, s.clock + 60000)).toBe(false);
    const current = await s.store.getJob(sibling.jobId);
    expect(current?.startedAt).toBeUndefined(); expect(current?.microvmId).toBeUndefined();
    if (boundary === 'launch') expect(current?.launchingAt).toBeUndefined();
    expect((await s.workers.get(55, 'test-worker'))?.active).toBeUndefined();
  });
  it('atomically records the job, summary and queue entry and retains unresolved native evidence', async () => {
    const { store, table } = await seeded();
    const job: Job = { jobId: 'job_native00000001', tokenHash: 'hash-only', installationId: 55, repository: 'acme/web', repositoryId: 9,
      configVersion: 1, deliveryId: 'd-native', eventName: 'issues', status: 'launched', createdAt: '2026-11-23T00:00:00Z', expiresAt: DEADLINE,
      native: { workerId: 'test-worker', notBefore: 1234, retry: true } };
    table.items.set('NATIVE#55#test-worker|MODE', { pk: 'NATIVE#55#test-worker', sk: 'MODE', enabled: true });
    await store.putJob(job);
    expect(await store.getJob(job.jobId)).toMatchObject({ native: job.native });
    expect(table.items.get('NATIVE#55#test-worker|QUEUE#job_native00000001')).toMatchObject({ jobId: job.jobId });
    expect(table.items.get('JOB#job_native00000001|META')!.ttl).toBeGreaterThan(250_000_000_000);
    expect(await store.getJobSummary(55, job.jobId)).not.toHaveProperty('tokenHash');
    await expect(store.putJob({ ...job, native: { workerId: 'different-worker' } })).rejects.toThrow();
    expect(table.items.has('NATIVE#55#different-worker|QUEUE#job_native00000001')).toBe(false);
  });
});

describe('dynamo store: uninstall', () => {
  it('marks the tenant and gives every row in its partition the TTL', async () => {
    const { store, table, memberTtls } = await seeded();
    expect(await store.markUninstalled(55, DEADLINE)).toBe('marked');
    expect(table.items.get('TENANT#55|META')).toMatchObject({ status: 'disabled', disabledReason: 'uninstalled', deleteAfter: DEADLINE, ttl: TTL });
    expect(memberTtls()).toEqual([TTL, TTL]);
  });

  it('a sweep cut short is completed by the next delivery, with the first deadline', async () => {
    const { store, table, memberTtls } = await seeded();
    // The first member write fails (a throttle, a timeout): the tenant is marked, the sweep is not done.
    table.fail((name, input) => name === 'UpdateCommand' && String((input.Key as Item).sk).startsWith('MEMBER#'));
    await expect(store.markUninstalled(55, DEADLINE)).rejects.toThrow(/injected failure/);
    expect(table.items.get('TENANT#55|META')?.disabledReason).toBe('uninstalled');
    expect(memberTtls()).toEqual([undefined, undefined]);

    // GitHub redelivers the delete later; its own deadline would be later, the stored one wins.
    table.fail(null);
    expect(await store.markUninstalled(55, DEADLINE + 3 * 24 * 60 * 60 * 1000)).toBe('already');
    expect(memberTtls()).toEqual([TTL, TTL]);
    expect(table.items.get('TENANT#55|META')).toMatchObject({ deleteAfter: DEADLINE, ttl: TTL });
  });

  it('a partial sweep resumes where it left off', async () => {
    const { store, table, memberTtls } = await seeded();
    let writes = 0;
    table.fail((name, input) => name === 'UpdateCommand' && String((input.Key as Item).sk).startsWith('MEMBER#') && ++writes === 2);
    await expect(store.markUninstalled(55, DEADLINE)).rejects.toThrow();
    expect(memberTtls().filter((t) => t === TTL)).toHaveLength(1);
    table.fail(null);
    await store.markUninstalled(55, DEADLINE);
    expect(memberTtls()).toEqual([TTL, TTL]);
  });

  it('records a tombstone for a tenant it does not know, which no member can join', async () => {
    const { store, table } = await seeded();
    expect(await store.markUninstalled(66, DEADLINE, { id: 7, login: 'late', type: 'User' })).toBe('tombstone');
    expect(table.items.get('TENANT#66|META')).toMatchObject({ disabledReason: 'uninstalled', deleteAfter: DEADLINE, ttl: TTL, accountLogin: 'late' });
    const late = { ...tenant, installationId: 66 };
    expect(await store.putTenantWithMember(late, { ...member('sub-c'), installationId: 66 })).toBe('uninstalled');
    expect(table.items.get('TENANT#66|META')?.status).toBe('disabled');
    expect(table.items.has('TENANT#66|MEMBER#sub-c')).toBe(false);
  });

  it('finds a member an eventually consistent query would still miss', async () => {
    const { store, table, memberTtls } = await seeded();
    table.hideFromEventual('TENANT#55|MEMBER#sub-b'); // committed just before the uninstall
    expect(await store.markUninstalled(55, DEADLINE)).toBe('marked');
    expect(memberTtls()).toEqual([TTL, TTL]);
  });

  it('reads the stored deadline strongly on a replay', async () => {
    const { store, table, memberTtls } = await seeded();
    table.fail((name, input) => name === 'UpdateCommand' && String((input.Key as Item).sk).startsWith('MEMBER#'));
    await expect(store.markUninstalled(55, DEADLINE)).rejects.toThrow();
    table.fail(null);
    table.hideFromEventual('TENANT#55|META'); // a stale read would not see the uninstall yet
    expect(await store.markUninstalled(55, DEADLINE + 1000)).toBe('already');
    expect(memberTtls()).toEqual([TTL, TTL]);
  });

  it('adds no member to an uninstalled tenant, so none escapes the TTL', async () => {
    const { store, table } = await seeded();
    await store.markUninstalled(55, DEADLINE);
    expect(await store.putTenantWithMember(tenant, member('sub-c'))).toBe('uninstalled');
    expect(table.items.has('TENANT#55|MEMBER#sub-c')).toBe(false);
  });

  it('suspend and unsuspend never overwrite an uninstall', async () => {
    const { store, table } = await seeded();
    await store.markUninstalled(55, DEADLINE);
    expect(await store.setSuspended(55, true)).toBe('uninstalled');
    expect(await store.setSuspended(55, false)).toBe('uninstalled');
    expect(table.items.get('TENANT#55|META')).toMatchObject({ disabledReason: 'uninstalled', deleteAfter: DEADLINE });
  });
});

describe('dynamo store: identities and offers', () => {
  it('links one identity per user and removes the offer on unlink', async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    const link = { githubUserId: 7, githubLogin: 'pat', linkedAt: 'now' };
    expect(await store.link('sub-a', link)).toBe('linked');
    expect(await store.link('sub-b', link)).toBe('taken');
    expect(await store.link('sub-a', { ...link, githubUserId: 8 })).toBe('relink');
    await store.putOffer({ sub: 'sub-a', githubUserId: 7, githubLogin: 'pat', installations: [], expiresAt: DEADLINE });
    expect(await store.getOffer('sub-a')).toMatchObject({ githubUserId: 7 });
    await store.unlink('sub-a');
    expect(await store.getLink('sub-a')).toBeNull();
    expect(await store.getOffer('sub-a')).toBeNull();
    expect(await store.link('sub-b', link)).toBe('linked');
  });

  it('keeps the GitHub identity on memberships and lists them by user', async () => {
    const { store } = await seeded();
    expect(await store.listMemberships('sub-a')).toEqual([member('sub-a')]);
  });
});

describe('dynamo store: config versions and agent keys', () => {
  const meta = { sha256: 'abc', files: ['config.yaml'], publishedBy: 'admin', publishedAt: '2026-11-19T00:00:00.000Z' };

  it('allocates versions that only grow, and activates only a ready one', async () => {
    const { store, table } = await seeded();
    expect(await store.createConfigVersion(55, meta)).toBe(1);
    expect(await store.createConfigVersion(55, meta)).toBe(2);
    expect(table.items.has('TENANT#55|CONFIG#0000000002')).toBe(true);
    expect(await store.activateConfig(55, 2)).toBe('not_ready');
    await store.markConfigReady(55, 2);
    expect(await store.activateConfig(55, 2)).toBe('activated');
    expect((await store.getTenant(55))?.activeConfigVersion).toBe(2);
    expect((await store.listConfigVersions(55)).map((v) => [v.version, v.status])).toEqual([
      [1, 'pending'],
      [2, 'ready'],
    ]);
  });

  it('takes the next number when a concurrent publish claimed this one', async () => {
    const { store, table } = await seeded();
    await store.createConfigVersion(55, meta);
    // A concurrent publish claims 2 between this one's read and its claim: the claim fails, and 3 wins.
    let raced = false;
    table.fail((name) => {
      if (name === 'TransactWriteCommand' && !raced) {
        raced = true;
        table.items.set('TENANT#55|CONFIG#0000000002', { pk: 'TENANT#55', sk: 'CONFIG#0000000002', version: 2, status: 'pending' });
      }
      return false;
    });
    expect(await store.createConfigVersion(55, meta)).toBe(3);
    expect(raced).toBe(true);
  });

  it('neither allocates nor activates for an uninstalled tenant, and the version keeps the TTL sweep', async () => {
    const { store, table } = await seeded();
    const v = await store.createConfigVersion(55, meta);
    await store.markConfigReady(55, v as number);
    await store.markUninstalled(55, DEADLINE);
    expect(table.items.get('TENANT#55|CONFIG#0000000001')?.ttl).toBe(TTL);
    expect(await store.createConfigVersion(55, meta)).toBe('uninstalled');
    expect(await store.activateConfig(55, 1)).toBe('uninstalled');
    expect(await store.createConfigVersion(77, meta)).toBe('no_tenant');
  });

  it("keeps the first job's time once set, and the tenant's put does not erase it", async () => {
    const { store } = await seeded();
    await store.markFirstJob(55, '2026-11-20T10:00:00.000Z');
    await store.markFirstJob(55, '2026-11-21T10:00:00.000Z');
    await store.putTenantWithMember(tenant, member('sub-c'));
    expect((await store.getTenant(55))?.firstJobAt).toBe('2026-11-20T10:00:00.000Z');
    await store.markFirstJob(77, '2026-11-21T10:00:00.000Z');
    expect(await store.getTenant(77)).toBeNull();
  });

  it('records that an agent key is set, never its value', async () => {
    const { store } = await seeded();
    await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't2', updatedBy: 'admin' });
    await store.putAgentKeyMeta(55, { name: 'ANTHROPIC_API_KEY', updatedAt: 't1', updatedBy: 'admin' });
    expect(await store.listAgentKeyMeta(55)).toEqual([
      { name: 'ANTHROPIC_API_KEY', updatedAt: 't1', updatedBy: 'admin' },
      { name: 'CODEX_API_KEY', updatedAt: 't2', updatedBy: 'admin' },
    ]);
  });

  it('writes and deletes a key row only while it is the value the caller read', async () => {
    const { store } = await seeded();
    const legacy = { name: 'ANTHROPIC_API_KEY', updatedAt: 't1', updatedBy: 'admin' };
    const v1 = { name: 'ANTHROPIC_API_KEY', updatedAt: 't2', updatedBy: 'admin', credentialId: 'c1' };
    const v2 = { ...v1, updatedAt: 't3', credentialId: 'c2' };
    // A first save expects no row; a second one with the same expectation is refused.
    expect(await store.putAgentKeyMeta(55, legacy, null)).toBe('stored');
    expect(await store.putAgentKeyMeta(55, v1, null)).toBe('conflict');
    expect(await store.getAgentKeyMeta(55, 'ANTHROPIC_API_KEY')).toEqual(legacy);
    // A row from before secrets per value is matched by when it was saved.
    expect(await store.putAgentKeyMeta(55, v1, { ...legacy, updatedAt: 't0' })).toBe('conflict');
    expect(await store.putAgentKeyMeta(55, v1, legacy)).toBe('stored');
    // Then by its secret.
    expect(await store.putAgentKeyMeta(55, v2, legacy)).toBe('conflict');
    expect(await store.deleteAgentKeyMeta(55, 'ANTHROPIC_API_KEY', legacy)).toBe('rotated');
    expect(await store.putAgentKeyMeta(55, v2, v1)).toBe('stored');
    expect(await store.deleteAgentKeyMeta(55, 'ANTHROPIC_API_KEY', v1)).toBe('rotated');
    expect(await store.getAgentKeyMeta(55, 'ANTHROPIC_API_KEY')).toEqual(v2);
    expect(await store.deleteAgentKeyMeta(55, 'ANTHROPIC_API_KEY', v2)).toBe('deleted');
    expect(await store.listAgentKeyMeta(55)).toEqual([]);
    expect(await store.getAgentKeyMeta(55, 'ANTHROPIC_API_KEY')).toBeNull();
    expect(await store.deleteAgentKeyMeta(55, 'ANTHROPIC_API_KEY', v2)).toBe('absent');
  });
});

describe('dynamo store: review fixes on #78', () => {
  const meta = { sha256: 'abc', files: ['config.yaml'], publishedBy: 'admin', publishedAt: 't' };

  it('never activates an older version after a newer one (superseded)', async () => {
    const { store } = await seeded();
    const v1 = (await store.createConfigVersion(55, meta)) as number;
    const v2 = (await store.createConfigVersion(55, meta)) as number;
    await store.markConfigReady(55, v2);
    expect(await store.activateConfig(55, v2)).toBe('activated');
    await store.markConfigReady(55, v1);
    expect(await store.activateConfig(55, v1)).toBe('superseded');
    expect((await store.getTenant(55))?.activeConfigVersion).toBe(v2);
    expect(await store.activateConfig(55, v2)).toBe('superseded');
  });

  it('two editors who saw the same active version: only the first activation wins (#83 review)', async () => {
    const { store } = await seeded();
    // Both checked against "nothing active"; the second allocated a later number.
    const a = (await store.createConfigVersion(55, meta)) as number;
    const b = (await store.createConfigVersion(55, meta)) as number;
    await store.markConfigReady(55, a);
    await store.markConfigReady(55, b);
    expect(await store.activateConfig(55, a, { expectedActive: null })).toBe('activated');
    // Without the guard, b (> a) would be accepted and overwrite a's edit.
    expect(await store.activateConfig(55, b, { expectedActive: null })).toBe('changed');
    expect((await store.getTenant(55))?.activeConfigVersion).toBe(a);
    // Checked against a: accepted.
    const c = (await store.createConfigVersion(55, meta)) as number;
    await store.markConfigReady(55, c);
    expect(await store.activateConfig(55, c, { expectedActive: a })).toBe('activated');
    expect(await store.activateConfig(55, b, { expectedActive: a })).toBe('superseded');
  });

  it('writes telemetry settings only over the version that was read, and not after the uninstall', async () => {
    const { store } = await seeded();
    const settings = { provider: 'honeycomb' as const, enabled: true, region: 'us' as const, serviceName: 'updraft', captureContent: false, updatedAt: 't', updatedBy: 'a' };
    expect(await store.getTelemetry(55)).toBeNull();
    expect(await store.putTelemetry(55, settings, 0)).toBe('stored');
    expect(await store.putTelemetry(55, { ...settings, captureContent: true }, 0)).toBe('conflict');
    expect(await store.getTelemetry(55)).toMatchObject({ version: 1, captureContent: false });
    expect(await store.putTelemetry(55, { ...settings, captureContent: true }, 1)).toBe('stored');
    expect(await store.getTelemetry(55)).toMatchObject({ version: 2, captureContent: true });
    await store.recordTelemetryExport(55, { at: 't', jobId: 'job_1', spans: 3, exported: 3, failed: 0 });
    expect((await store.getTelemetry(55))?.lastExport).toMatchObject({ jobId: 'job_1', exported: 3 });
    // A custom destination and its link templates come back as written.
    const otlp = { ...settings, provider: 'otlp' as const, otlp: { endpoint: 'https://otlp.example.com', header: 'authorization' }, links: { trace: 'https://ui.example.com/{trace_id}' } };
    expect(await store.putTelemetry(55, otlp, 2)).toBe('stored');
    expect(await store.getTelemetry(55)).toMatchObject({ provider: 'otlp', otlp: otlp.otlp, links: otlp.links });
    await store.putTelemetry(55, settings, 3);
    await store.markUninstalled(55, DEADLINE);
    expect(await store.putTelemetry(55, settings, 2)).toBe('uninstalled');
  });

  it('writes package registry hosts only over the version that was read, per tenant, and not after the uninstall (#157)', async () => {
    const { store, table } = await seeded();
    const policy = { hosts: ['npm.pkg.github.com'], updatedAt: 't', updatedBy: 'pat' };
    expect(await store.getRegistryPolicy(55)).toBeNull();
    expect(await store.putRegistryPolicy(55, policy, 0)).toBe('stored');
    expect(await store.putRegistryPolicy(55, { ...policy, hosts: ['acme.jfrog.io'] }, 0)).toBe('conflict');
    expect(await store.getRegistryPolicy(55)).toEqual({ ...policy, version: 1 });
    expect(table.items.get('TENANT#55|EGRESS')).toMatchObject({ hosts: ['npm.pkg.github.com'], version: 1 });
    expect(await store.putRegistryPolicy(77, policy, 0)).toBe('uninstalled'); // no such tenant
    // A value that is not a list comes back as one that cannot validate, not as an empty list.
    table.items.set('TENANT#55|EGRESS', { pk: 'TENANT#55', sk: 'EGRESS', hosts: 'npm.pkg.github.com', version: 1 });
    const stale = await store.getRegistryPolicy(55);
    expect(stale?.hosts).toEqual([null]);
    expect(effectiveRegistryHosts(stale)).toEqual({ hosts: [], problem: 'invalid-stored-policy' });
    await store.markUninstalled(55, DEADLINE);
    expect(table.items.get('TENANT#55|EGRESS')?.ttl).toBe(TTL);
    expect(await store.putRegistryPolicy(55, policy, 1)).toBe('uninstalled');
  });

  it('refuses key metadata once the tenant is uninstalled', async () => {
    const { store, table } = await seeded();
    expect(await store.putAgentKeyMeta(55, { name: 'ANTHROPIC_API_KEY', updatedAt: 't', updatedBy: 'a' })).toBe('stored');
    await store.markUninstalled(55, DEADLINE);
    expect(table.items.get('TENANT#55|KEY#ANTHROPIC_API_KEY')?.ttl).toBe(TTL);
    expect(await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'a' })).toBe('uninstalled');
    expect(table.items.has('TENANT#55|KEY#CODEX_API_KEY')).toBe(false);
    expect(await store.putAgentKeyMeta(77, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'a' })).toBe('uninstalled');
  });

  it('records a cleanup entry for every uninstall (marked, repeated, tombstone), without a TTL, due at the deadline', async () => {
    const { store, table } = await seeded();
    await store.markUninstalled(55, DEADLINE);
    await store.markUninstalled(55, DEADLINE + 5000); // repeated: the first deadline
    await store.markUninstalled(66, DEADLINE + 10_000, { id: 1, login: 'x', type: 'User' }); // tombstone
    const entries = [...table.items.values()].filter((i) => i.pk === 'CLEANUP');
    expect(entries.map((e) => [e.installationId, e.deleteAfter, e.ttl])).toEqual([
      [55, DEADLINE, undefined],
      [66, DEADLINE + 10_000, undefined],
    ]);
    expect(await store.listDueCleanups(DEADLINE - 1)).toEqual([]);
    expect(await store.listDueCleanups(DEADLINE)).toEqual([{ installationId: 55, deleteAfter: DEADLINE }]);
    await store.completeCleanup({ installationId: 55, deleteAfter: DEADLINE });
    expect(await store.listDueCleanups(DEADLINE + 10_000)).toEqual([{ installationId: 66, deleteAfter: DEADLINE + 10_000 }]);
  });
});

describe('dynamo store: the uninstall and its cleanup entry are one transaction', () => {
  it('a sweep that fails part-way still leaves a due cleanup entry (the review case)', async () => {
    const { store, table } = await seeded();
    table.fail((name, input) => name === 'UpdateCommand' && String((input.Key as Item).sk).startsWith('MEMBER#'));
    await expect(store.markUninstalled(55, DEADLINE)).rejects.toThrow(/injected failure/);
    table.fail(null);
    expect(table.items.get('TENANT#55|META')?.disabledReason).toBe('uninstalled');
    expect(await store.listDueCleanups(DEADLINE)).toEqual([{ installationId: 55, deleteAfter: DEADLINE }]);
  });

  it('a failed transaction changes nothing, so the uninstall is never half-recorded', async () => {
    const { store, table } = await seeded();
    table.fail((name) => name === 'TransactWriteCommand');
    await expect(store.markUninstalled(55, DEADLINE)).rejects.toThrow(/injected failure/);
    await expect(store.markUninstalled(66, DEADLINE)).rejects.toThrow(/injected failure/); // the tombstone too
    table.fail(null);
    expect(table.items.get('TENANT#55|META')?.disabledReason).toBeUndefined();
    expect(table.items.has('TENANT#66|META')).toBe(false);
    expect(await store.listDueCleanups(DEADLINE)).toEqual([]);
  });

  it('purges every row of the partition, including one the sweep never reached', async () => {
    const { store, table } = await seeded();
    table.fail((name, input) => name === 'UpdateCommand' && String((input.Key as Item).sk).startsWith('MEMBER#'));
    await store.markUninstalled(55, DEADLINE).catch(() => {});
    table.fail(null);
    expect(table.items.get('TENANT#55|MEMBER#sub-a')?.ttl).toBeUndefined();
    await store.purgeTenantPartition(55);
    expect([...table.items.keys()].filter((k) => k.startsWith('TENANT#55|'))).toEqual([]);
    await store.purgeTenantPartition(55); // again: nothing to do
    expect(await store.listDueCleanups(DEADLINE)).toEqual([{ installationId: 55, deleteAfter: DEADLINE }]);
  });
});

describe('dynamo store: the admin view', () => {
  const LATER = Date.now() + 3_600_000;
  it("an admin's disable outlasts GitHub's suspend and unsuspend; enabling follows GitHub's state", async () => {
    const { store, table } = await seeded();
    expect(await store.setAdminDisabled(55, { by: 'admin:ops', reason: 'abuse' })).toBe('updated');
    expect(await store.getTenant(55)).toMatchObject({ status: 'disabled', disabledReason: 'admin', adminDisabled: { by: 'admin:ops', reason: 'abuse' } });
    // The item keeps GitHub's reason only: none here.
    expect(table.items.get('TENANT#55|META')?.disabledReason).toBeUndefined();

    expect(await store.setSuspended(55, true)).toBe('updated');
    expect(await store.getTenant(55)).toMatchObject({ status: 'disabled', disabledReason: 'suspended' });
    expect(await store.setSuspended(55, false)).toBe('updated');
    expect(await store.getTenant(55)).toMatchObject({ status: 'disabled', disabledReason: 'admin' });

    expect(await store.setAdminDisabled(55, null)).toBe('updated');
    expect(await store.getTenant(55)).toMatchObject({ status: 'active' });
    expect((await store.getTenant(55))?.adminDisabled).toBeUndefined();

    // Enabled while suspended on GitHub: still suspended.
    await store.setAdminDisabled(55, { by: 'admin:ops' });
    await store.setSuspended(55, true);
    expect(await store.setAdminDisabled(55, null)).toBe('updated');
    expect(await store.getTenant(55)).toMatchObject({ status: 'disabled', disabledReason: 'suspended' });

    // Never over an uninstall, and nothing for a tenant that does not exist.
    await store.markUninstalled(55, DEADLINE);
    expect(await store.setAdminDisabled(55, { by: 'admin:ops' })).toBe('uninstalled');
    expect(await store.setAdminDisabled(56, { by: 'admin:ops' })).toBe('no_tenant');
  });

  // Runs `before` just before the nth update of the tenant's record, and `after` just after the
  // nth read of it: writes that commit in between this call's own reads and writes.
  function racing(table: ReturnType<typeof fakeTable>, hooks: { beforeUpdate?: [number, () => void]; afterGet?: [number, () => void] }) {
    let updates = 0;
    let gets = 0;
    const client = {
      async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
        const key = command.input.Key as { pk?: unknown; sk?: unknown } | undefined;
        const tenant = key?.pk === 'TENANT#55' && key?.sk === 'META';
        if (tenant && command.constructor.name === 'UpdateCommand' && ++updates === hooks.beforeUpdate?.[0]) hooks.beforeUpdate[1]();
        const out = await (table.client as unknown as { send: (c: unknown) => Promise<unknown> }).send(command);
        if (tenant && command.constructor.name === 'GetCommand' && ++gets === hooks.afterGet?.[0]) hooks.afterGet[1]();
        return out;
      },
    };
    return createDynamoStore('T', client as unknown as DynamoDBDocumentClient);
  }

  it('an unsuspend never clears an uninstall that commits after it read the tenant', async () => {
    const { table, store } = await seeded();
    await store.setSuspended(55, true);
    const patch = (fields: Record<string, unknown>) => table.items.set('TENANT#55|META', { ...table.items.get('TENANT#55|META')!, ...fields });
    const raced = racing(table, {
      // An admin disables it between its two writes, so both miss...
      beforeUpdate: [2, () => patch({ adminDisabledAt: '2026-11-20T00:00:00.000Z', adminDisabledBy: 'admin:x' })],
      // ...and it reads the tenant (admin-disabled, not uninstalled) just before the uninstall commits.
      afterGet: [1, () => patch({ disabledReason: 'uninstalled', status: 'disabled', deleteAfter: DEADLINE })],
    });
    expect(await raced.setSuspended(55, false)).toBe('uninstalled');
    expect(table.items.get('TENANT#55|META')).toMatchObject({ status: 'disabled', disabledReason: 'uninstalled' });
  });

  it('an admin enable looks again when GitHub unsuspends while it looks', async () => {
    const { table, store } = await seeded();
    await store.setSuspended(55, true);
    await store.setAdminDisabled(55, { by: 'admin:x' });
    // Its first write (active) misses for the suspend; GitHub unsuspends before its second.
    const raced = racing(table, {
      beforeUpdate: [
        2,
        () => {
          const item = { ...table.items.get('TENANT#55|META')! };
          delete item.disabledReason;
          table.items.set('TENANT#55|META', item);
        },
      ],
    });
    expect(await raced.setAdminDisabled(55, null)).toBe('updated');
    const t = await store.getTenant(55);
    expect(t).toMatchObject({ status: 'active' });
    expect(t?.adminDisabled).toBeUndefined();
    expect(t?.disabledReason).toBeUndefined();
  });

  it('lists every tenant, and keeps a summary of each job with its first outcome', async () => {
    const { store, table } = await seeded();
    await store.putTenantWithMember({ ...tenant, installationId: 66, accountLogin: 'zeta' }, { ...member('sub-a'), installationId: 66 });
    expect((await store.listTenants()).map((t) => t.installationId).sort()).toEqual([55, 66]);

    const job: Job = {
      jobId: 'job_first0001',
      tokenHash: 'ab',
      installationId: 55,
      repository: 'acme/web',
      repositoryId: 99,
      configVersion: 1,
      deliveryId: 'd-1',
      eventName: 'issues',
      status: 'launched',
      createdAt: '2026-11-20T12:00:00.000Z',
      expiresAt: LATER,
      issue: 12,
      label: 'updraft',
    };
    await store.putJob(job);
    await store.putJob({ ...job, jobId: 'job_second001', deliveryId: 'd-2', createdAt: '2026-11-20T13:00:00.000Z' });
    expect(await store.finishJob('job_first0001', 'timed_out')).toBe('timed_out');
    // A repeated finish changes neither the summary nor the count.
    await store.finishJob('job_first0001', 'succeeded');
    expect((await store.listRecentJobs(55, 10)).map((j) => [j.jobId, j.status, j.outcome ?? null])).toEqual([
      ['job_second001', 'launched', null],
      ['job_first0001', 'finished', 'timed_out'],
    ]);
    expect((await store.listRecentJobs(55, 1)).map((j) => j.jobId)).toEqual(['job_second001']);
    expect((await store.getUsage(55, '2026-11-20', '2026-11')).failedThisMonth).toBe(1);
    // A clean success is not a failure.
    await store.finishJob('job_second001', 'succeeded');
    expect(table.items.get('TENANT#55|USAGE#MONTH#2026-11')?.failed).toBe(1);
  });
});

describe('dynamo store: delivery claims and finished jobs (review fixes on #80)', () => {
  it('atomically audits operator intent and fences the job and workflow, preserving first actor and finish', async () => {
    const table = fakeTable(); const store = createDynamoStore('T', table.client);
    const job: Job = { jobId: 'job_stop0001', installationId: 55, repository: 'acme/web', repositoryId: 9, issue: 12,
      tokenHash: 'hash', configVersion: 1, deliveryId: 'd-stop', eventName: 'issues', status: 'launched', createdAt: new Date().toISOString(), expiresAt: Date.now() + 3600000 };
    await store.putJob(job);
    const audit = { requestedAt: Date.now(), by: 'pat', reason: 'stop' };
    await store.requestJobStop(job, audit, [12, 12, 13]);
    await store.requestJobStop(job, { ...audit, by: 'other' }, [12]);
    expect((await store.getJob(job.jobId))?.stop).toEqual(audit);
    expect((await store.getJobSummary(55, job.jobId))?.stop).toEqual(audit);
    expect(await store.getWorkflowPause(55, 9, 13)).toMatchObject({ jobId: job.jobId });
    expect(await store.getWorkflowPause(66, 9, 13)).toBeNull();
    await store.recordJobStop(job, { error: 'AWS failed' });
    await store.finishJob(job.jobId, 'succeeded');
    await store.recordJobStop(job, { confirmedAt: audit.requestedAt + 1, error: '' });
    await store.recordJobStop(job, { confirmedAt: audit.requestedAt + 2 });
    expect((await store.getJobSummary(55, job.jobId))?.stop).toEqual({ ...audit, confirmedAt: audit.requestedAt + 1, error: '' });
    expect((await store.getJob(job.jobId))?.outcome).toBe('succeeded');
    expect(await store.resumeWorkflowPause(55, 9, { jobId: job.jobId, at: audit.requestedAt }, [12, 13], 'pat', audit.requestedAt + 10)).toBe(true);
    expect(await store.getWorkflowPause(55, 9, 13)).toBeNull();
    expect((await store.getJob(job.jobId))?.stop?.resumedBy).toBe('pat');
    const completed = { ...job, jobId: 'job_finished01', deliveryId: 'd-finished' };
    await store.putJob(completed); await store.finishJob(completed.jobId, 'succeeded');
    await store.requestJobStop(completed, { ...audit, executionMicrovmId: 'mvm-retiring' }, [12]);
    expect(await store.getJob(completed.jobId)).toMatchObject({ status: 'finished', outcome: 'succeeded', stop: { executionMicrovmId: 'mvm-retiring' } });
    await store.recordJobStop(completed, { executionMicrovmId: 'mvm-retiring' });
    expect((await store.getJobSummary(55, completed.jobId))?.stop?.executionMicrovmId).toBe('mvm-retiring');
  });

  it('keeps a running job\'s activity and its stall, and changes neither once it finished', async () => {
    const table = fakeTable(); const store = createDynamoStore('T', table.client);
    const job: Job = { jobId: 'job_activity01', installationId: 55, repositoryId: 9, repository: 'acme/web', issue: 12, tokenHash: 'hash', configVersion: 1,
      deliveryId: 'd-activity', eventName: 'issues', status: 'launched', createdAt: new Date().toISOString(), expiresAt: Date.now() + 3600000 };
    await store.putJob(job);
    const activity = { reportedAt: 2000, lastActivityAt: 1000, phase: 'agent' as const, step: 'review' as const, agent: 'codex' };
    await store.recordJobActivity(job.jobId, activity);
    // Only on the report that was judged: a later one, even with the same age, keeps the job going.
    expect(await store.markStalled(job.jobId, { ...activity, reportedAt: 1500 }, 2500)).toBe(false);
    expect((await store.getJob(job.jobId))?.stopRequestedAt).toBeUndefined();
    expect(await store.markStalled(job.jobId, activity, 3000)).toBe(true);
    expect(await store.markStalled(job.jobId, activity, 4000)).toBe(false);
    expect(await store.getJob(job.jobId)).toMatchObject({ activity, stalledAt: 3000, stopRequestedAt: 3000 });
    await store.finishJob(job.jobId, 'stalled');
    await store.recordJobActivity(job.jobId, { ...activity, reportedAt: 9000 });
    expect((await store.getJob(job.jobId))?.activity).toEqual(activity);
    await store.recordJobActivity('job_unknown01', activity);
    expect(await store.getJob('job_unknown01')).toBeNull();
  });

  it('holds a GitHub command\'s pause on every subject or none, and claims each command once (#135)', async () => {
    const table = fakeTable(); const store = createDynamoStore('T', table.client);
    const pause = { jobId: 'control-77', at: 1000, by: 'github:pat', confirmedAt: 1000, repository: 'acme/web', issue: 12, control: { kind: 'pause' as const, source: '77' } };
    expect(await store.pauseWorkflowSubjects(55, 9, pause, [12, 40])).toBe('paused');
    expect(await store.getWorkflowPause(55, 9, 40)).toEqual({ ...pause, subjects: [12, 40] });
    expect(await store.pauseWorkflowSubjects(55, 9, { ...pause, jobId: 'control-78', at: 2000 }, [40, 41])).toBe('held');
    expect(await store.getWorkflowPause(55, 9, 41)).toBeNull();
    // A cancel takes the pause over, on every subject or none, under a new identity, and extends it.
    const next = { ...pause, at: 1500, control: { kind: 'cancel' as const, source: '77', stopped: ['job_a'] }, subjects: [12, 40, 41] };
    expect(await store.takeOverPause(55, 9, { jobId: 'control-other', at: 1000 }, next, [12, 40], [41])).toBe(false);
    expect((await store.getWorkflowPause(55, 9, 12))?.control?.kind).toBe('pause');
    expect(await store.getWorkflowPause(55, 9, 41)).toBeNull();
    // A confirmation it did not read fails it rather than being overwritten.
    expect(await store.takeOverPause(55, 9, { ...pause, confirmedAt: undefined }, next, [12, 40], [41])).toBe(false);
    expect(await store.takeOverPause(55, 9, pause, next, [12, 40], [41])).toBe(true);
    expect(await store.getWorkflowPause(55, 9, 41)).toMatchObject({ at: 1500, control: { kind: 'cancel', source: '77', stopped: ['job_a'] } });
    // A resume decided against the earlier pause no longer lifts it.
    expect(await store.resumeWorkflowPause(55, 9, pause, [12, 40], 'github:pat', 2500)).toBe(false);
    expect(await store.getWorkflowPause(55, 9, 12)).toMatchObject({ at: 1500 });
    expect(await store.resumeWorkflowPause(55, 9, next, [12, 40, 41], 'github:olive', 3000)).toBe(true);
    expect(await store.getWorkflowPause(55, 9, 12)).toBeNull();

    const record = { installationId: 55, repositoryId: 9, repository: 'acme/web', commentId: 77, deliveryId: 'd-77', actor: 'pat', command: 'pause', issue: 12, receivedAt: '2026-11-25T00:00:00.000Z' };
    expect(await store.claimControlCommand(record)).toBe(true);
    expect(await store.claimControlCommand({ ...record, deliveryId: 'd-redelivered' })).toBe(false);
    await store.finishControlCommand(record, 'applied', 'Paused #12');
    expect(await store.getControlCommand(55, 9, 77)).toEqual({ ...record, outcome: 'applied', message: 'Paused #12' });
    expect(await store.getControlCommand(66, 9, 77)).toBeNull();
  });

  it('keeps a pause, and what resuming it needs, past the job\'s own records, and resumes exactly that pause', async () => {
    const table = fakeTable(); const store = createDynamoStore('T', table.client);
    const job: Job = { jobId: 'job_stop0002', installationId: 55, repository: 'acme/web', repositoryId: 9, issue: 12,
      tokenHash: 'hash', configVersion: 1, deliveryId: 'd-stop2', eventName: 'issues', status: 'launched', createdAt: new Date().toISOString(), expiresAt: Date.now() + 3600000 };
    await store.putJob(job);
    const stop = { requestedAt: Date.now(), by: 'pat', reason: 'off course' };
    await store.requestJobStop(job, stop, [12, 13]);
    // No TTL on the pause; it names every subject it holds.
    expect(table.items.get('TENANT#55|PAUSE#9#12')?.ttl).toBeUndefined();
    expect(await store.getWorkflowPause(55, 9, 13)).toEqual({ jobId: job.jobId, at: stop.requestedAt, by: 'pat', reason: 'off course', subjects: [12, 13], repository: 'acme/web', issue: 12, jobCreatedAt: job.createdAt });
    // Listed per subject, without PAUSELOG records.
    expect((await store.listWorkflowPauses(55, 10)).map((p) => [p.repositoryId, p.subject, p.jobId])).toEqual([[9, 12, job.jobId], [9, 13, job.jobId]]);
    await store.confirmWorkflowPause(job, [12, 13], stop.requestedAt + 5);
    await store.confirmWorkflowPause({ ...job, jobId: 'job_other0001' }, [12], stop.requestedAt + 9);
    expect((await store.getWorkflowPause(55, 9, 12))?.confirmedAt).toBe(stop.requestedAt + 5);

    // META expires first: its summary is still marked resumed, found through the pause.
    const summaryKey = [...table.items.keys()].find((k) => k.endsWith(`#${job.jobId}`))!;
    table.items.delete(`JOB#${job.jobId}|META`);
    const other = { ...job, jobId: 'job_stop0003', deliveryId: 'd-stop3', issue: 40 };
    await store.putJob(other); await store.requestJobStop(other, { ...stop, requestedAt: stop.requestedAt + 1 }, [40]);
    table.items.delete(`JOB#${other.jobId}|META`);
    expect(await store.resumeWorkflowPause(55, 9, (await store.getWorkflowPause(55, 9, 40))!, [40], 'sam', stop.requestedAt + 15)).toBe(true);
    expect((table.items.get([...table.items.keys()].find((k) => k.endsWith(`#${other.jobId}`))!)?.stop as { resumedBy?: string })?.resumedBy).toBe('sam');
    expect(table.items.has(`JOB#${other.jobId}|META`)).toBe(false);
    // Both of the job's records expire.
    table.items.delete(summaryKey);
    expect(await store.getJob(job.jobId)).toBeNull();
    expect(await store.getJobSummary(55, job.jobId)).toBeNull();

    // A resume of another pause changes nothing.
    expect(await store.resumeWorkflowPause(55, 9, { jobId: job.jobId, at: stop.requestedAt - 1 }, [12, 13], 'sam', stop.requestedAt + 20)).toBe(false);
    expect(await store.getWorkflowPause(55, 9, 12)).not.toBeNull();
    expect(await store.resumeWorkflowPause(55, 9, { jobId: job.jobId, at: stop.requestedAt }, [12, 13], 'sam', stop.requestedAt + 20)).toBe(true);
    expect(await store.getWorkflowPause(55, 9, 12)).toBeNull();
    expect(await store.getWorkflowPause(55, 9, 13)).toBeNull();
    expect(await store.getPauseResume(55, 9, { jobId: job.jobId, at: stop.requestedAt })).toEqual({ resumedAt: stop.requestedAt + 20, resumedBy: 'sam', subjects: [12, 13] });
    // No record was invented for the expired job.
    expect(table.items.has(`JOB#${job.jobId}|META`)).toBe(false);
    // Resuming again is harmless, and keeps the first audit.
    expect(await store.resumeWorkflowPause(55, 9, { jobId: job.jobId, at: stop.requestedAt }, [12, 13], 'lee', stop.requestedAt + 30)).toBe(true);
    expect((await store.getPauseResume(55, 9, { jobId: job.jobId, at: stop.requestedAt }))?.resumedBy).toBe('sam');
  });

  it('never lifts a newer pause that took one of the subjects', async () => {
    const table = fakeTable(); const store = createDynamoStore('T', table.client);
    const base = { installationId: 55, repository: 'acme/web', repositoryId: 9, issue: 12, tokenHash: 'hash', configVersion: 1, eventName: 'issues', status: 'launched' as const, createdAt: new Date().toISOString(), expiresAt: Date.now() + 3600000 };
    const first: Job = { ...base, jobId: 'job_first0002', deliveryId: 'd-a' };
    const newer: Job = { ...base, jobId: 'job_newer0002', deliveryId: 'd-b', pullRequest: 13 };
    await store.putJob(first); await store.putJob(newer);
    await store.requestJobStop(first, { requestedAt: 1000, by: 'pat', reason: 'x' }, [12, 13]);
    await store.requestJobStop(newer, { requestedAt: 2000, by: 'sam', reason: 'y' }, [13]);
    expect(await store.resumeWorkflowPause(55, 9, { jobId: first.jobId, at: 1000 }, [12, 13], 'pat', 3000)).toBe(false);
    expect(await store.getWorkflowPause(55, 9, 12)).toMatchObject({ jobId: first.jobId });
    expect(await store.getWorkflowPause(55, 9, 13)).toMatchObject({ jobId: newer.jobId });
    expect(await store.getPauseResume(55, 9, { jobId: first.jobId, at: 1000 })).toBeNull();
  });
  const LATER = Date.now() + 3_600_000;

  it('a console start is reserved by one request, taken by one delivery, and dropped only by its own request', async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    const now = Date.now();
    const start = { installationId: 55, repositoryId: 9, issue: 12, label: 'updraft', requestedBy: 'pat', requestId: 'r-pat', expiresAt: now + 60_000 };

    // Two overlapping starts: the second is refused, and cannot drop the first.
    expect(await store.putConsoleStart(start, now)).toBe(true);
    expect(await store.putConsoleStart({ ...start, requestedBy: 'sam', requestId: 'r-sam' }, now)).toBe(false);
    await store.dropConsoleStart(55, 9, 12, 'updraft', 'r-sam');
    expect(table.items.get('CONSOLESTART#55#9#12#updraft|PENDING')).toMatchObject({ requestedBy: 'pat', requestId: 'r-pat' });

    // Taken by one delivery, in one move; again by the same delivery (queued, parked, redelivered), never by another.
    expect(await store.takeConsoleStart(55, 9, 12, 'Updraft', 'd-1', now)).toEqual({ ...start, deliveryId: 'd-1' });
    expect(table.items.has('CONSOLESTART#55#9#12#updraft|PENDING')).toBe(false);
    expect(await store.takeConsoleStart(55, 9, 12, 'updraft', 'd-2', now)).toBeNull();
    expect(await store.takeConsoleStart(55, 9, 12, 'updraft', 'd-1', now + 120_000)).toMatchObject({ requestedBy: 'pat' });
    expect(await store.takeConsoleStart(55, 9, 13, 'updraft', 'd-1', now)).toBeNull(); // another issue's: not this delivery's

    // A late failure of the first request drops nothing: its start was taken, and a newer one is someone else's.
    expect(await store.putConsoleStart({ ...start, requestedBy: 'sam', requestId: 'r-sam' }, now)).toBe(true);
    await store.dropConsoleStart(55, 9, 12, 'updraft', 'r-pat');
    expect(table.items.get('CONSOLESTART#55#9#12#updraft|PENDING')).toMatchObject({ requestedBy: 'sam' });
    await store.dropConsoleStart(55, 9, 12, 'updraft', 'r-sam');
    expect(table.items.has('CONSOLESTART#55#9#12#updraft|PENDING')).toBe(false);

    // An expired pending start is taken by no one, and a new request may replace it.
    await store.putConsoleStart({ ...start, issue: 14 }, now);
    expect(await store.takeConsoleStart(55, 9, 14, 'updraft', 'd-3', now + 60_000)).toBeNull();
    expect(await store.putConsoleStart({ ...start, issue: 14, requestId: 'r-new', expiresAt: now + 180_000 }, now + 60_000)).toBe(true);
  });

  it('a claim is released only by the job holding it, and releasing again is harmless', async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    expect(await store.claimDelivery(55, 'd-1', LATER, 'job_first0001')).toBe(true);
    expect(await store.claimDelivery(55, 'd-1', LATER, 'job_second001')).toBe(false);
    expect(table.items.get('DELIVERY#55#d-1|CLAIM')?.jobId).toBe('job_first0001');

    // A late release from some other job (an earlier delivery's, delayed) leaves the claim alone.
    await store.releaseDelivery(55, 'd-1', 'job_second001');
    expect(table.items.has('DELIVERY#55#d-1|CLAIM')).toBe(true);

    await store.releaseDelivery(55, 'd-1', 'job_first0001');
    expect(table.items.has('DELIVERY#55#d-1|CLAIM')).toBe(false);
    await store.releaseDelivery(55, 'd-1', 'job_first0001'); // no claim: nothing happens

    // The redelivery's job claims it; the first job's repeated release cannot take it away.
    expect(await store.claimDelivery(55, 'd-1', LATER, 'job_second001')).toBe(true);
    await store.releaseDelivery(55, 'd-1', 'job_first0001');
    expect(table.items.get('DELIVERY#55#d-1|CLAIM')?.jobId).toBe('job_second001');
  });

  it('an expired claim counts as none', async () => {
    const store = createDynamoStore('T', fakeTable().client);
    expect(await store.claimDelivery(55, 'd-1', Date.now() - 5_000, 'job_first0001')).toBe(true);
    expect(await store.claimDelivery(55, 'd-1', LATER, 'job_second001')).toBe(true);
  });

  it("a started job holds its claim and slots for its lifetime, is charged once, and loses to another job's live claim or slot", async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    const SOON = Date.now() + 60_000;
    const MONTH = 'USAGE#MONTH#2026-11';
    const job = (jobId: string, deliveryId: string, extra: Partial<Job> = {}): Job => ({
      jobId,
      tokenHash: 'ab',
      installationId: 55,
      repository: 'acme/web',
      repositoryId: 99,
      configVersion: 1,
      deliveryId,
      eventName: 'issues',
      status: 'launched',
      createdAt: '2026-11-20T12:00:00.000Z',
      expiresAt: LATER,
      ...extra,
    });

    // Its own short claim and slots, held to the job's lifetime and charged its maximum duration.
    const first = job('job_first0001', 'd-1', { tenantSlot: 0, platformSlot: 3, reservedSeconds: 10800 });
    await store.putJob(first);
    expect(await store.claimDelivery(55, 'd-1', SOON, first.jobId)).toBe(true);
    expect(await store.reserveJob({ installationId: 55, jobId: first.jobId, holdUntil: SOON, day: '2026-11-20', month: '2026-11', quotas: { ...QUOTAS, platformConcurrentJobs: 1 } })).toMatchObject({ ok: true });
    table.items.set('PLATFORM#JOBS|SLOT#0003', { pk: 'PLATFORM#JOBS', sk: 'SLOT#0003', jobId: first.jobId, ttl: Math.ceil(SOON / 1000) });
    expect(await store.startJob(first, LATER)).toEqual({ result: 'started' });
    for (const k of ['DELIVERY#55#d-1|CLAIM', 'TENANT#55|SLOT#0000', 'PLATFORM#JOBS|SLOT#0003']) {
      expect(table.items.get(k)).toMatchObject({ jobId: first.jobId, ttl: Math.ceil(LATER / 1000) });
    }
    expect(table.items.get(`TENANT#55|${MONTH}`)?.seconds).toBe(10800);
    expect(typeof (await store.getJob(first.jobId))?.startedAt).toBe('number');
    expect(await store.claimDelivery(55, 'd-1', LATER, 'job_second001')).toBe(false);
    // The broker's snapshot of the telemetry destination it handed the job: set once, read back checked.
    const links = { provider: 'honeycomb' as const, region: 'us' as const, serviceName: 'updraft', team: { name: 'A', slug: 'team-a' } };
    const descriptor = { region: 'us' as const, secret: 'updraft/tenants/55/agent-keys/HONEYCOMB_API_KEY', serviceName: 'updraft', captureContent: false, secretVersion: 'v-a' };
    expect(await store.setJobTelemetrySnapshot(first.jobId, { descriptor, links })).toBe(true);
    expect(await store.setJobTelemetrySnapshot(first.jobId, { descriptor: { ...descriptor, secretVersion: 'v-b' }, links: { ...links, team: { name: 'B', slug: 'team-b' } } })).toBe(false);
    expect((await store.getJob(first.jobId))?.telemetrySnapshot).toEqual({ descriptor, links });
    // The retry a console request started for it, on its summary: set once.
    expect(await store.getJobRetryClaim(first)).toBeNull();
    expect(await store.reserveJobRetry(first, 'tok-a', 1000, 2000, 'job_child0000000001')).toBe(true);
    // Kept with the claim, to find the job again if its holder never says how the launch ended.
    expect(await store.getJobRetryClaim(first)).toEqual({ until: 2000, child: 'job_child0000000001' });
    // One request at a time while it is held; the one that holds it can give it back, and nobody else.
    expect(await store.reserveJobRetry(first, 'tok-b', 1500, 2500, 'job_child0000000001')).toBe(false);
    await store.releaseJobRetry(first, 'tok-b');
    expect(await store.reserveJobRetry(first, 'tok-b', 1500, 2500, 'job_child0000000001')).toBe(false);
    await store.releaseJobRetry(first, 'tok-a');
    expect(await store.reserveJobRetry(first, 'tok-b', 1500, 2500, 'job_child0000000001')).toBe(true);
    // A holder that died: its claim runs out, and the next request takes it. The late one cannot record.
    expect(await store.reserveJobRetry(first, 'tok-c', 3000, 4000, 'job_child0000000001')).toBe(true);
    expect(await store.markJobRetried(first, 'tok-b', 'job_new000009')).toBe(false);
    expect(await store.markJobRetried(first, 'tok-c', 'job_new000001')).toBe(true);
    expect(await store.markJobRetried(first, 'tok-c', 'job_new000002')).toBe(false);
    expect(await store.getJobRetryClaim(first)).toBeNull();
    // Settling a claim that ran out: the one observed (same child), and only past its time.
    const settled = { ...first, jobId: 'job_settle0000000001', deliveryId: 'd-settle' };
    await store.putJob(settled);
    expect(await store.reserveJobRetry(settled, 'tok-s', 1000, 2000, 'job_child0000000002')).toBe(true);
    expect(await store.settleJobRetry(settled, 'job_child0000000002', 2000)).toBe(false); // not run out yet
    expect(await store.settleJobRetry(settled, 'job_other00000000003', 2500)).toBe(false); // not the claim that was seen
    expect(await store.settleJobRetry(settled, 'job_child0000000002', 2500)).toBe(true);
    expect((await store.getJobSummary(55, settled.jobId))?.retriedAs).toBe('job_child0000000002');
    expect(await store.getJobRetryClaim(settled)).toBeNull();
    expect(await store.settleJobRetry(settled, 'job_child0000000002', 9000)).toBe(false); // once
    // Once a retry started a job, nobody reserves another.
    expect(await store.reserveJobRetry(first, 'tok-d', 9000, 9500, 'job_child0000000001')).toBe(false);
    expect((await store.getJobSummary(55, first.jobId))?.retriedAs).toBe('job_new000001');

    // A retried start: nothing more is charged.
    expect(await store.startJob(first, LATER)).toEqual({ result: 'already' });
    expect(table.items.get(`TENANT#55|${MONTH}`)?.seconds).toBe(10800);

    // A redelivery's job holds the claim: superseded, and nothing changed.
    const second = job('job_second001', 'd-2', { tenantSlot: 1, reservedSeconds: 600 });
    await store.putJob(second);
    expect(await store.claimDelivery(55, 'd-2', LATER, 'job_other0001')).toBe(true);
    expect(await store.startJob(second, LATER)).toEqual({ result: 'superseded' });
    expect(table.items.get(`TENANT#55|${MONTH}`)?.seconds).toBe(10800);
    expect((await store.getJob(second.jobId))?.startedAt).toBeUndefined();

    // Another job holds its slot (its own ran out and was taken): throttled.
    const third = job('job_third0001', 'd-3', { tenantSlot: 0 });
    await store.putJob(third);
    expect(await store.startJob(third, LATER)).toEqual({ result: 'throttled', limit: 'concurrent_jobs' });

    // A missing or expired claim is taken back.
    const fourth = job('job_fourth001', 'd-4');
    await store.putJob(fourth);
    expect(await store.claimDelivery(55, 'd-4', Date.now() - 5_000, fourth.jobId)).toBe(true);
    expect(await store.startJob(fourth, LATER)).toEqual({ result: 'started' });

    // The slots go only with their own job.
    await store.releaseJobSlots(third);
    expect(table.items.has('TENANT#55|SLOT#0000')).toBe(true);
    await store.releaseJobSlots(first);
    expect(table.items.has('TENANT#55|SLOT#0000')).toBe(false);
    expect(table.items.has('PLATFORM#JOBS|SLOT#0003')).toBe(false);
  });

  it('reserves a slot of the tenant and of the platform and counts the job, until a quota stops it', async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    const SOON = Date.now() + 60_000;
    const reserve = (installationId: number, jobId: string, quotas: Partial<typeof QUOTAS> = {}, holdUntil = SOON) =>
      store.reserveJob({ installationId, jobId, holdUntil, day: '2026-11-20', month: '2026-11', quotas: { ...QUOTAS, concurrentJobs: 1, jobsPerDay: 2, ...quotas } });

    const a = await reserve(55, 'job_a00000001');
    expect(a).toEqual({ ok: true, tenantSlot: 0, platformSlot: expect.any(Number) });
    expect(await store.getUsage(55, '2026-11-20', '2026-11')).toEqual({
      day: '2026-11-20',
      jobsToday: 1,
      month: '2026-11',
      jobsThisMonth: 1,
      microvmSecondsThisMonth: 0,
      throttledThisMonth: 0,
      failedThisMonth: 0,
    });
    // One at a time: a second is refused, and takes nothing.
    expect(await reserve(55, 'job_b00000001')).toEqual({ ok: false, limit: 'concurrent_jobs' });
    expect((await store.getUsage(55, '2026-11-20', '2026-11')).jobsToday).toBe(1);

    // A failed launch gives everything back, once: a repeat (a retry, a concurrent reclaim) gives nothing more.
    if (!a.ok) throw new Error('unreachable');
    const reservation = { installationId: 55, jobId: 'job_a00000001', tenantSlot: a.tenantSlot, platformSlot: a.platformSlot, day: '2026-11-20', month: '2026-11' };
    // Not in the phase asked for: nothing is touched, the slots included.
    expect(await store.cancelReservation(reservation, 'launching')).toBe('mismatch');
    expect((await store.getUsage(55, '2026-11-20', '2026-11')).jobsToday).toBe(1);
    expect(table.items.has('TENANT#55|SLOT#0000')).toBe(true);
    expect(await store.cancelReservation(reservation, 'reserved')).toBe('cancelled');
    expect(table.items.has('TENANT#55|SLOT#0000')).toBe(false);
    expect((await store.getUsage(55, '2026-11-20', '2026-11')).jobsToday).toBe(0);
    expect(await store.cancelReservation(reservation, 'reserved')).toBe('gone');
    expect(await store.getUsage(55, '2026-11-20', '2026-11')).toMatchObject({ jobsToday: 0, jobsThisMonth: 0 });

    // Jobs per day: counted at launch, whatever becomes of the job.
    for (const jobId of ['job_c00000001', 'job_d00000001']) {
      const r = await reserve(55, jobId);
      if (!r.ok) throw new Error(`refused: ${r.limit}`);
      await store.releaseJobSlots({ installationId: 55, jobId, tenantSlot: r.tenantSlot, platformSlot: r.platformSlot });
    }
    expect(await reserve(55, 'job_e00000001')).toEqual({ ok: false, limit: 'jobs_per_day' });
    // The day's refusal left the slots it would have taken free.
    expect(table.items.has('TENANT#55|SLOT#0000')).toBe(false);

    // A slot whose job never started runs out: it is free again.
    expect(await reserve(56, 'job_f00000001', {}, Date.now() - 5_000)).toMatchObject({ ok: true });
    expect(await reserve(56, 'job_g00000001')).toMatchObject({ ok: true, tenantSlot: 0 });

    // MicroVM minutes: a month at its quota starts nothing.
    table.items.set('TENANT#57|USAGE#MONTH#2026-11', { pk: 'TENANT#57', sk: 'USAGE#MONTH#2026-11', seconds: 60 });
    expect(await reserve(57, 'job_h00000001', { microvmMinutesPerMonth: 1 })).toEqual({ ok: false, limit: 'microvm_minutes' });
    expect(await reserve(57, 'job_h00000001', { microvmMinutesPerMonth: 2 })).toMatchObject({ ok: true });

  });

  it("an admin's cancel retires the job in the same write, keeping an outcome it already had", async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    const r = await store.reserveJob({ installationId: 55, jobId: 'job_a00000001', holdUntil: LATER, day: '2026-11-20', month: '2026-11', quotas: QUOTAS });
    if (!r.ok) throw new Error(r.limit);
    const job: Job = {
      jobId: 'job_a00000001',
      tokenHash: 'ab',
      installationId: 55,
      repository: 'acme/web',
      repositoryId: 99,
      configVersion: 1,
      deliveryId: 'd-1',
      eventName: 'issues',
      status: 'launched',
      createdAt: '2026-11-20T12:00:00.000Z',
      expiresAt: LATER,
    };
    await store.putJob(job);
    const reservation = { installationId: 55, jobId: job.jobId, tenantSlot: r.tenantSlot, platformSlot: r.platformSlot, day: '2026-11-20', month: '2026-11' };
    expect(await store.cancelReservation(reservation, 'reserved', { job, outcome: 'released_by_admin' })).toBe('cancelled');
    expect(await store.getJob(job.jobId)).toMatchObject({ status: 'finished', outcome: 'released_by_admin', stopRequestedAt: expect.any(Number) });
    expect((await store.listRecentJobs(55, 1))[0]).toMatchObject({ status: 'finished', outcome: 'released_by_admin' });
    // The launch's own finish afterwards keeps the admin's outcome, and counts no failure.
    expect(await store.finishJob(job.jobId, 'launch_failed')).toBe('released_by_admin');
    expect((await store.getUsage(55, '2026-11-20', '2026-11')).failedThisMonth).toBe(0);
  });

  it('records each reservation as active, reserved until the launch marks it launching, and drops it when cancelled', async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    const r = await store.reserveJob({ installationId: 55, jobId: 'job_a00000001', holdUntil: LATER, day: '2026-11-20', month: '2026-11', quotas: QUOTAS });
    if (!r.ok) throw new Error(r.limit);
    expect(await store.listActiveJobs()).toEqual([
      { jobId: 'job_a00000001', installationId: 55, tenantSlot: r.tenantSlot, platformSlot: r.platformSlot, day: '2026-11-20', month: '2026-11', phase: 'reserved', reservedAt: expect.any(Number), expiresAt: LATER },
    ]);
    // The launcher writes the job before it marks the launch; the mark is on the job too, so that
    // the evidence outlives the active entry (which reconciliation deletes before it fails a job).
    await store.putJob({ jobId: 'job_a00000001', tokenHash: 'ab', installationId: 55, repository: 'acme/web', repositoryId: 9, configVersion: 1, deliveryId: 'd-a', eventName: 'issues', status: 'launched', createdAt: '2026-11-20T12:00:00.000Z', expiresAt: LATER });
    expect((await store.getJob('job_a00000001'))?.launchingAt).toBeUndefined();
    await store.markLaunching('job_a00000001');
    expect((await store.listActiveJobs())[0]?.phase).toBe('launching');
    expect(typeof (await store.getJob('job_a00000001'))?.launchingAt).toBe('number');
    await expect(store.markLaunching('job_a00000001')).rejects.toThrow('no reservation to launch');
    expect(await store.cancelReservation({ installationId: 55, jobId: 'job_a00000001', tenantSlot: r.tenantSlot, platformSlot: r.platformSlot, day: '2026-11-20', month: '2026-11' }, 'launching')).toBe('cancelled');
    expect(await store.listActiveJobs()).toEqual([]);
    await expect(store.markLaunching('job_a00000001')).rejects.toThrow('no reservation to launch');
  });

  it("stops at the platform's ceiling, across tenants", async () => {
    const store = createDynamoStore('T', fakeTable().client);
    const reserve = (installationId: number) =>
      store.reserveJob({ installationId, jobId: `job_p000000${installationId}`, holdUntil: Date.now() + 60_000, day: '2026-11-20', month: '2026-11', quotas: { ...QUOTAS, platformConcurrentJobs: 2 } });
    const taken = [await reserve(60), await reserve(61)];
    expect(taken.map((r) => (r.ok ? r.platformSlot : null)).sort()).toEqual([0, 1]);
    expect(await reserve(62)).toEqual({ ok: false, limit: 'platform_concurrency' });
  });

  it('releases a job once its microVM stopped: the unused time refunded once, and its slots freed', async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    table.items.set('TENANT#55|USAGE#MONTH#2026-11', { pk: 'TENANT#55', sk: 'USAGE#MONTH#2026-11', seconds: 10800 });
    table.items.set('TENANT#55|SLOT#0000', { pk: 'TENANT#55', sk: 'SLOT#0000', jobId: 'job_first0001', ttl: Math.ceil(LATER / 1000) });
    const job: Job = {
      jobId: 'job_first0001',
      tokenHash: 'ab',
      installationId: 55,
      repository: 'acme/web',
      repositoryId: 99,
      configVersion: 1,
      deliveryId: 'd-1',
      eventName: 'issues',
      status: 'finished',
      createdAt: '2026-11-20T12:00:00.000Z',
      expiresAt: LATER,
      tenantSlot: 0,
    };
    await store.putJob(job);
    table.items.set('PLATFORM#ACTIVE|JOB#job_first0001', { pk: 'PLATFORM#ACTIVE', sk: 'JOB#job_first0001', jobId: job.jobId, phase: 'launching' });
    expect((await store.listActiveJobs()).map((e) => e.jobId)).toEqual([job.jobId]);
    await store.releaseJob(job, { month: '2026-11', seconds: 9000 });
    await store.releaseJob(job, { month: '2026-11', seconds: 9000 });
    expect(table.items.get('TENANT#55|USAGE#MONTH#2026-11')?.seconds).toBe(1800);
    expect(table.items.has('TENANT#55|SLOT#0000')).toBe(false);
    expect(typeof (await store.getJob(job.jobId))?.releasedAt).toBe('number');
    // A hold from a read taken before the release (a slow reconciliation) brings nothing back.
    expect(await store.holdSlots(job, LATER)).toBe(true);
    expect(table.items.has('TENANT#55|SLOT#0000')).toBe(false);
    // Released: no longer an active job for reconciliation, and retired: it can never start.
    expect(await store.listActiveJobs()).toEqual([]);
    expect(typeof (await store.getJob(job.jobId))?.stopRequestedAt).toBe('number');
    expect(await store.startJob({ ...job, status: 'launched' }, LATER)).toEqual({ result: 'retired' });
  });

  it('never starts a finished job, and checks the month in the transaction that charges it', async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    const base: Job = {
      jobId: 'job_first0001',
      tokenHash: 'ab',
      installationId: 55,
      repository: 'acme/web',
      repositoryId: 99,
      configVersion: 1,
      deliveryId: 'd-1',
      eventName: 'issues',
      status: 'launched',
      createdAt: '2026-11-20T12:00:00.000Z',
      expiresAt: LATER,
      reservedSeconds: 10800,
      quotas: { ...QUOTAS, microvmMinutesPerMonth: 200 },
    };
    // Finished before its start committed (a concurrent finish): retired, nothing charged.
    await store.putJob(base);
    await store.finishJob(base.jobId, 'start_failed');
    expect(await store.startJob(base, LATER)).toEqual({ result: 'retired' });
    // Charged nothing (the month counts it as a failed job, nothing more).
    expect(table.items.get('TENANT#55|USAGE#MONTH#2026-11')?.seconds).toBeUndefined();

    // Launches that passed the launcher's check on the same remainder (200 minutes): the first two
    // starts are charged 180 each while the month is under, and the third finds it spent.
    const [second, third, fourth] = ['job_second001', 'job_third0001', 'job_fourth001'].map((jobId, i) => ({ ...base, jobId, deliveryId: `d-${i + 2}` }));
    for (const j of [second!, third!, fourth!]) await store.putJob(j);
    expect(await store.startJob(second!, LATER)).toEqual({ result: 'started' });
    expect(await store.startJob(third!, LATER)).toEqual({ result: 'started' });
    expect(await store.startJob(fourth!, LATER)).toEqual({ result: 'throttled', limit: 'microvm_minutes' });
    expect(table.items.get('TENANT#55|USAGE#MONTH#2026-11')?.seconds).toBe(21600);
    expect((await store.getJob(fourth!.jobId))?.startedAt).toBeUndefined();
  });

  it('a stopping job never starts; a refused one holds what slots it has; reconciliation lists the platform slots', async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    const job: Job = {
      jobId: 'job_first0001',
      tokenHash: 'ab',
      installationId: 55,
      repository: 'acme/web',
      repositoryId: 99,
      configVersion: 1,
      deliveryId: 'd-1',
      eventName: 'issues',
      status: 'launched',
      createdAt: '2026-11-20T12:00:00.000Z',
      expiresAt: LATER,
      tenantSlot: 0,
      platformSlot: 1,
    };
    await store.putJob(job);
    await store.markStopping(job.jobId);
    const stopping = (await store.getJob(job.jobId))!.stopRequestedAt;
    expect(typeof stopping).toBe('number');
    await store.markStopping(job.jobId);
    expect((await store.getJob(job.jobId))!.stopRequestedAt).toBe(stopping);
    expect(await store.startJob(job, LATER)).toEqual({ result: 'retired' });

    // Its own short slot is held on; another job's live slot is left alone.
    table.items.set('TENANT#55|SLOT#0000', { pk: 'TENANT#55', sk: 'SLOT#0000', jobId: job.jobId, ttl: Math.ceil((Date.now() + 60_000) / 1000) });
    table.items.set('PLATFORM#JOBS|SLOT#0001', { pk: 'PLATFORM#JOBS', sk: 'SLOT#0001', jobId: 'job_other001', ttl: Math.ceil(LATER / 1000) });
    expect(await store.holdSlots(job, LATER)).toBe(false);
    expect(table.items.get('TENANT#55|SLOT#0000')).toMatchObject({ jobId: job.jobId, ttl: Math.ceil(LATER / 1000) });
    expect(table.items.get('PLATFORM#JOBS|SLOT#0001')?.jobId).toBe('job_other001');

    table.items.set('PLATFORM#JOBS|SLOT#0002', { pk: 'PLATFORM#JOBS', sk: 'SLOT#0002', jobId: 'job_expired1', ttl: Math.floor(Date.now() / 1000) - 10 });
    expect(await store.listPlatformSlots()).toEqual([{ jobId: 'job_other001', expiresAt: Math.ceil(LATER / 1000) * 1000 }]);
  });

  it('keeps a tenant\'s quota overrides, and removes them', async () => {
    const { store } = await seeded();
    expect(await store.setTenantLimits(55, { concurrentJobs: 3, microvmMinutesPerMonth: 5000 })).toBe('updated');
    expect((await store.getTenant(55))?.limits).toEqual({ concurrentJobs: 3, microvmMinutesPerMonth: 5000 });
    expect(await store.setTenantLimits(55, null)).toBe('updated');
    expect((await store.getTenant(55))?.limits).toBeUndefined();
    expect(await store.setTenantLimits(56, { jobsPerDay: 1 })).toBe('no_tenant');
  });

  it('counts throttled deliveries, and says to comment once per issue a day', async () => {
    const store = createDynamoStore('T', fakeTable().client);
    const notice = { repositoryId: 99, issue: 12, day: '2026-11-20' };
    expect(await store.recordThrottle(55, '2026-11', notice)).toBe(true);
    expect(await store.recordThrottle(55, '2026-11', notice)).toBe(false);
    expect(await store.recordThrottle(55, '2026-11', { ...notice, issue: 13 })).toBe(true);
    expect(await store.recordThrottle(55, '2026-11', { ...notice, day: '2026-11-21' })).toBe(true);
    expect(await store.recordThrottle(55, '2026-11')).toBe(false);
    expect((await store.getUsage(55, '2026-11-20', '2026-11')).throttledThisMonth).toBe(5);
  });

  it('finishing keeps the first outcome and returns it, also to a repeated finish', async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    await store.putJob({
      jobId: 'job_first0001',
      tokenHash: 'ab',
      installationId: 55,
      repository: 'acme/web',
      repositoryId: 99,
      configVersion: 1,
      deliveryId: 'd-1',
      eventName: 'issues',
      status: 'launched',
      createdAt: tenant.createdAt,
      expiresAt: LATER,
    });
    table.fail((command) => command === 'TransactWriteCommand');
    await expect(store.finishJob('job_first0001', 'failed')).rejects.toThrow('injected failure');
    expect(await store.getJob('job_first0001')).toMatchObject({ status: 'launched' });
    expect(await store.getJobSummary(55, 'job_first0001')).toMatchObject({ status: 'launched' });
    table.fail(null);
    const steps = [{ kind: 'implement' as const, runId: 'run_example', model: 'response-model', modelSource: 'response' as const }];
    expect(await store.finishJob('job_first0001', 'failed', { at: Date.now(), detail: { steps } })).toBe('failed');
    expect(await store.finishJob('job_first0001', 'succeeded')).toBe('failed');
    expect((await store.getJob('job_first0001'))?.outcome).toBe('failed');
    expect(await store.getJobSummary(55, 'job_first0001')).toMatchObject({ status: 'finished', outcome: 'failed', finishedAt: expect.any(String), detail: { steps } });
    expect(await store.listJobStepModels(55)).toEqual(steps);
    const summary = [...table.items.values()].find((item) => item.pk === 'TENANT#55' && item.jobId === 'job_first0001')!;
    summary.ttl = Math.floor(Date.now() / 1000);
    expect(await store.listJobStepModels(55)).toEqual([]);
    expect(await store.finishJob('job_nobody001', 'failed')).toBeNull();
  });

  it('keeps the keys a job needs on its record (the broker marks them used at finish, #70)', async () => {
    const store = createDynamoStore('T', fakeTable().client);
    const job: Job = {
      jobId: 'job_keys00001',
      tokenHash: 'ab',
      installationId: 55,
      repository: 'acme/web',
      repositoryId: 99,
      configVersion: 1,
      deliveryId: 'd-1',
      eventName: 'issues',
      status: 'launched',
      createdAt: tenant.createdAt,
      expiresAt: LATER,
      agentKeys: ['ANTHROPIC_API_KEY'],
    };
    await store.putJob(job);
    expect((await store.getJob(job.jobId))?.agentKeys).toEqual(['ANTHROPIC_API_KEY']);
    // None needed is kept as none (handed none), apart from none recorded (handed every key).
    await store.putJob({ ...job, jobId: 'job_keys00002', deliveryId: 'd-2', agentKeys: [] });
    expect((await store.getJob('job_keys00002'))?.agentKeys).toEqual([]);
    const { agentKeys: _, ...legacy } = job;
    await store.putJob({ ...legacy, jobId: 'job_keys00003', deliveryId: 'd-3' });
    expect(await store.getJob('job_keys00003')).not.toHaveProperty('agentKeys');
  });

  it("records a key's last use only for the value the job could have read (#70)", async () => {
    const { store } = await seeded();
    await store.putAgentKeyMeta(55, { name: 'ANTHROPIC_API_KEY', updatedAt: '2026-11-21T10:00:00.000Z', updatedBy: 'pat' });
    // Started before the rotation: it ran with the previous value, and says nothing about this one.
    await store.recordAgentKeyUse(55, 'ANTHROPIC_API_KEY', { at: '2026-11-21T11:00:00.000Z', ok: false, jobStartedAt: '2026-11-21T09:59:00.000Z' });
    expect((await store.listAgentKeyMeta(55))[0]).not.toHaveProperty('lastUsedAt');
    await store.recordAgentKeyUse(55, 'ANTHROPIC_API_KEY', { at: '2026-11-21T11:05:00.000Z', ok: true, jobStartedAt: '2026-11-21T10:01:00.000Z' });
    expect((await store.listAgentKeyMeta(55))[0]).toMatchObject({ lastUsedAt: '2026-11-21T11:05:00.000Z', lastUsedOk: true });
    // A key that is not set is not created by a use.
    await store.recordAgentKeyUse(55, 'CODEX_API_KEY', { at: 'x', ok: true, jobStartedAt: 'z' });
    expect((await store.listAgentKeyMeta(55)).map((k) => k.name)).toEqual(['ANTHROPIC_API_KEY']);
  });

  it('keeps what a finish reported on the job summary, finds it by id in its own tenant only, and lists deliveries newest first (#71)', async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    const job: Job = {
      jobId: 'job_status0001',
      tokenHash: 'ab',
      installationId: 55,
      repository: 'acme/web',
      repositoryId: 99,
      configVersion: 4,
      deliveryId: 'd-1',
      eventName: 'issues',
      status: 'launched',
      createdAt: '2026-11-20T12:00:00.000Z',
      expiresAt: LATER,
      issue: 12,
    };
    await store.putJob(job);
    // As start and the launcher leave it: started, with its microVM.
    const started = Date.parse(job.createdAt) + 5_000;
    Object.assign(table.items.get(`JOB#${job.jobId}|META`)!, { startedAt: started, microvmId: 'mvm-1' });
    await store.finishJob(job.jobId, 'failed', { at: started + 95_000, detail: { updraftOutcome: 'failed', verificationPassed: false, logs: ['updraft.log'] } });
    const summary = await store.getJobSummary(55, job.jobId);
    expect(summary).toMatchObject({ jobId: job.jobId, configVersion: 4, deliveryId: 'd-1', outcome: 'failed', microvmId: 'mvm-1', detail: { verificationPassed: false, logs: ['updraft.log'] } });
    expect(summary).toMatchObject({ finishedAt: new Date(started + 95_000).toISOString(), durationSeconds: 95 });
    expect(await store.getJobSummary(56, job.jobId)).toBeNull();
    // Once its own record has gone (a week after the job), it is still found in the tenant's summaries.
    table.items.delete(`JOB#${job.jobId}|META`);
    expect((await store.getJobSummary(55, job.jobId))?.jobId).toBe(job.jobId);
    expect(await store.getJobSummary(56, job.jobId)).toBeNull();
    expect((await store.listRecentJobs(55, 5))[0]).toMatchObject({ configVersion: 4, outcome: 'failed' });

    await store.recordDelivery(55, { at: '2026-11-20T12:00:00.000Z', deliveryId: 'd-1', event: 'issues', action: 'labeled', disposition: 'launched', jobId: job.jobId, issue: 12 });
    await store.recordDelivery(55, { at: '2026-11-20T12:05:00.000Z', deliveryId: 'd-2', event: 'issues', disposition: 'filtered', reason: 'not_trigger', message: 'the label is not a trigger' });
    expect(await store.listDeliveries(55, 10)).toEqual([
      { at: '2026-11-20T12:05:00.000Z', deliveryId: 'd-2', event: 'issues', disposition: 'filtered', reason: 'not_trigger', message: 'the label is not a trigger' },
      { at: '2026-11-20T12:00:00.000Z', deliveryId: 'd-1', event: 'issues', action: 'labeled', disposition: 'launched', jobId: job.jobId, issue: 12 },
    ]);
    expect(await store.listDeliveries(56, 10)).toEqual([]);
    // Every attempt of a delivery (GitHub reuses the id on a redelivery), however long apart and
    // however many others came between: an earlier failed attempt is part of the job's history.
    await store.recordDelivery(55, { at: '2026-11-19T09:00:00.000Z', deliveryId: 'd-1', event: 'issues', disposition: 'launch_failed', errorClass: 'ServiceException' });
    for (let n = 0; n < 250; n++) await store.recordDelivery(55, { at: `2026-11-20T13:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`, deliveryId: `other-${n}`, event: 'issues', disposition: 'filtered', reason: 'not_trigger' });
    await store.recordDelivery(55, { at: '2026-11-20T14:30:00.000Z', deliveryId: 'd-1', event: 'issues', disposition: 'deduped' });
    expect((await store.listDeliveriesOf(55, 'd-1')).map((d) => [d.at, d.disposition])).toEqual([
      ['2026-11-19T09:00:00.000Z', 'launch_failed'],
      ['2026-11-20T12:00:00.000Z', 'launched'],
      ['2026-11-20T14:30:00.000Z', 'deduped'],
    ]);
    expect(await store.listDeliveriesOf(56, 'd-1')).toEqual([]);
    // Both rows of an attempt expire together.
    expect(table.items.get('TENANT#55|ATTEMPT#d-1#2026-11-20T12:00:00.000Z')?.ttl).toBe(table.items.get('TENANT#55|DELIVERY#2026-11-20T12:00:00.000Z#d-1')?.ttl);
    // Kept 30 days.
    expect(table.items.get('TENANT#55|DELIVERY#2026-11-20T12:00:00.000Z#d-1')?.ttl).toEqual(expect.any(Number));
  });

  it('reads a config version strongly consistently when asked (dispatch right after a publish)', async () => {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    table.items.set('TENANT#55|CONFIG#0000000001', { pk: 'TENANT#55', sk: 'CONFIG#0000000001', version: 1, status: 'ready', createdAt: tenant.createdAt, createdBy: 'sub-a' });
    table.hideFromEventual('TENANT#55|CONFIG#0000000001');
    expect(await store.getConfigVersion(55, 1)).toBeNull();
    expect((await store.getConfigVersion(55, 1, { consistent: true }))?.version).toBe(1);
  });
});

describe('native mode changes and dispatch transactions', () => {
  const route: NativeRoute = { installationId: 55, repositoryId: 9, repository: 'acme/web',
    labels: ['updraft'], workerId: 'worker-1', microvmId: 'mvm-native', imageVersion: '7',
    controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/test-abcdef' };
  const job: Job = { jobId: 'job_native00000002', installationId: 55, repositoryId: 9,
    repository: 'acme/web', tokenHash: 'abc', configVersion: 1, deliveryId: 'delivery-1',
    eventName: 'issues', status: 'launched', createdAt: tenant.createdAt, expiresAt: DEADLINE,
    native: { workerId: route.workerId } };
  async function setup() {
    const table = fakeTable();
    const store = createDynamoStore('T', table.client);
    const workers = createNativeStore('T', table.client);
    const mode = createNativeModeStore('T', table.client);
    const worker: Worker = { installationId: 55, workerId: route.workerId, microvmId: route.microvmId,
      session: 'session-0123456789', imageVersion: '7', workerVersion: '104', version: 1,
      auth: 'connected', heartbeatAt: Date.now() };
    await workers.put(worker, null);
    const github = { member: async () => ({}), configContext: async () => ({}) } as unknown as Pick<GitHubFlows, 'member' | 'configContext'>;
    const api = createNativeSettingsService({ github, route, mode, workers });
    await api.update({ sub: 'member' }, 55, true);
    return { table, store, workers, mode, worker, api };
  }
  it('refuses a switch when a poll claims and dequeues the job during the idle checks', async () => {
    const { store, workers, mode, worker, api } = await setup();
    await store.putJob(job);
    const query = workers.queued;
    workers.queued = async (...args) => {
      await workers.put({ ...worker, version: worker.version + 1, active: { jobId: job.jobId, until: DEADLINE } }, worker.version);
      await workers.dequeue(55, route.workerId, job.jobId);
      return query(...args);
    };
    await expect(api.update({ sub: 'member' }, 55, false)).rejects.toThrow('changed');
    expect(await mode.enabled(55, route.workerId)).toBe(true);
    expect((await workers.get(55, route.workerId))?.active?.jobId).toBe(job.jobId);
  });
  it('refuses a switch when a launch queues a job after the empty queue read', async () => {
    const { store, workers, mode, api } = await setup();
    const query = workers.queued;
    workers.queued = async (...args) => {
      const ids = await query(...args);
      await store.putJob(job);
      return ids;
    };
    await expect(api.update({ sub: 'member' }, 55, false)).rejects.toThrow('changed');
    expect(await mode.enabled(55, route.workerId)).toBe(true);
    expect(await query(55, route.workerId)).toEqual([job.jobId]);
  });
  it("fences the shared worker too when Codex's routing changes: a job it took since the read refuses the switch", async () => {
    const { workers, mode, worker } = await setup();
    // Codex's routing row sits beside its own (absent) worker; its work runs on the shared worker.
    const shared: Worker = { ...worker, workerId: 'managed-55', version: 1 };
    await workers.put(shared, null);
    const fence = [{ workerId: 'managed-55', workerVersion: 1 }];
    expect(await mode.setEnabled(55, 'managed-codex-55', true, { revision: 0, workerVersion: null, triggers: [], fence })).toBe(true);
    // A poll assigns the shared worker a job after the settings read it.
    await workers.put({ ...shared, version: 2, active: { jobId: job.jobId, until: DEADLINE } }, 1);
    expect(await mode.setEnabled(55, 'managed-codex-55', false, { revision: 1, workerVersion: null, triggers: [], fence })).toBe(false);
    expect(await mode.enabled(55, 'managed-codex-55')).toBe(true);
    // Read again while it is active: still refused, as the worker beside a row is.
    expect(await mode.setEnabled(55, 'managed-codex-55', false, { revision: 1, workerVersion: null, triggers: [], fence: [{ workerId: 'managed-55', workerVersion: 2 }] })).toBe(false);
  });
  describe('an owner restarting a worker on an older image', () => {
    const owner = { member: async () => ({ tenant: { status: 'active' }, summary: { role: 'owner' } }), configContext: async () => ({}) } as unknown as Pick<GitHubFlows, 'member' | 'configContext'>;
    async function restartable() {
      const base = await setup();
      const stopped: string[] = [];
      const api = createNativeSettingsService({ github: owner, mode: base.mode, workers: base.workers, managed: {
        route: async () => ({ ...route, generation: 'generation-old', imageVersion: '7' }), start: async () => {}, imageVersion: '8',
        stop: async (id) => { stopped.push(id); }, vmState: async () => 'RUNNING',
        sessions: { get: async () => undefined }, grant: () => undefined,
      } });
      return { ...base, api, stopped };
    }

    it('fences the idle worker and stops exactly its VM; a launch that read the old routing cannot queue', async () => {
      const { api, store, workers, mode, stopped } = await restartable();
      const before = await mode.snapshot(55, route.workerId);
      await api.restart({ sub: 'owner' }, 55);
      expect(stopped).toEqual([route.microvmId]);
      expect(await workers.get(55, route.workerId)).toMatchObject({ fenced: true, version: 2 });
      await expect(store.putJob({ ...job, native: { workerId: route.workerId, routingVersion: before.routingVersion } }))
        .rejects.toBeInstanceOf(NativeEnqueueRejectedError);
      expect(await store.getJob(job.jobId)).toBeNull();
    });

    it('refuses and stops nothing when a launch queues a job after the empty queue read', async () => {
      const { api, store, workers, stopped } = await restartable();
      const query = workers.queued;
      workers.queued = async (...args) => {
        const ids = await query(...args);
        await store.putJob(job);
        return ids;
      };
      await expect(api.restart({ sub: 'owner' }, 55)).rejects.toThrow('changed');
      expect(stopped).toEqual([]);
      expect(await workers.get(55, route.workerId)).not.toHaveProperty('fenced');
      expect(await query(55, route.workerId)).toEqual([job.jobId]);
    });

    it('refuses and stops nothing when a poll claims a job during the idle checks', async () => {
      const { api, store, workers, worker, stopped } = await restartable();
      await store.putJob(job);
      await workers.dequeue(55, route.workerId, job.jobId);
      const query = workers.queued;
      workers.queued = async (...args) => {
        await workers.put({ ...worker, version: worker.version + 1, active: { jobId: job.jobId, until: DEADLINE } }, worker.version);
        return query(...args);
      };
      await expect(api.restart({ sub: 'owner' }, 55)).rejects.toThrow('changed');
      expect(stopped).toEqual([]);
      expect((await workers.get(55, route.workerId))?.active?.jobId).toBe(job.jobId);
    });

    it('leaves a replacement alone: a request that read the old VM cannot fence or stop the new one', async () => {
      const { api, workers, worker, stopped } = await restartable();
      // Another tab already replaced the worker; this request's route still names the old VM.
      await workers.put({ ...worker, version: worker.version + 1, microvmId: 'mvm-replacement', session: 'session-replacement0' }, worker.version);
      await expect(api.restart({ sub: 'owner' }, 55)).rejects.toThrow('still starting');
      expect(stopped).toEqual([]);
      expect(await workers.get(55, route.workerId)).toMatchObject({ microvmId: 'mvm-replacement' });
      expect(await workers.get(55, route.workerId)).not.toHaveProperty('fenced');
    });

    it('fences only once: two overlapping restarts never both commit', async () => {
      const { api, mode, workers, stopped } = await restartable();
      const fence = mode.fenceForRestart.bind(mode);
      let raced = false;
      mode.fenceForRestart = async (...args) => {
        if (!raced) { raced = true; await api.restart({ sub: 'owner' }, 55); }
        return fence(...args);
      };
      await expect(api.restart({ sub: 'owner' }, 55)).rejects.toThrow('changed');
      expect(stopped).toEqual([route.microvmId]);
      expect(await workers.get(55, route.workerId)).toMatchObject({ fenced: true, version: 2 });
    });
  });

  describe('a job on the shared session (docs/shared-subscription-worker.md)', () => {
    const shared = (logins: ('claude' | 'codex')[], extra: Partial<NonNullable<Job['native']>> = {}): Job =>
      ({ ...job, jobId: `job_shared${logins.join('')}`.slice(0, 24), native: { workerId: 'managed-55', routingVersion: 4, logins, codexRoutingVersion: 9, ...extra } });
    function seed(claude: { enabled: boolean; routingVersion: number }, codex: { enabled: boolean; routingVersion: number }) {
      const table = fakeTable();
      table.items.set('NATIVE#55#managed-55|MODE', { pk: 'NATIVE#55#managed-55', sk: 'MODE', revision: 1, ...claude });
      table.items.set('NATIVE#55#managed-codex-55|MODE', { pk: 'NATIVE#55#managed-codex-55', sk: 'MODE', revision: 1, ...codex });
      return { table, store: createDynamoStore('T', table.client) };
    }
    it("queues a Codex-only job by Codex's routing, fenced by the worker's own routing version, whatever Claude's routing is", async () => {
      const { store, table } = seed({ enabled: false, routingVersion: 4 }, { enabled: true, routingVersion: 9 });
      await store.putJob(shared(['codex']));
      expect(table.items.get('NATIVE#55#managed-55|MODE')).toMatchObject({ revision: 2, enabled: false });
      // Codex's routing row is moved on too, so Codex's settings cannot commit on the revision they read.
      expect(table.items.get('NATIVE#55#managed-codex-55|MODE')).toMatchObject({ revision: 2, enabled: true, routingVersion: 9 });
      expect(table.items.has(`NATIVE#55#managed-55|QUEUE#${shared(['codex']).jobId}`)).toBe(true);
    });
    it("refuses turning Codex off when a Codex job is enqueued on the shared worker between the settings' empty-queue read and their write", async () => {
      const { store, table } = seed({ enabled: true, routingVersion: 4 }, { enabled: true, routingVersion: 9 });
      const workers = createNativeStore('T', table.client);
      const mode = createNativeModeStore('T', table.client);
      const owner = { member: async () => ({ tenant: { installationId: 55, status: 'active' }, summary: { role: 'owner' } }), configContext: async () => ({}) } as unknown as Pick<GitHubFlows, 'member' | 'configContext'>;
      const sharedRoute: NativeRoute = { ...route, workerId: 'managed-55', generation: 'g' };
      const api = createNativeSettingsService({ github: owner, mode, workers, provider: 'codex', modeWorkerId: (id) => `managed-codex-${id}`,
        managed: { route: async () => sharedRoute, start: async () => {}, sessions: { get: async () => undefined }, grant: () => undefined } });
      // A launch commits its native putJob right after the shared worker's queue read came back
      // empty, and nothing polls in between (#219 review).
      const query = workers.queued;
      let raced = false;
      workers.queued = async (...args) => {
        const ids = await query(...args);
        if (!raced && args[1] === 'managed-55') { raced = true; await store.putJob(shared(['codex'])); }
        return ids;
      };
      await expect(api.update({ sub: 'owner' }, 55, false)).rejects.toThrow('changed');
      expect(raced).toBe(true);
      expect(await mode.enabled(55, 'managed-codex-55')).toBe(true);
      expect(await query(55, 'managed-55')).toEqual([shared(['codex']).jobId]);
    });
    it("refuses a Codex job once Codex's routing is off or changed, or the worker was fenced (its routing version moved on)", async () => {
      for (const [claude, codex] of [
        [{ enabled: true, routingVersion: 4 }, { enabled: false, routingVersion: 9 }],
        [{ enabled: true, routingVersion: 4 }, { enabled: true, routingVersion: 10 }],
        [{ enabled: true, routingVersion: 5 }, { enabled: true, routingVersion: 9 }],
      ] as const) {
        const { store } = seed(claude, codex);
        await expect(store.putJob(shared(['codex']))).rejects.toBeInstanceOf(NativeEnqueueRejectedError);
        expect(await store.getJob(shared(['codex']).jobId)).toBeNull();
      }
    });
    it("needs both routings on for a job on both logins, and only Claude's for a Claude job", async () => {
      const off = seed({ enabled: false, routingVersion: 4 }, { enabled: true, routingVersion: 9 });
      await expect(off.store.putJob(shared(['claude', 'codex']))).rejects.toBeInstanceOf(NativeEnqueueRejectedError);
      const on = seed({ enabled: true, routingVersion: 4 }, { enabled: true, routingVersion: 9 });
      await on.store.putJob(shared(['claude', 'codex']));
      expect(await on.store.getJob(shared(['claude', 'codex']).jobId)).toMatchObject({ native: { logins: ['claude', 'codex'] } });
      // A Claude job ignores Codex's routing.
      const claudeOnly = seed({ enabled: true, routingVersion: 4 }, { enabled: false, routingVersion: 1 });
      await claudeOnly.store.putJob({ ...job, native: { workerId: 'managed-55', routingVersion: 4 } });
      expect(await claudeOnly.store.getJob(job.jobId)).not.toBeNull();
    });
  });

  it('rejects a delayed native enqueue after switching to API mode without writing any job rows', async () => {
    const { table, store, mode, api } = await setup();
    await api.update({ sub: 'member' }, 55, false);
    await expect(store.putJob(job)).rejects.toBeInstanceOf(NativeEnqueueRejectedError);
    expect(await mode.enabled(55, route.workerId)).toBe(false);
    expect(await store.getJob(job.jobId)).toBeNull();
    expect([...table.items.values()].some((i) => i.jobId === job.jobId)).toBe(false);
  });

  it.each(['issues', 'pull_request_review'] as const)('releases claims and quotas after a mode race and accepts immediate %s redelivery', async (eventName) => {
    const { store, workers, mode, api } = await setup();
    await store.putTenantWithMember(tenant, member('sub-a'));
    const version = await store.createConfigVersion(55, { sha256: 'x', files: [], publishedBy: 'sub-a', publishedAt: '',
      dispatch: dispatchRules({ dispatch: { allowedActors: ['pat'] }, repositories: { 'acme/web': {
        id: 9, review: true, revise: true, workflows: [{ trigger: { label: 'updraft' } }],
      } } }, { keysFor: () => ['ANTHROPIC_API_KEY'] }) });
    await store.markConfigReady(55, version as number);
    await store.activateConfig(55, version as number);
    if (eventName === 'pull_request_review') {
      await store.putJob({ ...job, configVersion: version as number, label: 'updraft' });
      await store.finishJob(job.jobId, 'succeeded', { at: Date.now(), detail: { prNumber: 40 } });
      await workers.dequeue(55, route.workerId, job.jobId);
    }
    let switchDuringLaunch = true;
    const launch = createLauncher({ store, native: { route,
      enabled: () => mode.enabled(55, route.workerId),
      secret: async () => 'worker-control-credential-01234567890123456789',
    }, settings: { region: 'us-east-1', bucket: 'bucket', imageArn: 'byok-image', executionRoleArn: 'role',
      ingressConnectorArn: 'in', egressConnectorArn: 'out', logGroup: 'log', brokerFunctionName: 'broker',
      maximumDurationSeconds: 10800, watchdogReserveSeconds: 600 },
      imageVersion: async () => '3', quotas: QUOTAS, log: () => {},
      runMicrovm: async () => { throw new Error('must not fall back to API execution'); },
      putEvent: async () => {
        if (switchDuringLaunch) {
          switchDuringLaunch = false;
          await api.update({ sub: 'member' }, 55, false);
        }
      },
    });
    const request = { installationId: 55, deliveryId: 'mode-race-delivery', eventName, body: '{}',
      payload: { action: eventName === 'issues' ? 'labeled' : 'submitted',
        issue: { number: 12 }, label: { name: 'updraft' }, review: { state: 'changes_requested' },
        pull_request: { number: 40, head: { ref: 'updraft/issue-12-abc' } },
        sender: { login: 'pat' }, repository: { id: 9, full_name: 'acme/web' } },
    };
    const result = await launch(request);
    expect(result).toMatchObject({ status: 503, disposition: 'launch_failed', errorClass: 'NativeEnqueueRejectedError' });
    expect(await store.getJob(result.jobId!)).toBeNull();
    expect(await store.getDeliveryClaim(55, request.deliveryId)).toBeNull();
    expect(await store.getDeliveryClaim(55, pullRequestLease(9, 40))).toBeNull();
    expect(await store.listActiveJobs()).toEqual([]);
    const day = new Date().toISOString().slice(0, 10);
    expect(await store.getUsage(55, day, day.slice(0, 7))).toMatchObject({ jobsToday: 0, jobsThisMonth: 0, microvmSecondsThisMonth: 0 });
    await api.update({ sub: 'member' }, 55, true);
    expect(await launch(request)).toMatchObject({ status: 202, disposition: 'launched' });
    expect(await store.listActiveJobs()).toHaveLength(1);
  });
  it('rejects an enqueue that read an older routing selection even while subscription mode stays enabled', async () => {
    const { store, mode, worker } = await setup();
    const snapshot = await mode.snapshot(55, route.workerId);
    expect(await mode.setEnabled(55, route.workerId, true, {
      ...snapshot, workerVersion: worker.version,
      triggers: [{ repositoryId: 10, repository: 'acme/other', label: 'updraft' }],
    })).toBe(true);
    await expect(store.putJob({ ...job, native: { workerId: route.workerId, routingVersion: snapshot.routingVersion } })).rejects.toBeInstanceOf(NativeEnqueueRejectedError);
    expect(await store.getJob(job.jobId)).toBeNull();
    expect((await mode.snapshot(55, route.workerId)).triggers?.[0]?.repositoryId).toBe(10);
  });

  it('does not classify an earlier committed native job as a definitively rejected enqueue', async () => {
    const { table, store, api } = await setup();
    await api.update({ sub: 'member' }, 55, false);
    // A lost successful response may precede an SDK retry after mode disable.
    table.items.set('JOB#' + job.jobId + '|META', { pk: 'JOB#' + job.jobId, sk: 'META', ...job });
    await expect(store.putJob(job)).rejects.toBeInstanceOf(TransactionCanceledException);
    expect(await store.getJob(job.jobId)).toMatchObject({ jobId: job.jobId });
  });
  it('keeps settlement busy and prevents switching until it completes', async () => {
    const { worker, workers, api } = await setup();
    await workers.put({ ...worker, version: 2, settling: { jobId: job.jobId } }, worker.version);
    expect((await api.view({ sub: 'member' }, 55)).worker?.busy).toBe(true);
    await expect(api.update({ sub: 'member' }, 55, false)).rejects.toThrow('current subscription job');
  });
  it('supports the original mode row without a revision and rejects stale mode writes', async () => {
    const { table, mode, worker } = await setup();
    table.items.set('NATIVE#55#worker-1|MODE', { pk: 'NATIVE#55#worker-1', sk: 'MODE', enabled: true });
    const snapshot = await mode.snapshot(55, route.workerId);
    expect(snapshot).toEqual({ enabled: true, revision: 0, routingVersion: 0 });
    const expected = { revision: snapshot.revision, workerVersion: worker.version };
    expect(await mode.setEnabled(55, route.workerId, false, expected)).toBe(true);
    expect(await mode.setEnabled(55, route.workerId, true, expected)).toBe(false);
    expect(await mode.enabled(55, route.workerId)).toBe(false);
  });
});
