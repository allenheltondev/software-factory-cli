import { describe, expect, it, vi } from 'vitest';
import { EXIT } from './errors.js';
import { fakeAgentReport, fakeContext } from './fakes.js';
import { modelsCommand } from './models.js';
import { buildProgram } from './program.js';

describe('updraft models', () => {
  it('prints the listing as JSON with the CLI version, using the discovered launch', async () => {
    const seen: unknown[] = [];
    const ctx = fakeContext({
      agents: [fakeAgentReport('kiro', { version: '3.5.0', launch: { file: '/usr/bin/kiro-cli', args: [] } })],
      listModels: async (adapter, launch) => (seen.push([adapter, launch]), { models: [{ id: 'auto', isDefault: true }, { id: 'claude-sonnet-4.5' }] }),
    });
    expect(await modelsCommand(ctx, 'kiro', { json: true })).toBe(EXIT.OK);
    expect(seen).toEqual([['kiro', { file: '/usr/bin/kiro-cli', args: [] }]]);
    expect(JSON.parse(ctx.out.text)).toEqual({ adapter: 'kiro', version: '3.5.0', models: [{ id: 'auto', isDefault: true }, { id: 'claude-sonnet-4.5' }] });
  });

  it('prints one model per line, and fails with the reason when none could be listed', async () => {
    const ok = fakeContext({ listModels: async () => ({ models: [{ id: 'a', label: 'Model A', isDefault: true }, { id: 'b' }] }) });
    expect(await modelsCommand(ok, 'kiro')).toBe(EXIT.OK);
    expect(ok.out.text).toBe('a  Model A  (default)\nb\n');

    const bad = fakeContext({ listModels: async () => ({ models: [], error: 'could not list models (it exited with code 1)' }) });
    expect(await modelsCommand(bad, 'kiro', { json: true })).toBe(EXIT.FAILURE);
    expect(JSON.parse(bad.out.text).error).toMatch(/exited with code 1/);
  });

  it('refuses unknown adapters and ones whose CLI cannot list models', async () => {
    const ctx = fakeContext({ listModels: async () => ({ models: [] }) });
    await expect(modelsCommand(ctx, 'nope')).rejects.toMatchObject({ exitCode: EXIT.USAGE });
    await expect(modelsCommand(ctx, 'claude')).rejects.toMatchObject({ exitCode: EXIT.USAGE, message: expect.stringMatching(/no command that lists models/) });
  });

  it('is wired as `updraft models <adapter> [--json]`', async () => {
    const models = vi.fn(async () => 0);
    const program = buildProgram({ version: '9.9.9', context: () => fakeContext(), handlers: { models }, setExitCode: () => {} });
    await program.parseAsync(['node', 'updraft', 'models', 'kiro', '--json']);
    expect(models).toHaveBeenCalledWith(expect.anything(), 'kiro', { json: true });
  });
});
