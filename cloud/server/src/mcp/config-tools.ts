import { z } from 'zod';
import { CEILINGS, type ConfigIssue } from '../tenants/config.js';
import type { ConsoleConfig } from '../tenants/console.js';
import { ToolError } from './backend.js';
import {
  assignTeam, describeChanges, removeAgent, removeRepository, removeTeam, removeWorkflow, setAgent, setAllowedActors, setRepository, setTeam,
  setWorkflow, teamView, type Prompts,
} from './config-edits.js';
import { READ, WRITE, DESTRUCTIVE, type ScopedRegistrar, type ToolContext } from './server.js';

/**
 * The configuration tools (area `config`): agents, teams (the configuration's pools), workflows
 * (the labels that start work, and who codes and reviews), repositories, who may start work, and
 * the installation's telemetry, package registries and subscription routing.
 *
 * A change is never published by surprise. Every change tool loads the active settings through
 * the console's own route, makes only the change asked for, and then:
 *
 *  - without `confirm`, previews it (the same validation a publish runs) and returns what would
 *    change, any problems, and the `base_version` it was made against, publishing nothing;
 *  - with `confirm: true` and that `base_version` (required; `null` for a first version),
 *    publishes it as a new version, refused if another version was published since, or if it
 *    turns auto-merge on without `confirm_auto_merge`.
 *
 * Each published version records who published it, as from an AI assistant (config-service.ts).
 */

type Row = Record<string, unknown>;
interface ConfigView {
  activeVersion: number | null;
  source: 'console' | 'tenant' | 'none';
  config: ConsoleConfig;
  notices: string[];
  agentKeys: Record<string, boolean>;
  defaults: { prompts: Prompts };
}

const KEY_FOR: Record<string, string> = { claude: 'ANTHROPIC_API_KEY', codex: 'CODEX_API_KEY', kiro: 'KIRO_API_KEY', vibe: 'MISTRAL_API_KEY' };

const installationId = z.number().int().positive().optional()
  .describe('The installation id, from list_installations. Leave it out when the person has only one installation.');
const name = (what: string) => z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).describe(`The ${what}'s name: lower-case letters, digits and "-", at most 40`);
const login = z.string().regex(/^@?[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/);
const repository = z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/).describe('owner/name');
const provider = z.enum(['claude', 'codex', 'kiro', 'vibe']).describe('claude (Claude Code), codex (Codex), kiro (Kiro) or vibe (Mistral Vibe)');
const confirmShape = {
  confirm: z.boolean().optional().describe('false or left out: preview only, nothing is published. true: publish, after the person has seen the preview and agreed'),
  base_version: z.number().int().positive().nullable().optional().describe('Required with confirm: true. The base_version the preview returned (null when there was no version yet): publishing is refused if another version was published since'),
};
const autoMergeConfirm = { confirm_auto_merge: z.boolean().optional().describe('Required (true) when the change turns auto-merge on for a repository: Updraft then merges pull requests its reviewer approves') };
const minutes = (what: string) => z.number().int().min(1).max(1440).nullable().optional().describe(`${what}, minutes; null: the default`);

const WHOLE_CONFIG = 'The whole settings object, as get_config returns under config. Optional concurrency: maxConcurrent (jobs at once, 1 to ' + CEILINGS.maxConcurrent + ', within the quota an admin gives the installation) ' +
  'and agents.<name>.maxConcurrent (jobs at once that can run that agent, 1 to ' + CEILINGS.agentMaxConcurrent + '; left out: only the global one applies)';
const NEXT = 'Nothing is published yet. Show the person these changes (and any problems); if they agree, call again with the same arguments plus confirm: true and this base_version.';

