import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../image/hosted-vibe.py', import.meta.url));

/** A Python that has tomllib (3.11+), or undefined: the wrapper runs on the job image's Python. */
const PYTHON = ['python3', 'python'].find((bin) =>
  spawnSync(bin, ['-c', 'import tomllib'], { stdio: 'ignore' }).status === 0);

/**
 * Run the wrapper with `--model <model>` up to its exec of Vibe, which is replaced by a stand-in
 * that reads back the config.toml it wrote. Returns that file's only `[[models]]` entry.
 */
function generatedModel(model) {
  const probe = [
    'import json, os, runpy, sys, tomllib',
    'def exec_vibe(path, argv):',
    '    with open(os.path.join(os.environ["VIBE_HOME"], "config.toml"), "rb") as f:',
    '        print(json.dumps(tomllib.load(f)["models"]))',
    '    sys.exit(0)',
    'os.execv = exec_vibe',
    'sys.argv = [sys.argv[1], "--model", sys.argv[2], "--prompt", "hi"]',
    'runpy.run_path(sys.argv[0], run_name="__main__")',
  ].join('\n');
  const result = spawnSync(PYTHON, ['-I', '-c', probe, SCRIPT, model], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, MISTRAL_API_KEY: 'test-key' },
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  const models = JSON.parse(result.stdout);
  expect(models).toHaveLength(1);
  return models[0];
}

const FLASH = { input_price: 0.21, output_price: 0.6, cached_input_price: 0.025, max_context_length: 1_000_000 };
const NANO = { input_price: 0.105, output_price: 0.3, cached_input_price: 0.0125, max_context_length: 1_000_000 };

describe.skipIf(!PYTHON)('hosted Vibe config', () => {
  it.each([
    ['mistral-5-flash', FLASH],
    ['mistral-5-0-flash', FLASH],
    ['mistral-5-nano', NANO],
    ['mistral-5-0-nano', NANO],
  ])('prices %s and sets its context window', (model, expected) => {
    expect(generatedModel(model)).toEqual({
      name: model,
      provider: 'updraft-mistral-api',
      alias: 'updraft-mistral',
      ...expected,
    });
  });

  it('writes no overrides for a model it does not know', () => {
    expect(generatedModel('mistral-medium-latest')).toEqual({
      name: 'mistral-medium-latest',
      provider: 'updraft-mistral-api',
      alias: 'updraft-mistral',
    });
  });

  it('never sets a reasoning level, so the API default applies', () => {
    expect(generatedModel('mistral-5-0-flash')).not.toHaveProperty('thinking');
  });
});
