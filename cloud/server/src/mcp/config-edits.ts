import type { CloudAgent } from '../tenants/agents.js';
import type { ConsoleAgent, ConsoleAutoMerge, ConsoleCi, ConsoleConfig, ConsoleRepository, ConsoleWorkflow } from '../tenants/console.js';
import { ToolError } from './backend.js';

/**
 * Small, targeted changes to a configuration, for the assistant's config tools (mcp/config-tools.ts).
 * Each takes the settings the console's editor loads and gives back new settings, never touching
 * anything it was not asked to: the route then validates and publishes them exactly as it does the
 * editor's (tenants/config-service.ts). A change these cannot make safely is a ToolError that says why.
 *
 * Teams are the configuration's pools: named lists of agents taken in turn. `builders` is the
 * installation's coding team and `reviewers` its review team by convention; any workflow may use
 * any team for either role.
 */

export type Prompts = { implement: string; review: string; revise: string };
export type Role = 'coding' | 'review';

const clone = (c: ConsoleConfig): ConsoleConfig => structuredClone(c);
const lower = (s: string) => s.toLowerCase();

/** The repository's key as written in the settings, found without regard to case. */
export function repoKey(config: ConsoleConfig, repository: string): string | undefined {
  return Object.keys(config.repositories).find((k) => lower(k) === lower(repository));
}

/** Where each team is used: `{ workflow, role }` for every workflow that takes agents from it. */
export function teamUses(config: ConsoleConfig, team: string): { workflow: string; role: Role }[] {
  const out: { workflow: string; role: Role }[] = [];
  for (const [name, w] of Object.entries(config.workflows)) {
    if (w.pool === team) out.push({ workflow: name, role: 'coding' });
    if (w.review.pool === team) out.push({ workflow: name, role: 'review' });
  }
  return out;
}

/** The configuration as people talk about it: agents, teams and where they are used, labels, repositories. */
export function teamView(config: ConsoleConfig, agentKeys: Record<string, boolean> = {}, keyFor: Record<string, string> = {}) {
  return {
    ...(config.maxConcurrent !== undefined ? { maxConcurrent: config.maxConcurrent } : {}),
    agents: Object.entries(config.agents).map(([name, a]) => ({
      name, provider: a.adapter, ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}), ...(a.maxConcurrent !== undefined ? { maxConcurrent: a.maxConcurrent } : {}), enabled: a.enabled,
      ...(keyFor[a.adapter] ? { keySet: agentKeys[keyFor[a.adapter]!] === true } : {}),
      teams: Object.entries(config.pools).filter(([, p]) => p.agents.includes(name)).map(([n]) => n),
    })),
    teams: Object.entries(config.pools).map(([name, p]) => ({ name, agents: p.agents, usedBy: teamUses(config, name) })),
    workflows: Object.entries(config.workflows).map(([name, w]) => ({
      name, label: w.label, codingTeam: w.pool,
      review: w.review.enabled ? { team: w.review.pool, allowSameAgent: w.review.allowSameAgent, acceptance: w.review.acceptance ?? 'enforce' } : { enabled: false },
      revise: w.revise.enabled ? { maxRevisions: w.revise.maxRevisions ?? 3 } : { enabled: false },
      ...(w.timeoutMinutes !== undefined ? { timeoutMinutes: w.timeoutMinutes } : {}),
      repositories: Object.entries(config.repositories).filter(([, r]) => r.workflows.includes(name)).map(([n]) => n),
    })),
    repositories: Object.entries(config.repositories).map(([name, r]) => ({
      name, enabled: r.enabled, workflows: r.workflows, publish: r.publish,
      autoMerge: r.autoMerge ? r.autoMerge.method : false, ci: r.ci ? true : false,
      ...(r.allowedActors ? { allowedActors: r.allowedActors } : {}), ...(r.baseBranch ? { baseBranch: r.baseBranch } : {}),
      verify: r.verify, ...(r.notifications ? { notifications: r.notifications } : {}), ...(r.suggestions ? { suggestions: r.suggestions } : {}),
    })),
    allowedActors: config.allowedActors,
  };
}

