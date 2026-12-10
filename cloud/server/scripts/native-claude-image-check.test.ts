import {
  CreateMicrovmAuthTokenCommand, GetMicrovmCommand, RunMicrovmCommand, TerminateMicrovmCommand,
  type LambdaMicrovmsClient,
} from '@aws-sdk/client-lambda-microvms';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GetLogEventsCommand, ResourceNotFoundException, type CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { checkNativeClaudeImage, startupRecord } from './native-claude-image-check.js';

const image = {
  imageArn: 'arn:aws:lambda:us-east-1:123456789012:microvm-image:updraft-native-claude',
  version: '6.0', region: 'us-east-1', executionRoleArn: 'worker-role',
  logGroup: 'worker-logs', brokerFunctionName: 'broker',
};
const endpoint = 'microvm.example.on.aws';
const microvmIdentifier = 'microvm-smoke';

const JOB_FILTER = '{"workerStartup":"job-filter","uids":[1000,1001,1002],"endpoints":2}';
const LIFECYCLE = '{"workerStartup":"lifecycle","route":"/aws/lambda-microvms/runtime/v1/terminate"}';
const READY = '{"workerStartup":"lifecycle","route":"/aws/lambda-microvms/runtime/v1/ready"}';

/** A CloudWatch Logs client whose stream holds `lines`, read whole on every call. */
function logsOf(lines: string[]) {
  const send = vi.fn((command: unknown) => {
    if (!(command instanceof GetLogEventsCommand)) throw new Error('unexpected logs command');
    if (command.input.nextToken) return { events: [], nextForwardToken: command.input.nextToken };
    return { events: lines.map((message) => ({ message })), nextForwardToken: 'end' };
  });
  return { client: { send } as unknown as CloudWatchLogsClient, send };
}

function fixture(message: object, lifecycleStatus = 403, refusals = 0, records = [JOB_FILTER, LIFECYCLE]) {
  const send = vi.fn((command: unknown) => {
    if (command instanceof RunMicrovmCommand) return { microvmId: microvmIdentifier };
    if (command instanceof GetMicrovmCommand) return { state: 'RUNNING', endpoint };
    if (command instanceof CreateMicrovmAuthTokenCommand) return { authToken: { 'X-aws-proxy-auth': 'smoke-token' } };
    if (command instanceof TerminateMicrovmCommand) return {};
    throw new Error('unexpected MicroVM command');
  });
  const onConnect = vi.fn();
  class Socket extends EventTarget {
    constructor(url: URL, options: unknown) {
      super();
      onConnect(url.href, options);
      // The listener refuses the first `refusals` connections: it is not up yet.
      const refused = onConnect.mock.calls.length <= refusals;
      queueMicrotask(() => {
        if (refused) { this.dispatchEvent(new Event('error')); return; }
        this.dispatchEvent(new Event('open'));
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
      });
    }
    close() {}
  }
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: lifecycleStatus })));
  vi.stubGlobal('WebSocket', Socket);
  const waits: number[] = [];
  const wait = async (ms: number) => { waits.push(ms); };
  const logs = logsOf(records);
  return { run: () => checkNativeClaudeImage({ send } as unknown as LambdaMicrovmsClient, image, 'claude', { wait, logs: logs.client }), send, onConnect, waits };
}

afterEach(() => vi.unstubAllGlobals());

