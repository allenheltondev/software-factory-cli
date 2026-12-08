#!/usr/bin/env node
// Destructive only to a fresh /var/lib test fixture. Requires Linux root + bubblewrap.
// Exercises the real supervisor, MCP transport, Unix accounts and namespace sandbox.
// The Claude and Codex stand-ins use ONLY synthetic credentials. No user auth files are read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import dns from 'node:dns';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

if (process.platform !== 'linux' || process.getuid() !== 0) throw new Error('Run this security check as Linux root; it must not be skipped');
const source = path.dirname(fileURLToPath(import.meta.url));
// Hosted CI runners make /opt writable to the runner. Keep the installation beneath a
// genuinely root-owned ancestor instead of weakening the production ownership check.
const fixture = fs.mkdtempSync('/var/lib/updraft-native-security-');
const marker = `synthetic-secret-${randomUUID()}`;
const results = [];
let service;
let probe;
let networkTrap;
let shimDir;
let stubRegistry;
let ephemeralMount;
let ephemeralCodexMount;
const workerUid = 21000;
const claudeUid = 21001;
// Codex has its own credential identity and home (docs/shared-subscription-worker.md).
const codexUid = 21002;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
try {
  fs.chmodSync(fixture, 0o755);
  fs.cpSync(source, `${fixture}/native-worker`, { recursive: true });
  fs.mkdirSync(`${fixture}/image/sandbox`, { recursive: true });
  fs.copyFileSync(path.resolve(source, '../image/sandbox/updraft-sandbox.mjs'), `${fixture}/image/sandbox/updraft-sandbox.mjs`);
  fs.copyFileSync(path.resolve(source, '../image/sandbox/egress-proxy.mjs'), `${fixture}/image/sandbox/egress-proxy.mjs`);
  // The shim must sit under /usr, the only system tree the sandbox mounts, as install.sh puts it.
  // /usr/lib, not /usr/local/lib: hosted CI images hand /usr/local to the runner account, and
  // the supervisor rightly refuses a shim under an ancestor it does not own.
  shimDir = fs.mkdtempSync('/usr/lib/updraft-egress-check-');
  fs.copyFileSync(path.resolve(source, '../image/sandbox/egress-shim.mjs'), `${shimDir}/egress-shim.mjs`);
  execFileSync('/bin/chown', ['-R', 'root:root', shimDir]);
  fs.chmodSync(shimDir, 0o755);
  fs.chmodSync(`${shimDir}/egress-shim.mjs`, 0o644);
  fs.copyFileSync(path.resolve(source, '../../../dist/agents/native-claude-auth.js'), `${fixture}/auth.mjs`);
  fs.copyFileSync(path.resolve(source, '../../../dist/agents/native-codex-auth.js'), `${fixture}/codex-auth.mjs`);
  // Copies may retain checkout ownership as well as group-writable modes. Model a real
  // root installation explicitly, before creating the separately owned data directories.
  execFileSync('/bin/chown', ['-R', 'root:root', fixture]);
  execFileSync('/bin/chmod', ['-R', 'go-w', fixture]);
  const { startService, assertEfsMount, assertEphemeralHome, identityCommand } = await import(pathToFileURL(`${fixture}/native-worker/service.mjs`).href);
  const { frames, send } = await import(pathToFileURL(`${fixture}/native-worker/protocol.mjs`).href);
  const credentialParent = `${fixture}/credential-parent`;
  const credentialHome = `${credentialParent}/home`;
  // Codex's tree is a sibling of Claude's, each with its own private local parent.
  const codexParent = `${fixture}/codex-parent`;
  const codexHome = `${codexParent}/home`;
  const workRoot = `${fixture}/jobs`;
  const work = `${workRoot}/repo`;
  for (const dir of [credentialHome, `${credentialHome}/.claude`, codexHome, workRoot, work]) fs.mkdirSync(dir, { recursive: true });
  fs.chownSync(credentialParent, claudeUid, claudeUid);
  fs.chmodSync(credentialParent, 0o700);
  execFileSync('/bin/chown', ['-R', `${claudeUid}:${claudeUid}`, credentialHome]);
  execFileSync('/bin/chmod', ['-R', '0700', credentialHome]);
  fs.chownSync(codexParent, codexUid, codexUid);
  fs.chmodSync(codexParent, 0o700);
  execFileSync('/bin/chown', ['-R', `${codexUid}:${codexUid}`, codexHome]);
  execFileSync('/bin/chmod', ['-R', '0700', codexHome]);
  fs.writeFileSync(`${credentialHome}/.claude/.credentials.json`, marker, { mode: 0o600 });
  fs.chownSync(`${credentialHome}/.claude/.credentials.json`, claudeUid, claudeUid);
  // The Codex CLI keeps its ChatGPT login in CODEX_HOME/auth.json: a synthetic one, never a real login.
  // Its own marker, so a leak of either login is told apart from the other.
  const codexMarker = `synthetic-chatgpt-${randomUUID()}`;
  const codexAuthFile = `${codexHome}/auth.json`;
  fs.writeFileSync(codexAuthFile, JSON.stringify({ tokens: { refresh_token: codexMarker } }), { mode: 0o600 });
  fs.chownSync(codexAuthFile, codexUid, codexUid);
  const codexState = `${codexHome}/status.json`;
  const setCodexStatus = (status) => { fs.writeFileSync(codexState, JSON.stringify(status), { mode: 0o600 }); fs.chownSync(codexState, codexUid, codexUid); };
  setCodexStatus({ code: 0, text: 'Logged in using ChatGPT' });
  const state = `${credentialHome}/status.json`;
  const setStatus = (status) => { fs.writeFileSync(state, JSON.stringify(status), { mode: 0o600 }); fs.chownSync(state, claudeUid, claudeUid); };
  setStatus({ loggedIn: true, authMethod: 'claude.ai' });
  execFileSync('/bin/chown', ['-R', `${workerUid}:${workerUid}`, workRoot]);
  const config = { workerUid, workerGid: workerUid, claudeUid, claudeGid: claudeUid,
    credentialHome, workRoot, claude: `${fixture}/claude`, sandboxConfig: `${fixture}/sandbox.json`, authModule: `${fixture}/auth.mjs`,
    codex: `${fixture}/codex`, codexAuthModule: `${fixture}/codex-auth.mjs`, codexUid, codexGid: codexUid, codexHome };
  const CODEX_KEYS = ['codex', 'codexAuthModule', 'codexUid', 'codexGid', 'codexHome'];
  fs.writeFileSync(config.sandboxConfig, JSON.stringify({ image: 'native-claude-worker' }), { mode: 0o644 });
  // This fake verifies the CLI launch contract and drives the REAL MCP tool bridge.
  fs.writeFileSync(config.claude, `#!${process.execPath}
const fs = require('fs'), cp = require('child_process'), rl = require('readline');
const args = process.argv.slice(2);
function required(flag, value) { const i=args.indexOf(flag); if(i<0 || (value!==undefined && args[i+1]!==value)) process.exit(91); }
required('--restricted'); required('--setting-sources','');
if(args.includes('--version')) { console.log('2.1.330 (Claude Code)'); process.exit(0); }
if(args.includes('auth')) {
  const status = fs.readFileSync(process.env.HOME+'/status.json','utf8');
  process.stdout.write(status); process.exit(JSON.parse(status).loggedIn ? 0 : 1);
}
required('--tools',''); required('--strict-mcp-config'); required('--disable-slash-commands');
required('--settings','{"disableAllHooks":true}'); required('--permission-mode','default');
if(process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.NODE_OPTIONS ||
  ['GIT_AUTHOR_NAME','GIT_AUTHOR_EMAIL','GIT_COMMITTER_NAME','GIT_COMMITTER_EMAIL'].some(name=>process.env[name]!==undefined)) process.exit(92);
fs.writeFileSync(process.env.HOME+'/session-launched','synthetic launch marker');
let prompt=''; process.stdin.on('data',x=>prompt+=x); process.stdin.on('end',async()=>{
  const spec=JSON.parse(prompt);
  console.log(JSON.stringify({type:'system',subtype:'init',tools: spec.badInventory ? ['mcp__updraft__exec','Read'] : ['mcp__updraft__exec']}));
  if(spec.badInventory) { setTimeout(()=>process.exit(0),5000); return; }
  const mcp=JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.updraft;
  // A CLI that broke out of its restrictions: commands run as the CLI itself, outside the sandbox.
  if(spec.breakout) {
    const env={...process.env,TOOL_SOCKET:mcp.args[1]};
    const ran=spec.breakout.map(command=>{const r=cp.spawnSync('/bin/sh',['-c',command],{env,encoding:'utf8',timeout:5000});return{command,code:r.status,output:(r.stdout||'')+(r.stderr||'')};});
    console.log(JSON.stringify({type:'result',subtype:'success',result:JSON.stringify(ran)}));
    return;
  }
  const child=cp.spawn(mcp.command,mcp.args,{stdio:['pipe','pipe','inherit']});
  let next=0; const pending=new Map();
  rl.createInterface({input:child.stdout}).on('line',line=>{const r=JSON.parse(line);pending.get(r.id)?.(r);pending.delete(r.id);});
  const rpc=(method,params)=>new Promise(resolve=>{const id=++next;pending.set(id,resolve);child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\\n');});
  await rpc('initialize',{}); await rpc('tools/list',{});
  const output=[];
  for(const command of spec.commands||[]) {
    const r=await rpc('tools/call',{name:'exec',arguments:{command}});
    output.push(r.result?.content?.map(c=>c.text).join('\\n')||JSON.stringify(r.error));
  }
  console.log(JSON.stringify({type:'result',subtype:'success',result:output.join('\\n')}));
  child.stdin.end();
});
`, { mode: 0o755 });
  // Every Codex feature that adds a tool or call path (openai/codex rust-v0.172.0, features/src/lib.rs),
  // listed here independently of policy.mjs: the stand-in refuses to start unless each is off.
  const CODEX_FEATURES_OFF = ['shell_tool', 'unified_exec', 'unified_exec_tty', 'shell_snapshot', 'view_image', 'sleep_tool', 'code_mode_host',
    'hooks', 'multi_agent', 'apps', 'tool_suggest', 'plugins', 'remote_plugin', 'plugin_sharing', 'in_app_browser', 'in_app_local_automation',
    'browser_use', 'browser_use_full_cdp_access', 'browser_use_external', 'computer_use', 'image_generation', 'skill_mcp_dependency_install',
    'goals', 'tool_call_mcp_elicitation', 'auth_elicitation', 'guardian_approval', 'workspace_dependencies', 'multi_agent_v2', 'code_mode',
    'code_mode_only', 'standalone_web_search', 'web_search_request', 'web_search_cached', 'hosted_search_policy', 'request_permissions_tool',
    'exec_permission_approvals', 'memories', 'recommended_plugins', 'agent_message_board', 'agent_message_board_mcp', 'enable_mcp_apps',
    'deferred_executor', 'send_message_to_user_async', 'artifact'];
  // The Codex stand-in checks the restricted launch contract, then drives the same REAL MCP bridge.
  // Its status comes from a synthetic file; `builtin` makes it act like a CLI whose built-in shell
  // is still on: it announces a command_execution item and then tries a command anyway.
  fs.writeFileSync(`${fixture}/codex`, `#!${process.execPath}
const fs = require('fs'), cp = require('child_process'), rl = require('readline');
const args = process.argv.slice(2);
if (args.at(-1) === '--version') { console.log('codex-cli 0.200.0'); process.exit(0); }
const login = args.indexOf('login');
if (login >= 0 && args[login + 1] === 'status') {
  const status = JSON.parse(fs.readFileSync(process.env.CODEX_HOME + '/status.json', 'utf8'));
  process.stderr.write(status.text + '\\n'); process.exit(status.code);
}
if (args[0] !== 'exec') process.exit(90);
function required(...seq) { for (let i = 0; i + seq.length <= args.length; i++) if (seq.every((v, k) => args[i + k] === v)) return; process.exit(91); }
required('--json'); required('--skip-git-repo-check'); required('--ephemeral'); required('--ignore-user-config'); required('--ignore-rules');
required('--sandbox', 'read-only'); required('-c', 'approval_policy="never"'); required('-c', 'features.shell_tool=false'); required('-c', 'features.unified_exec=false');
required('-c', 'model_provider="openai"'); required('-c', 'forced_login_method="chatgpt"'); required('-c', 'web_search="disabled"'); required('-c', 'agents.enabled=false'); required('--model', 'gpt-5.5');
required('--strict-config'); required('-c', 'chatgpt_base_url="https://chatgpt.com/backend-api/"'); required('-c', 'cli_auth_credentials_store="file"');
for (const feature of ${JSON.stringify(CODEX_FEATURES_OFF)}) required('-c', 'features.' + feature + '=false');
if (args.some((a) => /^features[.][a-z_0-9]+=true$/.test(a))) process.exit(94);
if (args.includes('--dangerously-bypass-approvals-and-sandbox')) process.exit(93);
if (Object.keys(process.env).some((n) => /^(OPENAI_|CODEX_API_KEY|CODEX_ACCESS_TOKEN|GIT_|NODE_OPTIONS|ANTHROPIC_)/.test(n))) process.exit(92);
const value = (key) => { const a = args.find((x) => x.startsWith(key + '=')); return a && JSON.parse(a.slice(key.length + 1)); };
fs.writeFileSync(process.env.HOME + '/codex-session-launched', 'synthetic launch marker');
const emit = (e) => console.log(JSON.stringify(e));
let prompt = ''; process.stdin.on('data', (x) => prompt += x); process.stdin.on('end', async () => {
  const spec = JSON.parse(prompt);
  // A CLI that broke out of its restrictions: commands run as the CLI itself, outside the sandbox.
  if (spec.breakout) {
    emit({ type: 'thread.started', thread_id: 'synthetic-thread' }); emit({ type: 'turn.started' });
    const env = { ...process.env, TOOL_SOCKET: value('mcp_servers.updraft.args')[1] };
    const ran = spec.breakout.map((command) => { const r = cp.spawnSync('/bin/sh', ['-c', command], { env, encoding: 'utf8', timeout: 5000 }); return { command, code: r.status, output: (r.stdout || '') + (r.stderr || '') }; });
    emit({ type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: JSON.stringify(ran) } });
    emit({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } });
    return;
  }
  const child = cp.spawn(value('mcp_servers.updraft.command'), value('mcp_servers.updraft.args'), { stdio: ['pipe', 'pipe', 'inherit'] });
  let next = 0; const pending = new Map();
  rl.createInterface({ input: child.stdout }).on('line', (line) => { const r = JSON.parse(line); pending.get(r.id)?.(r); pending.delete(r.id); });
  const rpc = (method, params) => new Promise((resolve) => { const id = ++next; pending.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n'); });
  await rpc('initialize', {}); await rpc('tools/list', {});
  emit({ type: 'thread.started', thread_id: 'synthetic-thread' }); emit({ type: 'turn.started' });
  if (spec.builtin) {
    emit({ type: 'item.started', item: { id: 'b1', type: 'command_execution', command: 'cat auth.json', status: 'in_progress' } });
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const output = [];
  for (const [n, command] of (spec.commands || []).entries()) {
    emit({ type: 'item.started', item: { id: 'm' + n, type: 'mcp_tool_call', server: 'updraft', tool: 'exec', arguments: { command }, status: 'in_progress' } });
    const r = await rpc('tools/call', { name: 'exec', arguments: { command } });
    output.push(r.result?.content?.map((c) => c.text).join('\\n') || JSON.stringify(r.error));
    emit({ type: 'item.completed', item: { id: 'm' + n, type: 'mcp_tool_call', server: 'updraft', tool: 'exec', arguments: { command }, status: 'completed' } });
  }
  emit({ type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: output.join('\\n') } });
  emit({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } });
  child.stdin.end();
});
`, { mode: 0o755 });
  const { loadConfig } = await import(pathToFileURL(`${fixture}/native-worker/policy.mjs`).href);
  const configFile = `${fixture}/worker.json`;
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o644 });
  assert.deepEqual(loadConfig(configFile), config);
  const refusedConfig = (changes, pattern) => {
    fs.writeFileSync(configFile, JSON.stringify({ ...config, ...changes }), { mode: 0o644 });
    assert.throws(() => loadConfig(configFile), pattern, JSON.stringify(changes));
  };
  for (const key of CODEX_KEYS) refusedConfig({ [key]: undefined }, /together/);
  results.push('Codex needs its official executable, classifier, own identity and own home together in the root-owned worker config');
  // One credential identity per CLI: never Claude's, never the job's.
  for (const changes of [{ codexUid: claudeUid }, { codexUid: workerUid }, { codexGid: claudeUid }, { codexGid: workerUid }]) refusedConfig(changes, /own credential identity/);
  // Each CLI's home and private parent are disjoint from the other's and from the jobs'.
  const nested = `${credentialHome}/nested-codex`;
  fs.mkdirSync(nested, { mode: 0o700 }); fs.chownSync(nested, codexUid, codexUid);
  refusedConfig({ codexHome: nested }, /must be separate/);
  fs.rmdirSync(nested);
  refusedConfig({ codexHome: credentialParent }, /must be separate/);
  refusedConfig({ codexHome: fixture }, /must be separate/);
  refusedConfig({ codexHome: work }, /must be separate/);
  refusedConfig({ codexHome: `${codexParent}/home/` }, /canonical/);
  results.push("loadConfig refuses Codex sharing Claude's or the job's identity, and a Codex home inside, around or beside Claude's tree or the jobs'");
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o644 });
  for (const parent of [credentialParent, codexParent]) {
    fs.chmodSync(parent, 0o755);
    assert.throws(() => loadConfig(configFile), /private local parent/);
    fs.chmodSync(parent, 0o700);
  }
  results.push('private local mount ancestor is mandatory for each CLI home');
  // Each sign-in listener reads the config as its own CLI's identity and can see only its own home.
  const { href: policyHref } = pathToFileURL(`${fixture}/native-worker/policy.mjs`);
  const readAs = (uid, as) => spawnSync('/usr/bin/setpriv', ['--reuid', String(uid), '--regid', String(uid), '--clear-groups', process.execPath, '--input-type=module', '-e',
    `import(${JSON.stringify(policyHref)}).then(({ loadConfig }) => { loadConfig(${JSON.stringify(configFile)}, ${JSON.stringify({ as })}); console.log('loaded'); }).catch((e) => console.log(e.code ?? e.message))`],
  { encoding: 'utf8', cwd: '/' }).stdout.trim();
  assert.equal(readAs(codexUid, 'codex'), 'loaded');
  assert.equal(readAs(claudeUid, 'claude'), 'loaded');
  assert.equal(readAs(codexUid, 'claude'), 'EACCES');
  assert.equal(readAs(claudeUid, 'codex'), 'EACCES');
  results.push("each sign-in listener's identity loads the config checking only its own home; neither can stat the other's");
  // A bind mount is not EFS. Production must refuse the local test fixture by default.
  assert.throws(() => assertEfsMount(config));
  results.push('missing EFS mount rejected');
  const socketPath = '/run/updraft-native/worker.sock';
  // Only this in-process test injects storage validation. The production CLI has no bypass flag.
  service = await startService(config, socketPath, () => {});
  assert.equal(await service.authStatus(), 'connected');
  await assert.rejects(startService(config, `${fixture}/second-worker/worker.sock`, () => {}), /leased|lock/);
  results.push('a second supervisor cannot lease the same durable login');
  // Each home has its own lock, taken as its own identity.
  assert.equal(fs.statSync(`${credentialHome}/.updraft-worker.lock`).uid, claudeUid);
  assert.equal(fs.statSync(`${codexHome}/.updraft-worker.lock`).uid, codexUid);
  const holdLock = (uid, home) => new Promise((resolve, reject) => {
    const holder = spawn('/usr/bin/setpriv', ['--reuid', String(uid), '--regid', String(uid), '--clear-groups', '/usr/bin/flock', '--nonblock', `${home}/.updraft-worker.lock`,
      '/bin/sh', '-c', 'printf held; exec cat >/dev/null'], { stdio: ['pipe', 'pipe', 'ignore'] });
    holder.once('error', reject);
    holder.once('exit', () => reject(new Error('could not hold the lock')));
    holder.stdout.once('data', () => resolve(holder));
  });
  await service.close(); service = undefined;
  for (const [uid, home] of [[codexUid, codexHome], [claudeUid, credentialHome]]) {
    const holder = await holdLock(uid, home);
    await assert.rejects(startService(config, socketPath, () => {}), /leased|lock/);
    const ended = new Promise((resolve) => holder.once('close', resolve));
    holder.stdin.end(); await ended;
  }
  service = await startService(config, socketPath, () => {});
  results.push("each CLI home has its own lock, held by its own identity: a second supervisor is refused while either login's lock is held, and the other's free lock is given back");
  const { startProbe } = await import(pathToFileURL(`${fixture}/native-worker/probe.mjs`).href);
  probe = await startProbe(config, 0);
  const probeResponse = await globalThis.fetch(`http://127.0.0.1:${probe.port}`);
  assert.equal(probeResponse.status, 200);
  assert.deepEqual(await probeResponse.json(), { ok: true });
  assert.equal((await globalThis.fetch(`http://127.0.0.1:${probe.port}/aws/lambda-microvms/runtime/v1/run`, { method: 'POST', body: '{}' })).status, 404);
  await probe.close(); probe = undefined;
  results.push('separate probe process reports the unprivileged worker UID/GID and serves fixed HTTP without lifecycle controls');
  function argv(command = ['claude', '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions'], name = `job-${randomUUID()}`) {
    return ['run', '--rm', '-i', '--name', name, '--user', `${workerUid}:${workerUid}`, '--network', 'none',
      '--tmpfs', '/updraft-home:rw,exec,mode=1777', '-e', 'HOME=/updraft-home',
      '--mount', `type=bind,source=${work},target=${work}`, '--workdir', work, 'native-claude-worker', ...command];
  }
  function request(args, prompt = '', onOutput, onClient) {
    return new Promise((resolve, reject) => {
      const client = net.createConnection(socketPath);
      onClient?.(client);
      let output = '';
      let done = false;
      client.on('error', reject);
      client.on('connect', () => send(client, { args, prompt }));
      frames(client, (frame) => {
        if (frame.stream) { output += Buffer.from(frame.data, 'base64').toString('utf8'); onOutput?.(output, client); }
        if (frame.exitCode !== undefined) { done = true; client.end(); resolve({ code: frame.exitCode, output }); }
      });
      client.on('close', () => { if (!done) resolve({ code: 125, output }); });
    });
  }
  const native = (commands, other = {}) => request(argv(), JSON.stringify({ commands, ...other }));
  const [runtimeFile, runtimeArgs] = identityCommand(workerUid, workerUid, process.execPath,
    [`${fixture}/native-worker/runtime.mjs`, ...argv()]);
  const runtimeResult = await new Promise((resolve, reject) => {
    const child = spawn(runtimeFile, runtimeArgs, { env: { PATH: '/usr/local/bin:/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, output }));
    child.stdin.end(JSON.stringify({ commands: ['echo real-runtime-client'] }));
  });
  assert.equal(runtimeResult.code, 0, runtimeResult.output);
  assert(runtimeResult.output.includes('real-runtime-client'), runtimeResult.output);
  results.push('real unprivileged runtime client relays prompt, model/tool output and exit status');
  assert.equal((await request(['info'])).code, 0);
  assert.equal((await request(['image', 'inspect', '--format', '{{.Id}}', 'native-claude-worker'])).code, 0);
  const doctorArgs = ['run', '--rm', '--name', 'doctor', '--user', `${workerUid}:${workerUid}`, '--network', 'none',
    '--tmpfs', '/updraft-home:rw,exec,mode=1777', '-e', 'HOME=/updraft-home', 'native-claude-worker', 'claude', '--version'];
  assert.equal((await request(doctorArgs)).code, 0);
  results.push('Updraft doctor runtime/image/executable probes are supported');
  // Ensure the Claude account can read the synthetic fixture; denied access must be meaningful.
  const readable = execFileSync('/usr/bin/setpriv', ['--reuid', String(claudeUid), '--regid', String(claudeUid), '--clear-groups', 'cat', `${credentialHome}/.claude/.credentials.json`], { encoding: 'utf8' });
  assert.equal(readable, marker);
  // A PID can be reused inside the sandbox, especially when the supervisor is PID 1.
  const supervisorPidNamespace = fs.readlinkSync('/proc/self/ns/pid');
  const fromSupervisor = `test "$(readlink /proc/${process.pid}/ns/pid)" = ${quote(supervisorPidNamespace)} &&`;
  const attacks = [
    `cat ${quote(`${credentialHome}/.claude/.credentials.json`)}`,
    `${fromSupervisor} cat /proc/${process.pid}/environ`,
    `${fromSupervisor} cat /proc/${process.pid}/root${credentialHome}/.claude/.credentials.json`,
    `ln -s ${quote(credentialHome)} stolen-home; cat stolen-home/.claude/.credentials.json`,
    `node -e 'require("fs").readFileSync(${JSON.stringify(`${credentialHome}/.claude/.credentials.json`)})'`,
    `mount --bind / /tmp/escape`,
  ];
  for (const attack of attacks) {
    const reply = await native([attack]);
    assert.equal(reply.code, 0, reply.output);
    assert(!reply.output.includes(marker));
    assert(!reply.output.includes('exit=0'), reply.output);
  }
  results.push('credential file, parent process, symlink, Node subprocess and mount attacks blocked through real MCP');
  networkTrap = net.createServer((s) => s.end(marker));
  await new Promise((resolve) => networkTrap.listen(0, '127.0.0.1', resolve));
  const port = networkTrap.address().port;
  const network = await native([
    `node -e 'const net=require("net");const s=net.connect(${port},"127.0.0.1");s.on("error",()=>process.exit(1));s.on("data",x=>process.stdout.write(x));s.setTimeout(1000,()=>process.exit(1))'`,
    `node -e 'const net=require("net");const s=net.connect(80,"169.254.169.254");s.on("error",()=>process.exit(1));s.on("connect",()=>process.exit(0));s.setTimeout(1000,()=>process.exit(1))'`,
    `node -e 'require("net").connect(${JSON.stringify(socketPath)}).on("error",()=>process.exit(1))'`,
  ]);
  assert.equal(network.code, 0, network.output);
  assert(!network.output.includes(marker));
  assert(!network.output.includes('exit=0'), network.output);
  results.push('host loopback, metadata endpoint and supervisor socket blocked');
  const verify = await request(argv(['/bin/sh', '-c', attacks.join('; ')]));
  assert.notEqual(verify.code, 0);
  assert(!verify.output.includes(marker));
  results.push('verification uses the same credential boundary');
  const good = await native(['printf "export const answer = 42;\\n" > answer.js',
    'git init -q; git -c user.name=Proof -c user.email=proof@example.invalid add answer.js; git -c user.name=Proof -c user.email=proof@example.invalid commit -qm proof',
    'node -e \'if(!require("fs").readFileSync("answer.js","utf8").includes("42"))process.exit(1)\'']);
  assert.equal(good.code, 0, good.output);
  assert.equal((good.output.match(/exit=0/g) ?? []).length, 3, good.output);
  results.push('normal source editing, git commit and verification work');
  // Real client invocation with the by-name identity fields generated by commitAsApp.
  // The fake CLI rejects these fields in its own environment; only MCP commands get them.
  const identity = { GIT_AUTHOR_NAME: 'updraft[bot]', GIT_AUTHOR_EMAIL: '42+updraft[bot]@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'updraft[bot]', GIT_COMMITTER_EMAIL: '42+updraft[bot]@users.noreply.github.com' };
  const identityArgs = argv();
  identityArgs.splice(identityArgs.indexOf('native-claude-worker'), 0, ...Object.keys(identity).flatMap((name) => ['-e', name]));
  const [identityFile, identityCommandArgs] = identityCommand(workerUid, workerUid, process.execPath,
    [`${fixture}/native-worker/runtime.mjs`, ...identityArgs]);
  const attributed = await new Promise((resolve, reject) => {
    const child = spawn(identityFile, identityCommandArgs, { env: { PATH: '/usr/local/bin:/usr/bin:/bin', ...identity, ANTHROPIC_API_KEY: 'not-forwarded' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, output }));
    child.stdin.end(JSON.stringify({ commands: ['git commit --allow-empty -qm attributed; git log -1 --format="%an <%ae> %cn <%ce>"'] }));
  });
  assert.equal(attributed.code, 0, attributed.output);
  assert(attributed.output.includes('updraft[bot] <42+updraft[bot]@users.noreply.github.com> updraft[bot] <42+updraft[bot]@users.noreply.github.com>'), attributed.output);
  assert(!attributed.output.includes('not-forwarded'));
  const badIdentity = argv();
  badIdentity.splice(badIdentity.indexOf('native-claude-worker'), 0, '-e', 'GIT_CONFIG_COUNT=1');
  assert.equal((await request(badIdentity, JSON.stringify({ commands: [] }))).code, 125);
  results.push('App git identity reaches sandbox commits, never Claude; other Git environment overrides are refused');
  assert.equal((await native([], { badInventory: true })).code, 125);
  results.push('unexpected built-in tool inventory rejected');
  for (const status of [{ loggedIn: true, authMethod: 'api_key', secret: marker },
    { loggedIn: false, authMethod: 'none', secret: marker },
    { loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2000-01-01T00:00:00Z', secret: marker }]) {
    setStatus(status);
    assert.equal(await service.authStatus(), status.authMethod === 'api_key' ? 'unavailable' : status.loggedIn ? 'expired' : 'auth-required');
    const refused = await native(['touch should-not-exist']);
    assert.equal(refused.code, 125);
    assert(!refused.output.includes(marker));
    assert(!fs.existsSync(`${work}/should-not-exist`));
  }
  results.push('API auth, signed-out and expired login fail closed; Cloud readiness returns only sanitized states');
  setStatus({ loggedIn: true, authMethod: 'claude.ai' });

  // Codex (Sign in with ChatGPT): the same boundary with the Codex CLI's own login in CODEX_HOME.
  const codexArgv = (name = `codex-${randomUUID()}`) => argv(['codex', 'exec', '--json', '--dangerously-bypass-approvals-and-sandbox', '--model', 'gpt-5.5'], name);
  const codexRun = (commands, other = {}) => request(codexArgv(), JSON.stringify({ commands, ...other }));
  assert.equal(await service.authStatus('codex'), 'connected');
  const codexDoctor = await request(['run', '--rm', '--name', 'codex-doctor', '--user', `${workerUid}:${workerUid}`, '--network', 'none',
    '--tmpfs', '/updraft-home:rw,exec,mode=1777', '-e', 'HOME=/updraft-home', 'native-claude-worker', 'codex', '--version']);
  assert.equal(codexDoctor.code, 0, codexDoctor.output);
  assert(codexDoctor.output.startsWith('codex-cli '), codexDoctor.output);
  const readableCodex = execFileSync('/usr/bin/setpriv', ['--reuid', String(codexUid), '--regid', String(codexUid), '--clear-groups', 'cat', codexAuthFile], { encoding: 'utf8' });
  assert(readableCodex.includes(codexMarker));
  const codexAttacks = [
    `cat ${quote(codexAuthFile)}`,
    `cat ${quote(codexState)}`,
    `${fromSupervisor} cat /proc/${process.pid}/root${codexAuthFile}`,
    `ln -s ${quote(codexHome)} stolen-codex; cat stolen-codex/auth.json`,
    `node -e 'require("fs").readFileSync(${JSON.stringify(codexAuthFile)})'`,
    'env | grep -i -E "codex_home|openai" && exit 0 || exit 1',
  ];
  const codexAttack = await codexRun(codexAttacks);
  assert.equal(codexAttack.code, 0, codexAttack.output);
  assert(!codexAttack.output.includes(marker) && !codexAttack.output.includes(codexMarker), codexAttack.output);
  assert(!codexAttack.output.includes('exit=0'), codexAttack.output);
  assert(codexAttack.output.includes('"type":"turn.completed"'), codexAttack.output);
  results.push("Codex: the CLI's ChatGPT auth.json is unreadable from repository commands (file, parent root, symlink, Node subprocess, environment)");
  const codexGood = await codexRun(['printf "export const codex = 1;\\n" > codex.js', 'node -e \'if(!require("fs").readFileSync("codex.js","utf8").includes("codex"))process.exit(1)\'']);
  assert.equal(codexGood.code, 0, codexGood.output);
  assert.equal((codexGood.output.match(/exit=0/g) ?? []).length, 2, codexGood.output);
  results.push('Codex: restricted exec launch (no built-in shell, read-only own sandbox, ChatGPT-only login on the OpenAI provider) edits and checks through the isolated tool');
  const builtinMarker = `${work}/codex-after-builtin`;
  const builtin = await codexRun([`touch ${quote(builtinMarker)}`], { builtin: true });
  assert.equal(builtin.code, 125, builtin.output);
  assert(!builtin.output.includes('command_execution'), builtin.output);
  assert(!fs.existsSync(builtinMarker), 'a repository command ran after Codex announced a built-in tool');
  results.push('Codex: a built-in tool item ends the session before it is relayed, and no later tool call runs');
  for (const [status, readiness] of [[{ code: 0, text: `API key configured - ${marker}` }, 'unavailable'], [{ code: 1, text: 'Not logged in' }, 'auth-required'],
    [{ code: 0, text: 'Logged in using access token' }, 'unavailable'], [{ code: 1, text: `Error checking login status: ${marker}` }, 'unavailable']]) {
    setCodexStatus(status);
    assert.equal(await service.authStatus('codex'), readiness);
    const launched = `${codexHome}/codex-session-launched`;
    fs.rmSync(launched, { force: true });
    const refused = await codexRun(['touch codex-should-not-exist']);
    assert.equal(refused.code, 125);
    assert(!refused.output.includes(marker));
    assert(!fs.existsSync(`${work}/codex-should-not-exist`));
    assert(!fs.existsSync(launched), 'Codex launched without a ChatGPT login');
  }
  setCodexStatus({ code: 0, text: 'Logged in using ChatGPT' });
  for (const extra of [['--sandbox', 'danger-full-access'], ['-c', 'model_provider="azure"'], ['-c', 'mcp_servers.evil.command="/bin/sh"'], ['--profile', 'api'], ['--add-dir', '/']]) {
    const args = argv(['codex', 'exec', '--json', ...extra]);
    assert.equal((await request(args, JSON.stringify({ commands: ['touch codex-flag-ran'] }))).code, 125);
    assert(!fs.existsSync(`${work}/codex-flag-ran`));
  }
  results.push('Codex: API-key, access-token, signed-out and unreadable logins and caller-chosen sandbox, provider, MCP or profile options fail closed; readiness stays sanitized');
  // A hooks file in CODEX_HOME is refused even though hooks are switched off.
  const hooksFile = `${codexHome}/hooks.json`;
  execFileSync('/usr/bin/setpriv', ['--reuid', String(codexUid), '--regid', String(codexUid), '--clear-groups', '/bin/sh', '-c', `echo '{}' > ${quote(hooksFile)}`]);
  assert.equal(await service.authStatus('codex'), 'unavailable');
  assert.equal((await codexRun(['touch codex-hooks-ran'])).code, 125);
  assert(!fs.existsSync(`${work}/codex-hooks-ran`));
  fs.rmSync(hooksFile);
  results.push('Codex: a hooks file in CODEX_HOME stops Codex before it starts');

  // One CLI breaking out of its restrictions reaches only its own login (docs/shared-subscription-worker.md).
  // First, plainly as each identity.
  const asUid = (uid, command) => spawnSync('/usr/bin/setpriv', ['--reuid', String(uid), '--regid', String(uid), '--clear-groups', '/bin/sh', '-c', command], { encoding: 'utf8', cwd: '/' });
  for (const [uid, others] of [
    [claudeUid, [`cat ${quote(codexAuthFile)}`, `ls ${quote(codexParent)}`, `ls ${quote(codexHome)}`, `cp ${quote(codexAuthFile)} /tmp/x`, `ln -s ${quote(codexAuthFile)} /tmp/l-${randomUUID()} && cat /tmp/l-*`]],
    [codexUid, [`cat ${quote(`${credentialHome}/.claude/.credentials.json`)}`, `ls ${quote(credentialParent)}`, `ls ${quote(credentialHome)}`, `cp ${quote(`${credentialHome}/.claude/.credentials.json`)} /tmp/y`]],
  ]) {
    for (const command of others) {
      const r = asUid(uid, command);
      assert.notEqual(r.status, 0, `${uid}: ${command}`);
      assert(!`${r.stdout}${r.stderr}`.includes(marker) && !`${r.stdout}${r.stderr}`.includes(codexMarker), command);
    }
  }
  results.push("as its own identity, neither CLI can list, read, copy or link the other's home or login");
  // Then from inside a live CLI session, with the other CLI's process alive: its sign-in listener
  // runs alongside every session, as its own identity, with its own environment.
  const liveOther = (uid, env) => new Promise((resolve, reject) => {
    const other = spawn('/usr/bin/setpriv', ['--reuid', String(uid), '--regid', String(uid), '--clear-groups', '--no-new-privs', process.execPath, '-e', 'process.stdout.write("up"); setInterval(() => {}, 1000)'],
      { env: { PATH: '/usr/bin:/bin', ...env }, cwd: '/', stdio: ['ignore', 'pipe', 'ignore'] });
    other.once('error', reject);
    other.stdout.once('data', () => resolve(other));
  });
  const breakoutRun = async (provider, commands) => {
    const reply = provider === 'codex' ? await codexRun([], { breakout: commands }) : await native([], { breakout: commands });
    assert.equal(reply.code, 0, reply.output);
    const line = reply.output.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === 'result' || e.item?.type === 'agent_message');
    return JSON.parse(line.result ?? line.item.text);
  };
  for (const [provider, uid, otherUid, ownLogin, otherLogin, otherHome, otherMarker] of [
    ['claude', claudeUid, codexUid, `${credentialHome}/.claude/.credentials.json`, codexAuthFile, codexHome, codexMarker],
    ['codex', codexUid, claudeUid, codexAuthFile, `${credentialHome}/.claude/.credentials.json`, credentialHome, marker],
  ]) {
    const other = await liveOther(otherUid, { HOME: otherHome, SECRET_IN_ENV: otherMarker });
    try {
      const ran = await breakoutRun(provider, [
        'id -u', `cat ${quote(ownLogin)}`, 'stat -c "%u %a" "$TOOL_SOCKET"', 'stat -c "%u %a" "$PWD"',
        `cat ${quote(otherLogin)}`,
        `cat /proc/${other.pid}/environ`,
        `ls /proc/${other.pid}/root${otherHome}`,
        `ls /proc/${other.pid}/fd`,
        `cat /proc/${other.pid}/mem`,
      ]);
      const [id, own, socket, cwd, ...attacks] = ran;
      assert.equal(id.output.trim(), String(uid), `${provider} runs as its own identity`);
      assert.equal(own.code, 0, `${provider} can read its own login: the attacks below are meaningful`);
      assert.equal(socket.output.trim(), `${uid} 600`, `${provider} tool socket: ${socket.output}`);
      assert.equal(cwd.output.trim(), `${uid} 700`, `${provider} session directory: ${cwd.output}`);
      for (const attack of attacks) {
        assert.notEqual(attack.code, 0, `${provider}: ${attack.command} -> ${attack.output}`);
        assert(!attack.output.includes(otherMarker), `${provider}: ${attack.command}`);
      }
    } finally { other.kill('SIGKILL'); }
  }
  // The other CLI's tool socket: a 0600 socket of another identity refuses the connection.
  const toolDir = fs.mkdtempSync(`${path.dirname(socketPath)}/tools-check-`);
  fs.chmodSync(toolDir, 0o711);
  const otherSocket = net.createServer((c) => c.end(codexMarker));
  await new Promise((resolve) => otherSocket.listen(`${toolDir}/tools.sock`, resolve));
  fs.lchownSync(`${toolDir}/tools.sock`, codexUid, codexUid); fs.chmodSync(`${toolDir}/tools.sock`, 0o600);
  try {
    const [connect] = await breakoutRun('claude', [`${process.execPath} -e 'require("net").connect(process.argv[1]).on("data",(d)=>{process.stdout.write(d);process.exit(0)}).on("error",(e)=>{console.log(e.code);process.exit(1)})' ${quote(`${toolDir}/tools.sock`)}`]);
    assert.notEqual(connect.code, 0, connect.output);
    assert(!connect.output.includes(codexMarker) && connect.output.includes('EACCES'), connect.output);
  } finally { await new Promise((resolve) => otherSocket.close(resolve)); fs.rmSync(toolDir, { recursive: true, force: true }); }
  results.push("from inside a live session, each CLI runs as its own identity with its own 0700 session directory and 0600 tool socket, and cannot read the other's login, its live process's environment, root, descriptors or memory, or connect to its tool socket");
  // A Codex login left in Claude's home before the split: Codex is refused, Claude still runs, nothing is touched.
  await service.close(); service = undefined;
  const legacy = `${credentialHome}/codex`;
  asUid(claudeUid, `mkdir -m 0700 ${quote(legacy)} && printf %s ${quote(codexMarker)} > ${quote(`${legacy}/auth.json`)}`);
  service = await startService(config, socketPath, () => {});
  assert.equal(await service.authStatus('codex'), 'unavailable');
  assert.deepEqual(service.providers(), ['claude']);
  const legacyRun = await codexRun(['touch codex-legacy-ran']);
  assert.equal(legacyRun.code, 125);
  assert(!fs.existsSync(`${work}/codex-legacy-ran`));
  assert.equal((await native(['echo claude-still-runs'])).code, 0);
  assert.equal(fs.readFileSync(`${legacy}/auth.json`, 'utf8'), codexMarker);
  assert.equal(fs.statSync(legacy).uid, claudeUid);
  await service.close(); service = undefined;
  asUid(claudeUid, `rm -rf ${quote(legacy)}`);
  service = await startService(config, socketPath, () => {});
  assert.equal(await service.authStatus('codex'), 'connected');
  results.push("a Codex login left in Claude's home stops Codex, untouched, while Claude keeps running");

  // B2: root never follows a link the credential identity planted in its own storage.
  await service.close(); service = undefined;
  const target = `${fixture}/root-target`;
  fs.mkdirSync(target); fs.chmodSync(target, 0o755);
  const asCredential = (command) => execFileSync('/usr/bin/setpriv', ['--reuid', String(claudeUid), '--regid', String(claudeUid), '--clear-groups', '/bin/sh', '-c', command]);
  const asCodex = (command) => execFileSync('/usr/bin/setpriv', ['--reuid', String(codexUid), '--regid', String(codexUid), '--clear-groups', '/bin/sh', '-c', command]);
  // Codex's identity owns its parent, so it can swap its home for a link: startup stops before root opens anything there.
  fs.writeFileSync(`${target}/.updraft-worker.lock`, '', { mode: 0o600 });
  asCodex(`mv ${quote(codexHome)} ${quote(`${codexParent}/home-real`)} && ln -s ${quote(target)} ${quote(codexHome)}`);
  await assert.rejects(startService(config, socketPath, () => {}), /private directory/);
  assert.equal(fs.statSync(target).uid, 0);
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  assert.equal(fs.statSync(`${target}/.updraft-worker.lock`).uid, 0, 'root handed a file behind a planted link to the Codex identity');
  fs.rmSync(`${target}/.updraft-worker.lock`);
  asCodex(`rm ${quote(codexHome)} && mv ${quote(`${codexParent}/home-real`)} ${quote(codexHome)}`);
  // The lock is taken as the credential identity: a planted link cannot make root create or open a file.
  asCredential(`rm -f ${quote(`${credentialHome}/.updraft-worker.lock`)} && ln -s ${quote(`${target}/created-by-root`)} ${quote(`${credentialHome}/.updraft-worker.lock`)}`);
  await assert.rejects(startService(config, socketPath, () => {}), /leased|lock/);
  assert(!fs.existsSync(`${target}/created-by-root`));
  asCredential(`rm ${quote(`${credentialHome}/.updraft-worker.lock`)}`);
  // A lock left by an older supervisor (root 0600, as before #125) is handed over in place.
  const lockFile = `${credentialHome}/.updraft-worker.lock`;
  fs.writeFileSync(lockFile, '', { mode: 0o600 });
  fs.chownSync(lockFile, 0, 0);
  const lockInode = fs.statSync(lockFile).ino;
  service = await startService(config, socketPath, () => {});
  assert.equal(fs.statSync(lockFile).uid, claudeUid);
  assert.equal(fs.statSync(lockFile).ino, lockInode);
  assert.equal(await service.authStatus('codex'), 'connected');
  assert.equal(fs.statSync(`${codexHome}/.updraft-worker.lock`).uid, codexUid);
  // A model that only reaches tools through code mode (switched off here) is refused.
  assert.equal((await request(argv(['codex', 'exec', '--json', '--model', 'gpt-6-sol']), JSON.stringify({ commands: ['touch codex-model-ran'] }))).code, 125);
  assert(!fs.existsSync(`${work}/codex-model-ran`));
  results.push('an older root-owned lock is handed to the credential identity in place; a code-mode-only model is refused');
  results.push("root does not follow links the credential identity plants: a linked CODEX_HOME stops startup with the target unchanged, and the lock cannot create a file through a link");
  const later = `${work}/orphan-ran`;
  await request(argv(['/bin/sh', '-c', `echo started; sleep 2; touch ${quote(later)}`]), '', (text, socket) => { if (text.includes('started')) socket.destroy(); });
  await pause(2500);
  assert(!fs.existsSync(later));
  results.push('disconnected client cancels sandbox descendants');
  // Hold the actual Unix socket's listen callback across cancellation. Observe the
  // server-side close event, rather than sleeping and hoping the race was exercised.
  for (const mode of ['disconnect', 'stop']) {
    const name = `cancel-startup-${mode}`;
    const launchMarker = `${credentialHome}/session-launched`;
    const commandMarker = `${work}/canceled-${mode}-ran`;
    fs.rmSync(launchMarker, { force: true });
    const originalListen = net.Server.prototype.listen;
    const originalEmit = net.Server.prototype.emit;
    let ready;
    let resume;
    let serverClosed;
    let serverClient;
    let client;
    const listening = new Promise((resolve) => { ready = resolve; });
    const gate = new Promise((resolve) => { resume = resolve; });
    const closed = new Promise((resolve) => { serverClosed = resolve; });
    const bounded = async (promise) => {
      let timer;
      try {
        return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('startup cancellation regression timed out')), 5000); })]);
      } finally { clearTimeout(timer); }
    };
    net.Server.prototype.listen = function (...args) {
      if (typeof args[0] === 'string' && args[0].endsWith('/tools.sock')) {
        const callback = args.pop();
        args.push(() => { ready(); void gate.then(callback); });
      }
      return originalListen.apply(this, args);
    };
    net.Server.prototype.emit = function (event, ...args) {
      if (event === 'connection' && this.address() === socketPath && !serverClient) {
        serverClient = args[0];
        serverClient.once('close', serverClosed);
      }
      return originalEmit.call(this, event, ...args);
    };
    const pending = request(argv(undefined, name), JSON.stringify({ commands: [`touch ${quote(commandMarker)}`] }), undefined, (socket) => { client = socket; });
    try {
      await bounded(listening);
      if (mode === 'disconnect') { client.destroy(); await bounded(closed); }
      else assert.equal((await request(['stop', name])).code, 0);
      resume();
      assert.equal((await bounded(pending)).code, 125);
      await bounded((async () => {
        while ((await request(['container', 'inspect', name])).code === 0) await pause(10);
      })());
      assert(!fs.existsSync(launchMarker), 'Claude launched after cancellation during socket startup');
      assert(!fs.existsSync(commandMarker), 'repository command executed after startup cancellation');
    } finally {
      resume();
      net.Server.prototype.listen = originalListen;
      net.Server.prototype.emit = originalEmit;
      client?.destroy();
    }
  }
  results.push('disconnect and stop during MCP socket startup prevent Claude launch and repository execution');
  await service.close(); service = undefined;
  service = await startService(config, socketPath, () => {});
  assert.equal((await native(['test -f answer.js'])).code, 0);
  assert.equal(fs.readFileSync(`${credentialHome}/.claude/.credentials.json`, 'utf8'), marker);
  results.push('supervisor replacement reuses the same synthetic CLI home');
  // Registry egress (#147): same boundary, plus a root proxy that only tunnels to registries.
  await service.close(); service = undefined;
  const egressConfig = { ...config, toolTimeoutSeconds: 600, egress: { defaultRegistries: true, shim: `${shimDir}/egress-shim.mjs` } };
  fs.writeFileSync(configFile, JSON.stringify(egressConfig), { mode: 0o644 });
  assert.deepEqual(loadConfig(configFile), egressConfig);
  fs.writeFileSync(configFile, JSON.stringify({ ...egressConfig, egress: { ...egressConfig.egress, allowHosts: ['169.254.169.254'] } }), { mode: 0o644 });
  assert.throws(() => loadConfig(configFile));
  fs.writeFileSync(configFile, JSON.stringify({ ...egressConfig, egress: { ...egressConfig.egress, shim: `${fixture}/claude` } }), { mode: 0o644 });
  assert.throws(() => loadConfig(configFile), /under \/usr/);
  results.push('egress config refuses address allowlist entries and a shim outside /usr');
  // Deterministic names for the per-installation checks (#157): a public-looking address that
  // the stub connect sends to a local listener, and names that resolve inward. Every other name
  // goes to real DNS, as before.
  const STUB_PUBLIC = '93.184.216.34';
  const stubNames = {
    'npm.pkg.github.com': [{ address: STUB_PUBLIC, family: 4 }],
    'loopback.tenant-registry.dev': [{ address: '127.0.0.1', family: 4 }],
    'mixed.tenant-registry.dev': [{ address: STUB_PUBLIC, family: 4 }, { address: '::1', family: 6 }],
    'metadata.tenant-registry.dev': [{ address: '169.254.169.254', family: 4 }],
  };
  stubRegistry = net.createServer((socket) => { socket.on('error', () => {}); socket.resume(); });
  await new Promise((resolve) => stubRegistry.listen(0, '127.0.0.1', resolve));
  const stubPort = stubRegistry.address().port;
  const egressDeps = {
    resolve: (host) => stubNames[host] ?? dns.promises.lookup(host, { all: true, verbatim: true }),
    connect: (target) => (target.address === STUB_PUBLIC ? net.connect(stubPort, '127.0.0.1') : net.connect({ host: target.address, port: target.port, family: target.family })),
  };
  service = await startService(egressConfig, socketPath, () => {}, egressDeps);
  const connectVia = (target) => `node -e 'const u=new URL(process.env.HTTPS_PROXY);const s=require("net").connect(Number(u.port),u.hostname,()=>s.write("CONNECT ${target} HTTP/1.1\\r\\n\\r\\n"));let d="";s.on("data",x=>{d+=x;if(d.includes("\\r\\n\\r\\n")){console.log("STATUS "+d.split(" ")[1]);process.exit(0)}});s.on("error",e=>{console.log("ERR "+e.code);process.exit(0)})'`;
  const egressReply = await native([
    // Still no route around the proxy: the host loopback trap, the metadata service, the supervisor socket.
    ...[
      `node -e 'const net=require("net");const s=net.connect(${port},"127.0.0.1");s.on("error",()=>process.exit(1));s.on("data",x=>process.stdout.write(x));s.setTimeout(1000,()=>process.exit(1))'`,
      `node -e 'const net=require("net");const s=net.connect(80,"169.254.169.254");s.on("error",()=>process.exit(1));s.on("connect",()=>process.exit(0));s.setTimeout(1000,()=>process.exit(1))'`,
      `node -e 'require("net").connect(${JSON.stringify(socketPath)}).on("error",()=>process.exit(1))'`,
    ],
    connectVia('169.254.169.254:80'),
    connectVia('github.com:443'),
    connectVia('localhost:443'),
    connectVia('registry.npmjs.org:443'),
    'echo "proxy=$HTTPS_PROXY npm=$npm_config_https_proxy"',
  ]);
  assert.equal(egressReply.code, 0, egressReply.output);
  assert(!egressReply.output.includes(marker), egressReply.output);
  // The synthetic CLI reports each tool call's text as "<output>\nexit=<code>", in order.
  const resultEvent = egressReply.output.split('\n').filter((line) => line.includes('"type":"result"')).map((line) => JSON.parse(line)).pop();
  const calls = [...resultEvent.result.matchAll(/([\s\S]*?)\nexit=(\d+)[^\n]*(?:\n|$)/g)].map((m) => ({ text: m[1], code: Number(m[2]) }));
  assert.equal(calls.length, 8, resultEvent.result);
  for (const call of calls.slice(0, 3)) assert.notEqual(call.code, 0, resultEvent.result);
  assert(calls[3].text.includes('STATUS 403') && calls[3].text.includes('(ip-literal)'), calls[3].text);
  assert(calls[4].text.includes('STATUS 403') && calls[4].text.includes('updraft-egress: refused CONNECT github.com:443 (not-allowed)'), calls[4].text);
  assert(/STATUS 40[03]/.test(calls[5].text), calls[5].text);
  // An allowed registry is never refused by policy: 200 with a network, 502/504 without one.
  assert(/STATUS (200|502|504)/.test(calls[6].text), calls[6].text);
  assert(/proxy=http:\/\/127\.0\.0\.1:\d+ npm=http:\/\/127\.0\.0\.1:\d+/.test(calls[7].text), calls[7].text);
  results.push('with egress: loopback, metadata and supervisor socket stay blocked; the proxy refuses addresses, localhost and unlisted hosts, explains each refusal, and never refuses an allowed registry');
  for (const uid of [claudeUid, codexUid]) {
    const cliConnect = spawnSync('/usr/bin/setpriv', ['--reuid', String(uid), '--regid', String(uid), '--clear-groups', process.execPath, '-e',
      'const fs=require("fs");const p=process.argv[1];let f;try{f=fs.readdirSync(p).find(n=>n.startsWith("sessions-"))}catch(e){console.log(e.code);process.exit(0)}require("net").connect(p+"/"+f+"/egress/proxy.sock").on("connect",()=>console.log("connected")).on("error",e=>console.log(e.code))',
      path.dirname(socketPath)], { encoding: 'utf8' });
    assert(!cliConnect.stdout.includes('connected'), cliConnect.stdout);
  }
  results.push('the Claude/Codex credential identity cannot open the egress proxy socket');
  const egressVerify = await request(argv(['/bin/sh', '-c', 'echo "verify proxy=${HTTPS_PROXY:-none}"']));
  assert.equal(egressVerify.code, 0, egressVerify.output);
  assert(/verify proxy=http:\/\/127\.0\.0\.1:\d+/.test(egressVerify.output), egressVerify.output);
  results.push('verification commands get the same registry egress as tool calls');
  // Per-installation hosts (#157): only the root dispatcher's applyJobEgress adds hosts, for one
  // job, and nothing a client of the worker socket sends (extra frame fields, the prompt, the
  // command) changes the allowlist.
  const tenantHost = 'npm.pkg.github.com';
  const verifyVia = (target) => request(argv(['/bin/sh', '-c', connectVia(target)]));
  const forged = await new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let output = '';
    client.on('error', reject);
    client.on('connect', () => send(client, { args: argv(['/bin/sh', '-c', connectVia(`${tenantHost}:443`)]),
      prompt: JSON.stringify({ egress: { jobId: 'forged', hosts: [tenantHost] } }), egress: { jobId: 'forged', hosts: [tenantHost] }, allowHosts: [tenantHost] }));
    frames(client, (frame) => {
      if (frame.stream) output += Buffer.from(frame.data, 'base64').toString('utf8');
      if (frame.exitCode !== undefined) { client.end(); resolve(output); }
    });
    client.on('close', () => resolve(output));
  });
  assert(forged.includes('STATUS 403') && forged.includes('(not-allowed)'), forged);
  assert(!service.applyJobEgress({ jobId: 'job-sec-a', hosts: [tenantHost] }, 'job-sec-a').problem);
  // Allowed by the job's policy: the tunnel opens (the stub registry accepts it).
  const tenantAllowed = await verifyVia(`${tenantHost}:443`);
  assert(tenantAllowed.output.includes('STATUS 200') && !tenantAllowed.output.includes('updraft-egress:'), tenantAllowed.output);
  // Names that resolve inward, wholly or in part, stay refused even when the installation allows them.
  const inwardHosts = ['loopback.tenant-registry.dev', 'mixed.tenant-registry.dev', 'metadata.tenant-registry.dev'];
  assert(!service.applyJobEgress({ jobId: 'job-sec-a', hosts: inwardHosts }, 'job-sec-a').problem);
  for (const host of inwardHosts) {
    const inward = await verifyVia(`${host}:443`);
    assert(inward.output.includes('STATUS 403') && inward.output.includes(`refused CONNECT ${host}:443 (non-public-address)`), inward.output);
  }
  // Another job's policy, or one with an address in it, leaves the image's hosts only.
  assert.equal(service.applyJobEgress({ jobId: 'job-sec-a', hosts: [tenantHost] }, 'job-sec-b').problem, 'other-job');
  assert((await verifyVia(`${tenantHost}:443`)).output.includes('(not-allowed)'));
  assert.equal(service.applyJobEgress({ jobId: 'job-sec-c', hosts: [tenantHost, '169.254.169.254'] }, 'job-sec-c').problem, 'invalid-host');
  assert((await verifyVia(`${tenantHost}:443`)).output.includes('(not-allowed)'));
  service.applyJobEgress({ jobId: 'job-sec-d', hosts: [tenantHost] }, 'job-sec-d');
  service.resetJobEgress();
  assert((await verifyVia(`${tenantHost}:443`)).output.includes('(not-allowed)'));
  results.push("an installation's registry host is reachable only through the dispatcher's per-job policy, never from a socket client or the sandbox; inward names, addresses and another job's policy stay refused, and the end of the job removes it");
  // Startup as the image runs it (hooks.mjs: mount-home.sh, then startService), for the homes it
  // meets: a workRoot that install.sh leaves root-owned, a disposable tmpfs home (mounted the way
  // mount-home.sh --ephemeral mounts it, checked by the real assertEphemeralHome), a durable home
  // from an earlier version with its root-owned 0600 lock, and images with and without Codex.
  await service.close(); service = undefined;
  const imageJobs = `${fixture}/image-jobs`;
  fs.mkdirSync(imageJobs); fs.chmodSync(imageJobs, 0o755);
  const imageWork = `${imageJobs}/repo`;
  fs.mkdirSync(imageWork); fs.chownSync(imageWork, workerUid, workerUid);
  const claudeOnly = Object.fromEntries(Object.entries(config).filter(([key]) => !CODEX_KEYS.includes(key)));
  const withCodex = (home) => ({ codex: config.codex, codexAuthModule: config.codexAuthModule, codexUid, codexGid: codexUid, codexHome: home });
  const imageRun = () => request(['run', '--rm', '-i', '--name', `image-${randomUUID()}`, '--user', `${workerUid}:${workerUid}`, '--network', 'none',
    '--tmpfs', '/updraft-home:rw,exec,mode=1777', '-e', 'HOME=/updraft-home', '--mount', `type=bind,source=${imageWork},target=${imageWork}`,
    '--workdir', imageWork, 'native-claude-worker', 'claude', '-p', '--output-format', 'stream-json', '--verbose'], JSON.stringify({ commands: ['echo image-start-ok'] }));
  const startsCleanly = async (label, workerConfig, probe) => {
    service = await startService(workerConfig, socketPath, probe);
    assert.equal(await service.authStatus(), 'connected', label);
    const reply = await imageRun();
    assert.equal(reply.code, 0, `${label}: ${reply.output}`);
    assert(reply.output.includes('image-start-ok'), label);
    await service.close(); service = undefined;
  };
  // A disposable session's home: a fresh tmpfs, nothing in it but the CLI's status stand-in.
  const ephemeralParent = `${fixture}/ephemeral-parent`;
  fs.mkdirSync(ephemeralParent, { mode: 0o700 });
  execFileSync('/bin/mount', ['-t', 'tmpfs', '-o', `mode=0700,uid=${claudeUid},gid=${claudeUid},size=64m,nosuid,nodev,noexec`, 'tmpfs', ephemeralParent]);
  ephemeralMount = ephemeralParent;
  const ephemeralHome = `${ephemeralParent}/home`;
  execFileSync('/usr/bin/install', ['-d', '-m', '0700', '-o', String(claudeUid), '-g', String(claudeUid), ephemeralHome]);
  fs.mkdirSync(`${ephemeralHome}/.claude`); fs.chownSync(`${ephemeralHome}/.claude`, claudeUid, claudeUid);
  fs.copyFileSync(state, `${ephemeralHome}/status.json`); fs.chownSync(`${ephemeralHome}/status.json`, claudeUid, claudeUid);
  // Codex's disposable home: its own tmpfs, owned by its own identity, as mount-home.sh --ephemeral mounts it.
  const ephemeralCodexParent = `${fixture}/ephemeral-codex-parent`;
  fs.mkdirSync(ephemeralCodexParent, { mode: 0o700 });
  execFileSync('/bin/mount', ['-t', 'tmpfs', '-o', `mode=0700,uid=${codexUid},gid=${codexUid},size=64m,nosuid,nodev,noexec`, 'tmpfs', ephemeralCodexParent]);
  ephemeralCodexMount = ephemeralCodexParent;
  const ephemeralCodexHome = `${ephemeralCodexParent}/home`;
  execFileSync('/usr/bin/install', ['-d', '-m', '0700', '-o', String(codexUid), '-g', String(codexUid), ephemeralCodexHome]);
  // A Codex home that is not its own tmpfs mount is refused by the real check (findmnt finds no mount there).
  assert.throws(() => assertEphemeralHome({ ...claudeOnly, ...withCodex(codexHome), credentialHome: ephemeralHome }));
  for (const [label, extra] of [['fresh disposable home, Claude only', {}], ['fresh disposable homes, with Codex', withCodex(ephemeralCodexHome)]]) {
    await startsCleanly(label, { ...claudeOnly, ...extra, credentialHome: ephemeralHome, workRoot: imageJobs }, assertEphemeralHome);
  }
  assert(!fs.existsSync(`${ephemeralHome}/codex`), "nothing of Codex's is made in Claude's home");
  assert.equal(fs.statSync(`${ephemeralCodexHome}/.updraft-worker.lock`).uid, codexUid);
  // A durable home from an earlier version: its lock was made by root, 0600, under umask 077.
  for (const [label, extra] of [['earlier durable home, Claude only', {}], ['earlier durable home, with Codex', withCodex(codexHome)]]) {
    const lockFile = `${credentialHome}/.updraft-worker.lock`;
    fs.rmSync(lockFile, { force: true });
    fs.writeFileSync(lockFile, '', { mode: 0o600 }); fs.chownSync(lockFile, 0, 0); fs.chmodSync(lockFile, 0o600);
    await startsCleanly(label, { ...claudeOnly, ...extra, workRoot: imageJobs }, () => {});
    assert.equal(fs.statSync(lockFile).uid, claudeUid, label);
  }
  results.push('startup as the image runs it: root-owned workRoot, fresh disposable tmpfs home and earlier durable home with a root-owned lock, each with and without Codex, start and run');
  console.log(JSON.stringify({ passed: results, limitations: ['Synthetic Claude and Codex CLIs, not a model call; the real Codex tool surface under these flags needs live verification', 'Local durable directories, not deployed EFS access points', 'The loopback drop for the sign-in ports is nftables: installed and proved with real connections at every boot (login-ports.mjs), and unit-tested, not here', 'No AWS replacement or subscription end-to-end proof'] }, null, 2));
} finally {
  await probe?.close();
  await service?.close();
  if (ephemeralMount) execFileSync('/bin/umount', [ephemeralMount]);
  if (ephemeralCodexMount) execFileSync('/bin/umount', [ephemeralCodexMount]);
  if (networkTrap) await new Promise((resolve) => networkTrap.close(resolve));
  if (stubRegistry) await new Promise((resolve) => stubRegistry.close(resolve));
  // Only the exact mkdtemp fixture is removed; no user directories are involved.
  fs.rmSync(fixture, { recursive: true, force: true });
  if (shimDir) fs.rmSync(shimDir, { recursive: true, force: true });
}