// ---- agents ----

export interface AgentPatch { provider?: CloudAgent; model?: string; effort?: string; enabled?: boolean }

export function setAgent(config: ConsoleConfig, name: string, patch: AgentPatch): ConsoleConfig {
  const next = clone(config);
  const current = next.agents[name];
  if (!current && !patch.provider) throw new ToolError(`There is no agent ${name}: name its provider to create it`);
  const agent: ConsoleAgent = current ? { ...current } : { adapter: patch.provider!, enabled: true };
  if (patch.provider && current && patch.provider !== current.adapter) {
    // Another provider's model and effort mean nothing to this one.
    agent.adapter = patch.provider;
    delete agent.model;
    delete agent.effort;
  }
  if (patch.model !== undefined) { if (patch.model.trim()) agent.model = patch.model.trim(); else delete agent.model; }
  if (patch.effort !== undefined) { if (patch.effort.trim()) agent.effort = patch.effort.trim(); else delete agent.effort; }
  if (patch.enabled !== undefined) agent.enabled = patch.enabled;
  next.agents[name] = agent;
  return next;
}

/** Removes an agent from the roster and from every team it is on. */
export function removeAgent(config: ConsoleConfig, name: string): ConsoleConfig {
  if (!config.agents[name]) throw new ToolError(`There is no agent ${name}`);
  const next = clone(config);
  delete next.agents[name];
  for (const pool of Object.values(next.pools)) pool.agents = pool.agents.filter((a) => a !== name);
  return next;
}

// ---- teams ----

export interface TeamPatch { agents?: string[]; add?: string[]; remove?: string[] }

/** Creates a team, or changes its agents: the whole list, or some added and removed. */
export function setTeam(config: ConsoleConfig, team: string, patch: TeamPatch): ConsoleConfig {
  const next = clone(config);
  const current = next.pools[team]?.agents ?? [];
  let agents = patch.agents ? [...patch.agents] : [...current];
  for (const a of patch.add ?? []) if (!agents.includes(a)) agents.push(a);
  agents = agents.filter((a) => !(patch.remove ?? []).includes(a));
  const unknown = agents.filter((a) => !next.agents[a]);
  if (unknown.length) throw new ToolError(`No agent named ${unknown.join(', ')}: create it with set_agent first (agents: ${Object.keys(next.agents).join(', ') || 'none'})`);
  next.pools[team] = { agents: [...new Set(agents)] };
  return next;
}

export function removeTeam(config: ConsoleConfig, team: string): ConsoleConfig {
  if (!config.pools[team]) throw new ToolError(`There is no team ${team}`);
  const uses = teamUses(config, team);
  if (uses.length) throw new ToolError(`Team ${team} is used by ${uses.map((u) => `${u.workflow} (${u.role})`).join(', ')}: give those another team with assign_team first`);
  const next = clone(config);
  delete next.pools[team];
  return next;
}

/** Which team a workflow takes its coding or review agents from; `workflows` empty: every workflow. */
export function assignTeam(config: ConsoleConfig, team: string, role: Role, workflows: string[]): ConsoleConfig {
  if (!config.pools[team]) throw new ToolError(`There is no team ${team}: create it with set_team first`);
  const names = workflows.length ? workflows : Object.keys(config.workflows);
  const unknown = names.filter((n) => !config.workflows[n]);
  if (unknown.length) throw new ToolError(`No workflow named ${unknown.join(', ')} (workflows: ${Object.keys(config.workflows).join(', ')})`);
  const next = clone(config);
  for (const n of names) {
    const w = next.workflows[n]!;
    if (role === 'coding') w.pool = team; else w.review.pool = team;
  }
  return next;
}

// ---- workflows (labels) ----

export interface WorkflowPatch {
  label?: string;
  codingTeam?: string;
  reviewTeam?: string;
  review?: boolean;
  allowSameAgent?: boolean;
  acceptance?: 'enforce' | 'report' | 'off';
  revise?: boolean;
  maxRevisions?: number | null;
  timeoutMinutes?: number | null;
  prompt?: string;
  reviewPrompt?: string;
  revisePrompt?: string;
}