describe('the Claude image release smoke test', () => {
  it('requires the official link on the scoped browser connection and terminates the probe', async () => {
    const { run, send, onConnect } = fixture({ url: 'https://claude.ai/oauth/authorize?state=synthetic' });
    await run();
    expect(send.mock.calls[2]?.[0]).toMatchObject({ input: { microvmIdentifier, allowedPorts: [{ port: 8081 }] } });
    expect(onConnect).toHaveBeenCalledWith(`wss://${endpoint}/claude-login`, {
      protocols: ['lambda-microvms', 'lambda-microvms.authentication.smoke-token', 'lambda-microvms.port.8081'],
      headers: { Origin: 'null' },
    });
    expect(send.mock.lastCall?.[0]).toBeInstanceOf(TerminateMicrovmCommand);
  });

  it('waits for a RUNNING worker whose sign-in listener is not up yet, then checks it', async () => {
    const { run, onConnect, waits } = fixture({ url: 'https://claude.ai/oauth/authorize' }, 403, 3);
    await run();
    // Three refused while it started, one that opened, then the sign-in check itself.
    expect(onConnect).toHaveBeenCalledTimes(5);
    expect(waits).toEqual([5000, 5000, 5000]);
  });

  it('gives up on a listener that never comes up, after the wait', async () => {
    const { run, onConnect, send } = fixture({ url: 'https://claude.ai/oauth/authorize' }, 403, 1000);
    await expect(run()).rejects.toThrow('the browser WebSocket failed to connect');
    expect(onConnect).toHaveBeenCalledTimes(19);
    expect(send.mock.lastCall?.[0]).toBeInstanceOf(TerminateMicrovmCommand);
  });

  it('refuses activation when the worker never returns a sign-in link and terminates the probe', async () => {
    const { run, send } = fixture({ status: 'failed' });
    await expect(run()).rejects.toThrow('the worker did not return an official Claude sign-in link');
    expect(send.mock.lastCall?.[0]).toBeInstanceOf(TerminateMicrovmCommand);
  });

  it('asks the worker to install the job filter before its sign-in listener', async () => {
    const { run, send } = fixture({ url: 'https://claude.ai/oauth/authorize' });
    await run();
    const payload = JSON.parse((send.mock.calls[0]![0] as RunMicrovmCommand).input.runHookPayload!);
    expect(payload).toMatchObject({ storage: 'ephemeral', smoke: 'job-filter' });
    // Stopped once, before its log is read for the terminate hook's record.
    expect(send.mock.calls.filter(([c]) => c instanceof TerminateMicrovmCommand)).toHaveLength(1);
  });

  it('refuses activation when the worker never records installing the job filter', async () => {
    const { run, send, waits } = fixture({ url: 'https://claude.ai/oauth/authorize' }, 403, 0, [LIFECYCLE]);
    await expect(run()).rejects.toThrow('the worker did not record installing the job filter');
    expect(waits.length).toBeGreaterThan(10);
    expect(send.mock.lastCall?.[0]).toBeInstanceOf(TerminateMicrovmCommand);
  });

  it('refuses activation when the terminate hook reaches the worker only before the job filter', async () => {
    // A lifecycle record from before the filter proves nothing about the filter.
    const { run } = fixture({ url: 'https://claude.ai/oauth/authorize' }, 403, 0, [LIFECYCLE, JOB_FILTER]);
    await expect(run()).rejects.toThrow('the terminate hook did not reach the worker after its job filter was installed');
  });

  it('refuses activation when only a readiness probe reached the worker after the job filter', async () => {
    const { run } = fixture({ url: 'https://claude.ai/oauth/authorize' }, 403, 0, [JOB_FILTER, READY]);
    await expect(run()).rejects.toThrow('the terminate hook did not reach the worker after its job filter was installed');
  });

  it('refuses activation if the browser grant reaches the lifecycle port', async () => {
    const { run, send, onConnect } = fixture({ url: 'https://claude.ai/oauth/authorize' }, 409);
    await expect(run()).rejects.toThrow('browser grant did not deny the lifecycle port');
    expect(onConnect).not.toHaveBeenCalled();
    expect(send.mock.lastCall?.[0]).toBeInstanceOf(TerminateMicrovmCommand);
  });
});