export function registerConfigTools(r: ScopedRegistrar, { backend }: ToolContext) {
  const get = (path: string, query?: Record<string, string | number | boolean | undefined>) => backend.request('GET', path, query ? { query } : {}) as Promise<Row>;
  const post = (path: string, json: unknown = {}) => backend.request('POST', path, { json }) as Promise<Row>;
  const put = (path: string, json: unknown) => backend.request('PUT', path, { json }) as Promise<Row>;

  let tenants: Promise<{ tenants: { installationId: number; accountLogin: string }[] }> | undefined;
  const base = async (id: number | undefined) => {
    if (id !== undefined) return `/v1/installations/${id}`;
    const { tenants: all } = await (tenants ??= get('/v1/github') as never);
    if (all.length === 1) return `/v1/installations/${all[0]!.installationId}`;
    if (all.length === 0) throw new ToolError('This person has no Updraft installations yet.');
    throw new ToolError(`Name the installation_id: ${all.map((t) => `${t.installationId} (${t.accountLogin})`).join(', ')}`);
  };

  const load = async (b: string): Promise<ConfigView> => {
    const view = (await get(`${b}/config`)) as unknown as ConfigView;
    if (view.source === 'tenant') {
      throw new ToolError("This installation's active configuration was written as a config document by an operator, which these tools cannot edit without replacing it. Change it in the console's full editor.");
    }
    return view;
  };

  /** Previews or publishes one change to the active settings (see the top of this file). */
  const change = async (
    installation: number | undefined,
    opts: { confirm?: boolean | undefined; base_version?: number | null | undefined; confirm_auto_merge?: boolean | undefined },
    edit: (config: ConsoleConfig, view: ConfigView) => ConsoleConfig,
  ) => {
    // A confirmation publishes only what the person saw: the change applied to the version the
    // preview was made against. Without that version it could be recomputed against one published
    // since, so it is refused before anything is read.
    if (opts.confirm === true && opts.base_version === undefined) {
      throw new ToolError('Publishing needs the base_version the preview returned (null if it said there was no version yet). Preview the change, show it to the person, then confirm with that base_version.');
    }
    const b = await base(installation);
    const view = await load(b);
    if (opts.base_version !== undefined && opts.base_version !== view.activeVersion) {
      throw new ToolError(`Version ${view.activeVersion ?? 'none'} was published since the preview (made against ${opts.base_version ?? 'none'}). Preview the change again and show it to the person.`);
    }
    const next = edit(view.config, view);
    const changes = describeChanges(view.config, next);
    if (changes.length === 0) return { changed: false, activeVersion: view.activeVersion, message: 'The configuration already says this: nothing to change.' };
    if (opts.confirm !== true) {
      const preview = await post(`${b}/config/preview`, { config: next });
      const ok = preview.ok === true;
      return {
        published: false, base_version: view.activeVersion, changes, valid: ok,
        ...(ok ? {} : { problems: (preview.errors as ConfigIssue[] | undefined) ?? [] }),
        warnings: (preview.warnings as ConfigIssue[] | undefined) ?? [],
        ...((preview.autoMergeTurnedOn as string[] | undefined)?.length ? { autoMergeTurnedOn: preview.autoMergeTurnedOn, needs: 'confirm_auto_merge: true' } : {}),
        ...(view.notices.length ? { notices: view.notices } : {}),
        next: ok ? NEXT : 'This change cannot be published as it is: fix the problems first (they name the setting each is about).',
      };
    }
    // The service refuses this too if another version was published after the check above.
    const out = await post(`${b}/config/publish`, { config: next, baseVersion: opts.base_version, confirmAutoMerge: opts.confirm_auto_merge === true });
    return { published: true, version: out.version, changes, warnings: out.warnings ?? [] };
  };

  // ---- read ----
  r.register('config', 'get_teams', {
    title: 'Agents, teams and workflows', annotations: READ, input: { installation_id: installationId },
    description: 'The active configuration as people talk about it: every agent (provider, model, effort, on or off, whether its API key is set, which teams it is on); ' +
      'every team (a named list of agents taken in turn) and which workflows use it to code or review; every workflow (its label, coding team, review and revision settings, repositories); ' +
      'every repository (on or paused, labels, auto-merge, CI, verify commands); and who may start work. Start here before changing the configuration.',
    run: async ({ installation_id }) => {
      const view = await load(await base(installation_id));
      return { activeVersion: view.activeVersion, ...teamView(view.config, view.agentKeys, KEY_FOR), ...(view.notices.length ? { notices: view.notices } : {}) };
    },
  });
  r.register('config', 'preview_config', {
    title: 'Preview a whole configuration', annotations: READ,
    input: { installation_id: installationId, config: z.record(z.string(), z.unknown()).describe(WHOLE_CONFIG) },
    description: 'Validate a whole configuration and see the YAML it compiles to, or every problem with the setting each is about. Publishes nothing.',
    run: async ({ installation_id, config }) => post(`${await base(installation_id)}/config/preview`, { config }),
  });
  r.register('config', 'get_agent_keys', {
    title: 'Agent key status', annotations: READ, input: { installation_id: installationId },
    description: "Which agent API keys are set, when each was last rotated and last used OK or refused. Never a key's value; keys are set only in the console.",
    run: async ({ installation_id }) => get(`${await base(installation_id)}/agent-keys`),
  });
  r.register('config', 'get_agent_models', {
    title: 'Models agents can use', annotations: READ, input: { installation_id: installationId },
    description: "The model ids each provider's key may use, for an agent's model in set_agent. Kiro: as kiro-cli listed them for this installation's KIRO_API_KEY after its last job (seenAt), with the CLI's default; empty until a Kiro job has run with the key. Read the note before relying on it.",
    run: async ({ installation_id }) => get(`${await base(installation_id)}/agent-models`),
  });
  r.register('config', 'get_telemetry', {
    title: 'Telemetry settings', annotations: READ, input: { installation_id: installationId },
    description: "Where agents' traces go, whether a key is set, whether prompt content is captured, and the last export.",
    run: async ({ installation_id }) => get(`${await base(installation_id)}/telemetry`),
  });
  r.register('config', 'get_package_registries', {
    title: 'Package registries', annotations: READ, input: { installation_id: installationId },
    description: 'The package registries subscription jobs may reach, the defaults, and whether this person may change them (owners only).',
    run: async ({ installation_id }) => get(`${await base(installation_id)}/package-registries`),
  });
  r.register('config', 'get_subscription', {
    title: 'Subscription routing', annotations: READ,
    input: { installation_id: installationId, provider: z.enum(['claude', 'codex']).describe('claude (a Claude plan) or codex (a ChatGPT plan)') },
    description: "Whether work runs on the installation's Claude or ChatGPT subscription instead of an API key, which labels it takes, and its worker's state. The worker runs one job at a time (activeJobId, queuedJobs); connectionPolicy limits worker sessions, not jobs: tenantLaunchesToday of tenantLaunchesPerDay, tenantLaunchesRemaining (what may still start today, the daily hours counted too), and concurrentSessions across the whole deployment.",
    run: async ({ installation_id, provider: p }) => get(`${await base(installation_id)}/${p}-subscription`),
  });

  // ---- agents ----
  r.register('config', 'set_agent', {
    title: 'Create or change an agent', annotations: WRITE,
    input: {
      installation_id: installationId, name: name('agent'),
      provider: provider.optional().describe('Required to create one. Changing it clears the model and effort'),
      model: z.string().max(100).optional().describe("Passed to the agent's CLI as its model; an empty string: the CLI's default. For Kiro, get_agent_models lists the ids this installation's key may use"),
      effort: z.string().max(100).optional().describe('Reasoning effort, such as low, medium or high; an empty string: the default'),
      enabled: z.boolean().optional().describe('false: never chosen, and its API key is not needed'),
      ...confirmShape,
    },
    description: 'Add an agent to the roster, or change its provider, model, effort or whether it is on. An agent runs only when a team it is on is used. Previews unless confirm is true.',
    run: async ({ installation_id, name: n, provider: p, model, effort, enabled, ...o }) =>
      change(installation_id, o, (c) => setAgent(c, n, { ...(p ? { provider: p } : {}), ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}), ...(enabled !== undefined ? { enabled } : {}) })),
  });
  r.register('config', 'remove_agent', {
    title: 'Remove an agent', annotations: DESTRUCTIVE, input: { installation_id: installationId, name: name('agent'), ...confirmShape },
    description: 'Remove an agent from the roster and from every team it is on. A team left empty is a problem the preview names. Previews unless confirm is true.',
    run: async ({ installation_id, name: n, ...o }) => change(installation_id, o, (c) => removeAgent(c, n)),
  });

  // ---- teams ----
  r.register('config', 'set_team', {
    title: 'Create or change a team', annotations: WRITE,
    input: {
      installation_id: installationId, team: name('team'),
      agents: z.array(name('agent')).max(12).optional().describe('The whole list, in the order they are taken'),
      add: z.array(name('agent')).max(12).optional().describe('Agents to add at the end'),
      remove: z.array(name('agent')).max(12).optional().describe('Agents to take off'),
      ...confirmShape,
    },
    description: 'A team is a named list of agents taken in turn; workflows take their coding and review agents from teams (builders and reviewers by default). ' +
      'Create a team, or set, add or remove its agents. Previews unless confirm is true.',
    run: async ({ installation_id, team, agents, add, remove, ...o }) =>
      change(installation_id, o, (c) => setTeam(c, team, { ...(agents ? { agents } : {}), ...(add ? { add } : {}), ...(remove ? { remove } : {}) })),
  });
  r.register('config', 'remove_team', {
    title: 'Remove a team', annotations: DESTRUCTIVE, input: { installation_id: installationId, team: name('team'), ...confirmShape },
    description: 'Remove a team no workflow uses (assign_team those that do to another first). Previews unless confirm is true.',
    run: async ({ installation_id, team, ...o }) => change(installation_id, o, (c) => removeTeam(c, team)),
  });
  r.register('config', 'assign_team', {
    title: 'Choose who codes or reviews', annotations: WRITE,
    input: {
      installation_id: installationId, team: name('team'), role: z.enum(['coding', 'review']),
      workflows: z.array(name('workflow')).max(20).optional().describe('The workflows to change; left out: every workflow'),
      ...confirmShape,
    },
    description: 'Make a team the coding team or the review team of some workflows, or of all of them. Previews unless confirm is true.',
    run: async ({ installation_id, team, role, workflows, ...o }) => change(installation_id, o, (c) => assignTeam(c, team, role, workflows ?? [])),
  });

  // ---- workflows ----
  r.register('config', 'set_workflow', {
    title: 'Create or change a workflow', annotations: WRITE,
    input: {
      installation_id: installationId, workflow: name('workflow'),
      label: z.string().min(1).max(50).optional().describe('The issue label that starts it. Required to create one; a new workflow starts with the default prompts, builders coding and reviewers reviewing'),
      coding_team: name('team').optional(), review_team: name('team').optional(),
      review: z.boolean().optional().describe('Whether its pull requests are reviewed'),
      allow_same_agent: z.boolean().optional().describe('Let the agent that wrote the code review it when the review team has no other agent'),
      acceptance: z.enum(['enforce', 'report', 'off']).optional().describe("How the issue's acceptance criteria are checked"),
      revise: z.boolean().optional().describe('Whether a review that requests changes is revised'),
      max_revisions: z.number().int().min(0).max(20).nullable().optional().describe('Revision rounds per pull request; null: the default (3)'),
      timeout_minutes: minutes('The agent time limit'),
      prompt: z.string().max(65536).optional().describe('Markdown: what the agent does with the issue'),
      review_prompt: z.string().max(65536).optional(), revise_prompt: z.string().max(65536).optional(),
      ...confirmShape,
    },
    description: 'Create a workflow (a label that starts work, its coding team, and how its pull requests are reviewed and revised), or change any of that. Previews unless confirm is true.',
    run: async ({ installation_id, workflow, label, coding_team, review_team, review, allow_same_agent, acceptance, revise, max_revisions, timeout_minutes, prompt, review_prompt, revise_prompt, ...o }) =>
      change(installation_id, o, (c, view) => setWorkflow(c, workflow, {
        ...(label !== undefined ? { label } : {}), ...(coding_team !== undefined ? { codingTeam: coding_team } : {}), ...(review_team !== undefined ? { reviewTeam: review_team } : {}),
        ...(review !== undefined ? { review } : {}), ...(allow_same_agent !== undefined ? { allowSameAgent: allow_same_agent } : {}), ...(acceptance !== undefined ? { acceptance } : {}),
        ...(revise !== undefined ? { revise } : {}), ...(max_revisions !== undefined ? { maxRevisions: max_revisions } : {}), ...(timeout_minutes !== undefined ? { timeoutMinutes: timeout_minutes } : {}),
        ...(prompt !== undefined ? { prompt } : {}), ...(review_prompt !== undefined ? { reviewPrompt: review_prompt } : {}), ...(revise_prompt !== undefined ? { revisePrompt: revise_prompt } : {}),
      }, view.defaults.prompts)),
  });
  r.register('config', 'remove_workflow', {
    title: 'Remove a workflow', annotations: DESTRUCTIVE, input: { installation_id: installationId, workflow: name('workflow'), ...confirmShape },
    description: 'Remove a workflow, and its label from every repository. Its label no longer starts work. Previews unless confirm is true.',
    run: async ({ installation_id, workflow, ...o }) => change(installation_id, o, (c) => removeWorkflow(c, workflow)),
  });

  // ---- repositories ----
  r.register('config', 'set_repository', {
    title: 'Configure a repository', annotations: WRITE,
    input: {
      installation_id: installationId, repository,
      enabled: z.boolean().optional().describe('false: paused, nothing starts there'),
      workflows: z.array(name('workflow')).max(10).optional().describe('The whole list of workflows whose labels start work here; a new repository gets every workflow'),
      add_workflows: z.array(name('workflow')).max(10).optional(), remove_workflows: z.array(name('workflow')).max(10).optional(),
      allowed_actors: z.array(login).max(50).nullable().optional().describe("Who may start work here; null: the installation's list"),
      base_branch: z.string().max(100).nullable().optional().describe("null: the repository's default branch"),
      publish: z.enum(['draft-pr', 'pr']).optional(),
      comment_on_failure: z.boolean().optional(),
      verify: z.array(z.string().max(2000)).max(20).optional().describe('Shell commands run after the agent, in order; the first that fails fails the run'),
      verify_timeout_minutes: minutes('All verify commands together'),
      auto_merge: z.object({
        method: z.enum(['squash', 'merge', 'rebase']),
        wait_minutes: z.number().int().min(1).max(1440).optional(),
        required_checks: z.array(z.string().max(100)).max(20).optional(),
      }).nullable().optional().describe('Merge pull requests the reviewer approves; null: off. Turning it on needs confirm_auto_merge'),
      ci: z.object({
        checks: z.array(z.string().max(100)).max(20).optional(), ignore: z.array(z.string().max(100)).max(20).optional(),
        wait_minutes: z.number().int().min(1).max(1440).optional(),
      }).nullable().optional().describe('Make passing checks part of the review loop, repairing failures; null: off. Needs review on'),
      notifications: z.enum(['quiet', 'verbose']).optional(),
      suggestions: z.enum(['address', 'follow-up', 'ignore']).optional().describe("What happens to the reviewer's non-blocking suggestions"),
      ...confirmShape, ...autoMergeConfirm,
    },
    description: 'Add a repository the App reaches to the configuration, or change it: on or paused, which labels start work, who may start it, branch, draft or ready pull requests, verify commands, auto-merge, CI, notifications. Previews unless confirm is true.',
    run: async ({ installation_id, repository: repo, enabled, workflows, add_workflows, remove_workflows, allowed_actors, base_branch, publish, comment_on_failure, verify, verify_timeout_minutes, auto_merge, ci, notifications, suggestions, ...o }) =>
      change(installation_id, o, (c) => setRepository(c, repo, {
        ...(enabled !== undefined ? { enabled } : {}), ...(workflows ? { workflows } : {}), ...(add_workflows ? { addWorkflows: add_workflows } : {}), ...(remove_workflows ? { removeWorkflows: remove_workflows } : {}),
        ...(allowed_actors !== undefined ? { allowedActors: allowed_actors } : {}), ...(base_branch !== undefined ? { baseBranch: base_branch } : {}),
        ...(publish !== undefined ? { publish } : {}), ...(comment_on_failure !== undefined ? { commentOnFailure: comment_on_failure } : {}),
        ...(verify !== undefined ? { verify } : {}), ...(verify_timeout_minutes !== undefined ? { verifyTimeoutMinutes: verify_timeout_minutes } : {}),
        ...(auto_merge !== undefined ? { autoMerge: auto_merge === null ? null : { method: auto_merge.method, ...(auto_merge.wait_minutes ? { waitMinutes: auto_merge.wait_minutes } : {}), ...(auto_merge.required_checks ? { requiredChecks: auto_merge.required_checks } : {}) } } : {}),
        ...(ci !== undefined ? { ci: ci === null ? null : { ...(ci.checks ? { checks: ci.checks } : {}), ...(ci.ignore ? { ignore: ci.ignore } : {}), ...(ci.wait_minutes ? { waitMinutes: ci.wait_minutes } : {}) } } : {}),
        ...(notifications !== undefined ? { notifications } : {}), ...(suggestions !== undefined ? { suggestions } : {}),
      })),
  });
  r.register('config', 'remove_repository', {
    title: 'Remove a repository', annotations: DESTRUCTIVE, input: { installation_id: installationId, repository, ...confirmShape },
    description: 'Take a repository out of the configuration (to stop work there for now, set_repository enabled: false instead). Previews unless confirm is true.',
    run: async ({ installation_id, repository: repo, ...o }) => change(installation_id, o, (c) => removeRepository(c, repo)),
  });
  r.register('config', 'set_allowed_actors', {
    title: 'Who may start work', annotations: WRITE,
    input: {
      installation_id: installationId,
      actors: z.array(login).max(50).optional().describe('The whole list of GitHub logins'),
      add: z.array(login).max(50).optional(), remove: z.array(login).max(50).optional(),
      ...confirmShape,
    },
    description: "The GitHub logins whose labels start work and whose change requests are acted on, installation-wide (a repository may have its own). Previews unless confirm is true.",
    run: async ({ installation_id, actors, add, remove, ...o }) =>
      change(installation_id, o, (c) => setAllowedActors(c, { ...(actors ? { actors } : {}), ...(add ? { add } : {}), ...(remove ? { remove } : {}) })),
  });

  // ---- whole versions ----
  r.register('config', 'publish_config', {
    title: 'Publish a whole configuration', annotations: WRITE,
    input: {
      installation_id: installationId,
      config: z.record(z.string(), z.unknown()).describe(WHOLE_CONFIG),
      base_version: z.number().int().positive().nullable().describe('The activeVersion it was edited from: refused if another was published since'),
      ...autoMergeConfirm,
    },
    description: 'Replace the configuration with a whole settings object, for a change the targeted tools cannot make. Run preview_config first and show the person what changes.',
    run: async ({ installation_id, config, base_version, confirm_auto_merge }) =>
      post(`${await base(installation_id)}/config/publish`, { config, baseVersion: base_version, confirmAutoMerge: confirm_auto_merge === true }),
  });
  r.register('config', 'reactivate_config_version', {
    title: 'Go back to an earlier version', annotations: WRITE,
    input: { installation_id: installationId, version: z.number().int().positive(), confirm: z.boolean().optional().describe('true: publish it. Left out: say what would happen'), ...autoMergeConfirm },
    description: 'Publish a copy of an earlier version as a new version (versions only grow), checked against today\'s repositories and keys. Without confirm, says what would happen.',
    run: async ({ installation_id, version, confirm, confirm_auto_merge }) => {
      const b = await base(installation_id);
      if (confirm !== true) {
        const { activeVersion } = await get(`${b}/config/versions`);
        return { published: false, activeVersion, next: `Version ${version} would be published again as a new version, replacing version ${activeVersion ?? 'none'}. get_config_version shows its files. Call again with confirm: true once the person agrees.` };
      }
      return post(`${b}/config/versions/${version}/reactivate`, { confirmAutoMerge: confirm_auto_merge === true });
    },
  });

  // ---- installation settings beside the configuration ----
  r.register('config', 'update_telemetry', {
    title: 'Change telemetry settings', annotations: WRITE,
    input: {
      installation_id: installationId,
      enabled: z.boolean().optional().describe('Send traces (a destination and key must be set in the console)'),
      service_name: z.string().max(100).optional(),
      capture_content: z.boolean().optional().describe("Include prompts and agents' output in traces: they then leave Updraft for the destination. Confirm with the person"),
    },
    description: "Turn agent traces on or off, rename the service, or capture content. The destination and its key are set only in the console. Takes effect at once, so confirm with the person first.",
    run: async ({ installation_id, enabled, service_name, capture_content }) =>
      put(`${await base(installation_id)}/telemetry`, { ...(enabled !== undefined ? { enabled } : {}), ...(service_name !== undefined ? { serviceName: service_name } : {}), ...(capture_content !== undefined ? { captureContent: capture_content } : {}) }),
  });
  r.register('config', 'set_package_registries', {
    title: 'Set package registries', annotations: WRITE,
    input: {
      installation_id: installationId,
      hosts: z.array(z.string().max(253)).max(50).describe('The whole list of registry host names subscription jobs may reach, beyond the defaults'),
      version: z.number().int().nonnegative().describe('The version get_package_registries returned with the list this one was made from: refused if someone changed the list since'),
    },
    description: 'Set the package registries subscription jobs may reach (owners only). Read them with get_package_registries first and pass its version. ' +
      'Takes effect for jobs that start after it, so confirm with the person first.',
    // The version the person's list was read at, never one read here: a list made from an older
    // read must not silently replace a newer one.
    run: async ({ installation_id, hosts, version }) => put(`${await base(installation_id)}/package-registries`, { hosts, version }),
  });
  r.register('config', 'set_subscription_routing', {
    title: 'Turn subscription routing on or off', annotations: WRITE,
    input: { installation_id: installationId, provider: z.enum(['claude', 'codex']), enabled: z.boolean() },
    description: "Run the labels chosen in the console on the installation's Claude or ChatGPT subscription (on), or on API keys again (off). Which labels is chosen in the console. Confirm with the person first.",
    run: async ({ installation_id, provider: p, enabled }) => put(`${await base(installation_id)}/${p}-subscription`, { enabled }),
  });
}
