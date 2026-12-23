import type { AgentAdapter } from './adapter.js';
import { defaultVerdict } from './adapter.js';
import { failureLine } from '../failure-line.js';
import { hasOption } from './claude.js';

/** The flags that set how Vibe approves tool calls; any of them in the config's args replaces the default. */
const APPROVAL_FLAGS = ['--auto-approve', '--yolo', '--smart-approve', '--approval-policy'];
/** `--agent` still accepts these in place of an agent's name, and `--auto-approve` would override them. */
const APPROVAL_POLICIES = ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];

function choosesApproval(args: readonly string[]): boolean {
  return APPROVAL_FLAGS.some((f) => hasOption(args, f)) ||
    args.some((a, i) => APPROVAL_POLICIES.includes(a.startsWith('--agent=') ? a.slice('--agent='.length) : args[i - 1] === '--agent' ? a : ''));
}

export const vibeAdapter: AgentAdapter = {
  name: 'vibe',
  buildInvocation({ launch, extraArgs, worktree }) {
    // Keep the prompt in stdin and preserve the final text for Updraft's review parser.
    const reserved = extraArgs.some((arg) => /^-(?:p|c)/.test(arg) ||
      /^--(?:prompt(?:-file)?|output(?:-dir)?|workdir|worktree|continue|resume|setup)(?:=|$)/.test(arg) || arg === '--');
    if (reserved) throw new Error('Vibe args cannot override the job worktree, prompt, output format, or session');
    // Full auto inside the job worktree, like the other adapters. A headless run cannot answer an
    // approval prompt: since Vibe 2.11.1 `-p` denies every tool call that would ask, `git commit`
    // and tests included, unless told `--auto-approve`. `--trust` trusts the worktree for this run
    // only; without it Vibe ignores the repository's AGENTS.md and project configuration.
    const approval = choosesApproval(extraArgs) ? [] : ['--auto-approve'];
    const trust = extraArgs.includes('--trust') ? [] : ['--trust'];
    return {
      file: launch.file,
      args: [...launch.args, '--workdir', worktree, '--output', 'text', ...trust, ...approval, ...extraArgs, '--prompt'],
      promptVia: 'stdin',
      separateStderr: true,
    };
  },
  interpretExit(exit) {
    const verdict = defaultVerdict(exit);
    if (verdict.outcome === 'succeeded' || !exit.code) return verdict;
    const reason = failureLine(exit.output);
    return { outcome: 'failed', error: `Vibe exited with code ${exit.code}${reason ? `: ${reason.slice(0, 200)}` : ''}` };
  },
};