describe('the Codex session smoke test (#125)', () => {
  function codexFixture(serves: Record<string, boolean>) {
    const send = vi.fn((command: unknown) => {
      if (command instanceof RunMicrovmCommand) return { microvmId: microvmIdentifier };
      if (command instanceof GetMicrovmCommand) return { state: 'RUNNING', endpoint };
      if (command instanceof CreateMicrovmAuthTokenCommand) return { authToken: { 'X-aws-proxy-auth': 'smoke-token' } };
      if (command instanceof TerminateMicrovmCommand) return {};
      throw new Error('unexpected MicroVM command');
    });
    const opened: string[] = [];
    const ports: string[][] = [];
    const closed = vi.fn();
    class Socket extends EventTarget {
      constructor(url: URL, options: { protocols: string[] }) {
        super();
        ports.push(options.protocols.filter((p) => p.startsWith('lambda-microvms.port.')));
        const path = url.pathname;
        queueMicrotask(() => {
          if (serves[path]) { opened.push(path); this.dispatchEvent(new Event('open')); } else this.dispatchEvent(new Event('error'));
        });
      }
      close() { closed(); }
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 403 })));
    vi.stubGlobal('WebSocket', Socket);
    return { run: () => checkNativeClaudeImage({ send } as unknown as LambdaMicrovmsClient, image, 'codex', { wait: async () => {} }), send, opened, closed, ports };
  }

  it('starts the image as a Codex session and checks it serves only /codex-login', async () => {
    const { run, send, opened, closed, ports } = codexFixture({ '/codex-login': true });
    await run();
    // Codex's listener has its own port (8082), and the grant opens only that one.
    expect(send.mock.calls[2]?.[0]).toMatchObject({ input: { allowedPorts: [{ port: 8082 }] } });
    expect(ports).toEqual([['lambda-microvms.port.8082'], ['lambda-microvms.port.8082']]);
    const payload = JSON.parse((send.mock.calls[0]![0] as RunMicrovmCommand).input.runHookPayload!);
    expect(payload.cloud).toMatchObject({ provider: 'codex', workerId: 'signed-out-smoke' });
    expect(opened).toEqual(['/codex-login']);
    expect(closed).toHaveBeenCalledTimes(2);
    expect(send.mock.lastCall?.[0]).toBeInstanceOf(TerminateMicrovmCommand);
  });

  it('fails when the worker does not serve the Codex route, or serves Claude\'s on a Codex session', async () => {
    await expect(codexFixture({}).run()).rejects.toThrow('did not serve its sign-in route');
    await expect(codexFixture({ '/codex-login': true, '/claude-login': true }).run()).rejects.toThrow('served the Claude sign-in route');
  });

  it('leaves the Claude smoke\'s run hook unchanged: no provider', async () => {
    const { run, send } = fixture({ url: 'https://claude.ai/oauth/authorize' });
    await run();
    expect(JSON.parse((send.mock.calls[0]![0] as RunMicrovmCommand).input.runHookPayload!).cloud).not.toHaveProperty('provider');
  });

  it('sends the job-filter smoke flag only on the Claude smoke', async () => {
    const { run, send } = codexFixture({ '/codex-login': true });
    await run();
    expect(JSON.parse((send.mock.calls[0]![0] as RunMicrovmCommand).input.runHookPayload!)).not.toHaveProperty('smoke');
  });
});

