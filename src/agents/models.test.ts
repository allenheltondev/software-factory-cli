import { describe, expect, it } from 'vitest';
import { canListModels, listModels, parseModelList } from './models.js';

describe('parseModelList', () => {
  it('reads a JSON array of model objects with a default flag', () => {
    const out = JSON.stringify([
      { model_id: 'claude-sonnet-4.5', model_name: 'Claude Sonnet 4.5', default: true },
      { model_id: 'claude-haiku-4.5', description: 'fast' },
      { model_id: 'claude-haiku-4.5' },
    ]);
    expect(parseModelList(out)).toEqual([
      { id: 'claude-sonnet-4.5', label: 'Claude Sonnet 4.5', isDefault: true },
      { id: 'claude-haiku-4.5', label: 'fast' },
    ]);
  });

  it('reads an object with a models array and a default_model', () => {
    const out = JSON.stringify({ default_model: 'b', models: [{ id: 'a' }, { modelId: 'b' }, 'c', { nothing: 1 }] });
    expect(parseModelList(out)).toEqual([{ id: 'a' }, { id: 'b', isDefault: true }, { id: 'c' }]);
  });

  it('reads a plain-text listing, skipping headers and marking the default', () => {
    const out = [
      'Available models:',
      '',
      '* claude-sonnet-4.5    Claude Sonnet 4.5 (default)',
      '  claude-haiku-4.5     Claude Haiku 4.5',
      '\x1b[1m  auto\x1b[0m',
    ].join('\n');
    expect(parseModelList(out)).toEqual([
      { id: 'claude-sonnet-4.5', label: 'Claude Sonnet 4.5', isDefault: true },
      { id: 'claude-haiku-4.5', label: 'Claude Haiku 4.5' },
      { id: 'auto' },
    ]);
  });

  it('drops values that could not be passed as --model', () => {
    expect(parseModelList('["-x", "", "ok"]')).toEqual([{ id: 'ok' }]);
  });
});

describe('listModels', () => {
  const launch = { file: '/bin/kiro-cli', args: [] };

  it('only Kiro can list models', async () => {
    expect(canListModels('kiro')).toBe(true);
    expect(canListModels('claude')).toBe(false);
    expect((await listModels('claude', launch, async () => ({ code: 0, stdout: '', stderr: '' }))).error).toMatch(/no command/);
  });

  it('asks for JSON first and never sends a prompt', async () => {
    const calls: string[][] = [];
    const r = await listModels('kiro', launch, async (_f, args) => {
      calls.push(args);
      return { code: 0, stdout: '[{"model_id":"m1"}]', stderr: '' };
    });
    expect(r).toEqual({ models: [{ id: 'm1' }] });
    expect(calls).toEqual([['chat', '--list-models', '--format', 'json']]);
  });

  it('falls back to the plain listing when --format is refused', async () => {
    const calls: string[][] = [];
    const r = await listModels('kiro', launch, async (_f, args) => {
      calls.push(args);
      return args.includes('--format') ? { code: 2, stdout: '', stderr: 'unexpected argument --format' } : { code: 0, stdout: 'm1\nm2\n', stderr: '' };
    });
    expect(r.models.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(calls).toHaveLength(2);
  });

  it('reports why when nothing can be listed', async () => {
    const r = await listModels('kiro', launch, async () => ({ code: 1, stdout: '', stderr: 'not logged in' }));
    expect(r.models).toEqual([]);
    expect(r.error).toMatch(/exited with code 1: not logged in/);
    expect((await listModels('kiro', null, async () => ({ code: 0, stdout: '', stderr: '' }))).error).toMatch(/not found/);
  });
});
