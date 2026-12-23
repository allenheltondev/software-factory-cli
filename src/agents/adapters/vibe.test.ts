import { describe, expect, it } from 'vitest';
import { effectiveArgs, agentProfile } from '../profile.js';
import { vibeAdapter } from './vibe.js';

const request = {
  launch: { file: 'vibe.exe', args: [] },
  promptFile: 'prompt.md',
  worktree: 'worktree',
  runDir: 'run',
  platform: 'win32' as const,
};

describe('Vibe adapter', () => {
  it('selects the configured alias and delivers the prompt on stdin', () => {
    const extraArgs = effectiveArgs('vibe', { model: 'devstral-local', args: ['--max-turns', '5'] });
    expect(vibeAdapter.buildInvocation({ ...request, extraArgs })).toEqual({
      file: 'vibe.exe',
      args: ['--workdir', 'worktree', '--output', 'text', '--trust', '--auto-approve', '--max-turns', '5', '--model', 'devstral-local', '--prompt'],
      promptVia: 'stdin',
      separateStderr: true,
    });
  });

  it.each([
    [['--approval-policy', 'accept-edits']], [['--approval-policy=ask']], [['--smart-approve']], [['--yolo']], [['--auto-approve']], [['--agent', 'ask']], [['--agent=accept-edits']],
  ])('leaves the approval policy to %j', (extraArgs) => {
    expect(vibeAdapter.buildInvocation({ ...request, extraArgs }).args).toEqual(['--workdir', 'worktree', '--output', 'text', '--trust', ...extraArgs, '--prompt']);
  });

  it('approves tool calls for a named agent, and does not repeat --trust', () => {
    expect(vibeAdapter.buildInvocation({ ...request, extraArgs: ['--agent', 'lean', '--trust'] }).args).toEqual(
      ['--workdir', 'worktree', '--output', 'text', '--auto-approve', '--agent', 'lean', '--trust', '--prompt']);
  });

  it.each(['--prompt-file=other.md', '-pother', '--output=json', '--resume', '-c', '--worktree'])('rejects %s', (arg) => {
    expect(() => vibeAdapter.buildInvocation({ ...request, extraArgs: [arg] })).toThrow('Vibe args cannot');
  });

  it('passes the effort as the thinking level, and nothing when it is not set', () => {
    const extraArgs = effectiveArgs('vibe', { model: 'mistral-5-flash', effort: 'max' });
    expect(vibeAdapter.buildInvocation({ ...request, extraArgs }).args).toEqual(
      ['--workdir', 'worktree', '--output', 'text', '--trust', '--auto-approve', '--model', 'mistral-5-flash', '--thinking', 'max', '--prompt']);
    expect(effectiveArgs('vibe', { model: 'mistral-5-flash' })).toEqual(['--model', 'mistral-5-flash']);
  });

  it('flags conflicting model and effort settings', () => {
    expect(agentProfile('vibe', { model: 'local', args: ['--model=hosted', '--thinking', 'low'], effort: 'high' }).problems).toEqual([
      'model "local" contradicts args ("hosted"); keep one of them',
      'effort "high" contradicts args ("low"); keep one of them',
    ]);
  });

  it('reports provider failures as failed runs', () => {
    expect(vibeAdapter.interpretExit?.({
      code: 2, signal: null, output: 'Error: model is unavailable\n', outputTail: [], args: [],
    })).toEqual({ outcome: 'failed', error: 'Vibe exited with code 2: Error: model is unavailable' });
  });
});