export function setWorkflow(config: ConsoleConfig, name: string, patch: WorkflowPatch, prompts: Prompts): ConsoleConfig {
  const next = clone(config);
  let w: ConsoleWorkflow | undefined = next.workflows[name];
  if (!w) {
    if (!patch.label?.trim()) throw new ToolError(`There is no workflow ${name}: give it a label to create it`);
    const pools = Object.keys(next.pools);
    const pool = pools.includes('builders') ? 'builders' : (pools[0] ?? '');
    const reviewPool = pools.includes('reviewers') ? 'reviewers' : (pools.find((p) => p !== pool) ?? pool);
    w = {
      label: patch.label.trim(), pool, prompt: prompts.implement,
      review: { enabled: true, pool: reviewPool, prompt: prompts.review, allowSameAgent: (next.pools[reviewPool]?.agents.filter((a) => next.agents[a]?.enabled).length ?? 0) < 2 },
      revise: { enabled: true, prompt: prompts.revise },
    };
  } else {
    w = structuredClone(w);
  }
  const team = (t: string) => {
    if (!next.pools[t]) throw new ToolError(`There is no team ${t}: create it with set_team first (teams: ${Object.keys(next.pools).join(', ')})`);
    return t;
  };
  if (patch.label !== undefined) w.label = patch.label.trim();
  if (patch.codingTeam !== undefined) w.pool = team(patch.codingTeam);
  if (patch.reviewTeam !== undefined) w.review.pool = team(patch.reviewTeam);
  if (patch.review !== undefined) w.review.enabled = patch.review;
  if (patch.allowSameAgent !== undefined) w.review.allowSameAgent = patch.allowSameAgent;
  if (patch.acceptance !== undefined) w.review.acceptance = patch.acceptance;
  if (patch.revise !== undefined) w.revise.enabled = patch.revise;
  if (patch.maxRevisions !== undefined) { if (patch.maxRevisions === null) delete w.revise.maxRevisions; else w.revise.maxRevisions = patch.maxRevisions; }
  if (patch.timeoutMinutes !== undefined) { if (patch.timeoutMinutes === null) delete w.timeoutMinutes; else w.timeoutMinutes = patch.timeoutMinutes; }
  if (patch.prompt !== undefined) w.prompt = patch.prompt;
  if (patch.reviewPrompt !== undefined) w.review.prompt = patch.reviewPrompt;
  if (patch.revisePrompt !== undefined) w.revise.prompt = patch.revisePrompt;
  next.workflows[name] = w;
  return next;
}

/** Removes a workflow, and its label from every repository that ran it. */
export function removeWorkflow(config: ConsoleConfig, name: string): ConsoleConfig {
  if (!config.workflows[name]) throw new ToolError(`There is no workflow ${name}`);
  const next = clone(config);
  delete next.workflows[name];
  for (const r of Object.values(next.repositories)) r.workflows = r.workflows.filter((n) => n !== name);
  return next;
}

// ---- repositories ----

export interface RepositoryPatch {
  enabled?: boolean;
  workflows?: string[];
  addWorkflows?: string[];
  removeWorkflows?: string[];
  allowedActors?: string[] | null;
  baseBranch?: string | null;
  publish?: 'draft-pr' | 'pr';
  commentOnFailure?: boolean;
  verify?: string[];
  verifyTimeoutMinutes?: number | null;
  autoMerge?: ConsoleAutoMerge | null;
  ci?: ConsoleCi | null;
  notifications?: 'quiet' | 'verbose';
  suggestions?: 'address' | 'follow-up' | 'ignore';
}