describe("the smoke test names the worker's startup failure", () => {
  const failing = (lines: string[][]) => {
    const send = vi.fn((command: unknown) => {
      if (command instanceof RunMicrovmCommand) return { microvmId: microvmIdentifier };
      if (command instanceof GetMicrovmCommand) return { state: 'RUNNING', endpoint };
      if (command instanceof CreateMicrovmAuthTokenCommand) return { authToken: { 'X-aws-proxy-auth': 'smoke-token' } };
      if (command instanceof TerminateMicrovmCommand) return {};
      throw new Error('unexpected MicroVM command');
    });
    class Socket extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event('error')));
      }
      close() {}
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 403 })));
    vi.stubGlobal('WebSocket', Socket);
    let read = 0;
    const logs = vi.fn((command: unknown) => {
      if (!(command instanceof GetLogEventsCommand)) throw new Error('unexpected logs command');
      const page = lines[read++];
      if (!page) throw new ResourceNotFoundException({ message: 'no stream', $metadata: {} });
      return { events: page.map((message) => ({ message })), nextForwardToken: `t${read}` };
    });
    const run = () => checkNativeClaudeImage({ send } as unknown as LambdaMicrovmsClient, image, 'claude', { logs: { send: logs } as unknown as CloudWatchLogsClient, wait: async () => {} });
    return { run, send, logs };
  };

  it('reads its own log stream and adds the phase and reason to the failure', async () => {
    const { run, send, logs } = failing([[], ['{"workerStartup":"failed","phase":"sign-in-port-check","reason":"the sign-in port guard does not hold: x"}']]);
    await expect(run()).rejects.toThrow(/the browser WebSocket failed to connect; the worker's startup failed in phase sign-in-port-check: the sign-in port guard does not hold: x$/);
    const stream = (send.mock.calls[0]![0] as RunMicrovmCommand).input.logging!.cloudWatch!.logStream!;
    expect(stream).toMatch(/^sign-in-smoke\/claude\/6\.0\//);
    expect(logs.mock.calls[0]![0]).toMatchObject({ input: { logGroupName: 'worker-logs', logStreamName: stream } });
    expect(send.mock.lastCall?.[0]).toBeInstanceOf(TerminateMicrovmCommand);
  });

  it('names the phase a worker was still starting in, or says it had finished', async () => {
    const phase = (p: string) => `{"workerStartup":"phase","phase":"${p}"}`;
    const starting = [phase('credential-storage'), phase('sign-in-port-check')];
    await expect(failing(Array(6).fill(starting)).run()).rejects.toThrow(/; the worker logged no startup failure and was still starting, in phase sign-in-port-check$/);
    await expect(failing(Array(6).fill([...starting, '{"workerStartup":"ready"}'])).run()).rejects.toThrow(/; the worker had finished starting \(no startup failure\)$/);
  });

  it("adds the guard's drops and who runs on the worker, from its latest report", async () => {
    const guard = (n: number) => JSON.stringify({ workerStartup: 'guard', drops: { 8081: n, 9000: 0 }, processes: [{ name: 'node', uid: 0, count: 3 }, { name: 'gateway-agent', uid: 990, count: 1 }, { name: 'node', uid: 1001, count: 1 }] });
    const lines = ['{"workerStartup":"ready"}', guard(2), guard(9)];
    await expect(failing(Array(6).fill(lines)).run()).rejects.toThrow(
      /; the worker had finished starting \(no startup failure\); sign-in guard drops: 8081=9, 9000=0; processes: gateway-agent\(990\), node\(1001\), node\(0\)x3$/);
  });

  it('drops anything but numbers and plain names from a guard record', () => {
    expect(startupRecord(JSON.stringify({ workerStartup: 'guard', drops: { 8081: 1, '<x>': 2, 8082: 'a' }, processes: [{ name: 'ok', uid: 1, count: 1 }, { name: 'a b', uid: 2, count: 1 }, { name: 'n', uid: 'x', count: 1 }] })))
      .toEqual({ state: 'guard', drops: { 8081: 1 }, processes: [{ name: 'ok', uid: 1, count: 1 }] });
  });

  it('says so when the stream has no startup failure', async () => {
    const { run } = failing([['booting'], [], [], [], [], []]);
    await expect(run()).rejects.toThrow(/; the worker logged no startup failure$/);
  });

  it('takes only the phase and a plain reason from a record, never another line', () => {
    expect(startupRecord('{"workerStartup":"failed","phase":"credential-storage"}')).toEqual({ state: 'failed', phase: 'credential-storage' });
    expect(startupRecord('2026 {"workerStartup":"failed","phase":"x","reason":"a <b> https://claude.ai/oauth?c=1"}')).toEqual({ state: 'failed', phase: 'x', reason: 'a b [link]' });
    expect(startupRecord('{"workerStartup":"phase","phase":"sign-in-port-check","reason":"ignored"}')).toEqual({ state: 'phase', phase: 'sign-in-port-check' });
    expect(startupRecord('{"workerStartup":"ready"}')).toEqual({ state: 'ready' });
    expect(startupRecord('{"workerStartup":"failed","phase":"job-filter","error":"TypeError","code":"ERR_X"}')).toEqual({ state: 'failed', phase: 'job-filter', reason: 'an unnamed error (TypeError, ERR_X)' });
    expect(startupRecord('{"workerStartup":"failed","phase":"job-filter","error":"a b","code":"<x>"}')).toEqual({ state: 'failed', phase: 'job-filter' });
    expect(startupRecord(JOB_FILTER)).toEqual({ state: 'job-filter', uids: [1000, 1001, 1002] });
    expect(startupRecord('{"workerStartup":"job-filter","uids":[0]}')).toBeUndefined();
    expect(startupRecord(LIFECYCLE)).toEqual({ state: 'lifecycle', route: '/aws/lambda-microvms/runtime/v1/terminate' });
    expect(startupRecord('{"workerStartup":"lifecycle","route":"https://x"}')).toBeUndefined();
    expect(startupRecord('{"url":"https://claude.ai/oauth/authorize"}')).toBeUndefined();
    expect(startupRecord('{"workerStartup":"failed","phase":"Not A Phase!"}')).toBeUndefined();
  });
});