export function setRepository(config: ConsoleConfig, repository: string, patch: RepositoryPatch): ConsoleConfig {
  const next = clone(config);
  const key = repoKey(next, repository) ?? repository;
  const current = next.repositories[key];
  const r: ConsoleRepository = current
    ? structuredClone(current)
    // As the editor adds one: every label's workflow on, draft pull requests, a comment on failure.
    : { enabled: true, workflows: [], publish: 'draft-pr', commentOnFailure: true, verify: [] };
  if (!current && !patch.workflows && !patch.addWorkflows) r.workflows = Object.keys(next.workflows);
  if (patch.workflows) r.workflows = [...new Set(patch.workflows)];
  for (const n of patch.addWorkflows ?? []) if (!r.workflows.includes(n)) r.workflows.push(n);
  r.workflows = r.workflows.filter((n) => !(patch.removeWorkflows ?? []).includes(n));
  const unknown = r.workflows.filter((n) => !next.workflows[n]);
  if (unknown.length) throw new ToolError(`No workflow named ${unknown.join(', ')} (workflows: ${Object.keys(next.workflows).join(', ')})`);
  if (patch.enabled !== undefined) r.enabled = patch.enabled;
  if (patch.allowedActors !== undefined) { if (patch.allowedActors === null) delete r.allowedActors; else r.allowedActors = [...new Set(patch.allowedActors.map((a) => a.replace(/^@/, '')))]; }
  if (patch.baseBranch !== undefined) { if (patch.baseBranch === null || !patch.baseBranch.trim()) delete r.baseBranch; else r.baseBranch = patch.baseBranch.trim(); }
  if (patch.publish !== undefined) r.publish = patch.publish;
  if (patch.commentOnFailure !== undefined) r.commentOnFailure = patch.commentOnFailure;
  if (patch.verify !== undefined) r.verify = patch.verify.map((v) => v.trim()).filter(Boolean);
  if (patch.verifyTimeoutMinutes !== undefined) { if (patch.verifyTimeoutMinutes === null) delete r.verifyTimeoutMinutes; else r.verifyTimeoutMinutes = patch.verifyTimeoutMinutes; }
  if (patch.autoMerge !== undefined) { if (patch.autoMerge === null) delete r.autoMerge; else r.autoMerge = patch.autoMerge; }
  if (patch.ci !== undefined) { if (patch.ci === null) delete r.ci; else r.ci = patch.ci; }
  if (patch.notifications !== undefined) r.notifications = patch.notifications;
  if (patch.suggestions !== undefined) r.suggestions = patch.suggestions;
  next.repositories[key] = r;
  return next;
}

export function removeRepository(config: ConsoleConfig, repository: string): ConsoleConfig {
  const key = repoKey(config, repository);
  if (!key) throw new ToolError(`${repository} is not configured`);
  const next = clone(config);
  delete next.repositories[key];
  return next;
}

// ---- who may start work ----

export function setAllowedActors(config: ConsoleConfig, patch: { actors?: string[]; add?: string[]; remove?: string[] }): ConsoleConfig {
  const strip = (a: string) => a.trim().replace(/^@/, '');
  let actors = patch.actors ? patch.actors.map(strip) : [...config.allowedActors];
  for (const a of (patch.add ?? []).map(strip)) if (!actors.some((x) => lower(x) === lower(a))) actors.push(a);
  const removing = new Set((patch.remove ?? []).map((a) => lower(strip(a))));
  actors = actors.filter((a) => a && !removing.has(lower(a)));
  const next = clone(config);
  next.allowedActors = [...new Set(actors)];
  return next;
}

/** What changed, as `path: before → after` lines: what the assistant shows the person before publishing. */
export function describeChanges(before: unknown, after: unknown, path = ''): string[] {
  const show = (v: unknown) => {
    const s = JSON.stringify(v);
    return s === undefined ? '(none)' : s.length > 120 ? `${s.slice(0, 117)}...` : s;
  };
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (isObj(before) && isObj(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return keys.flatMap((k) => describeChanges(before[k], after[k], path ? `${path}.${k}` : k));
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (before === undefined) return [`${path}: added ${show(after)}`];
  if (after === undefined) return [`${path}: removed (was ${show(before)})`];
  return [`${path}: ${show(before)} → ${show(after)}`];
}
