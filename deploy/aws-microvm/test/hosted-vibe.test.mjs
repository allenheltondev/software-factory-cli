import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../image/hosted-vibe.py', import.meta.url));

/** A Python that has tomllib (3.11+), or undefined: the wrapper runs on the job image's Python. */
const PYTHON = ['python3', 'python'].find((bin) =>
  spawnSync(bin, ['-c', 'import tomllib'], { stdio: 'ignore' }).status === 0);

/**
 * Run the wrapper with `--model <model>` (and `--thinking <effort>` when given) up to its exec of
 * Vibe, which is replaced by a stand-in that reads back the config.toml it wrote and the arguments
 * Vibe would get.
 */
function run(model, effort) {
  const probe = [
    'import json, os, runpy, sys, tomllib',
    'def exec_vibe(path, argv):',
    '    with open(os.path.join(os.environ["VIBE_HOME"], "config.toml"), "rb") as f:',
    // Python's text mode writes \r\n on Windows; the wrapper only ever runs on the Linux job image.
    '        text = f.read().decode().replace("\\r\\n", "\\n")',
    '    print(json.dumps({"models": tomllib.loads(text)["models"], "text": text, "argv": argv[1:]}))',
    '    sys.exit(0)',
    'os.execv = exec_vibe',
    'sys.argv = [sys.argv[1], "--model", sys.argv[2], *sys.argv[3:], "--prompt", "hi"]',
    'runpy.run_path(sys.argv[0], run_name="__main__")',
  ].join('\n');
  return spawnSync(PYTHON, ['-I', '-c', probe, SCRIPT, model, ...(effort === undefined ? [] : ['--thinking', effort])], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, MISTRAL_API_KEY: 'test-key' },
  });
}

function generated(model, effort) {
  const result = run(model, effort);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  const out = JSON.parse(result.stdout);
  expect(out.models).toHaveLength(1);
  // Neither option reaches Vibe: the config carries both.
  expect(out.argv).toEqual(['--prompt', 'hi']);
  return out;
}

/** The generated config's only `[[models]]` entry. */
const generatedModel = (model, effort) => generated(model, effort).models[0];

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

  it('writes no reasoning level when none is asked for, so the API default applies', () => {
    expect(generatedModel('mistral-5-0-flash')).not.toHaveProperty('thinking');
    // The whole file, as it was before a level could be set.
    expect(generated('mistral-medium-latest').text).toBe(`active_model = "updraft-mistral"
enable_telemetry = false
enable_update_checks = false
enable_mcp = false
enable_connectors = false
enable_subagents = false

[[providers]]
name = "updraft-mistral-api"
api_base = "https://api.mistral.ai/v1"
api_key_env_var = "MISTRAL_API_KEY"
api_style = "openai"
backend = "generic"

[[models]]
name = "mistral-medium-latest"
provider = "updraft-mistral-api"
alias = "updraft-mistral"
`);
  });

  it.each(['low', 'medium', 'high', 'xhigh', 'max'])('writes the reasoning level %s for a model whose levels are not known', (effort) => {
    expect(generatedModel('mistral-medium-latest', effort)).toEqual({
      name: 'mistral-medium-latest',
      provider: 'updraft-mistral-api',
      alias: 'updraft-mistral',
      thinking: effort,
    });
  });

  describe.each([
    ['mistral-5-flash', FLASH],
    ['mistral-5-0-flash', FLASH],
    ['mistral-5-nano', NANO],
    ['mistral-5-0-nano', NANO],
  ])('%s', (model, prices) => {
    it.each(['low', 'high', 'max'])('writes the reasoning level %s', (effort) => {
      expect(generatedModel(model, effort)).toEqual({ name: model, provider: 'updraft-mistral-api', alias: 'updraft-mistral', ...prices, thinking: effort });
    });

    it.each(['medium', 'xhigh'])('refuses the reasoning level %s, which its API does not take', (effort) => {
      const result = run(model, effort);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr.replace(/\r\n/g, '\n')).toBe(`${model} takes a reasoning effort of low, high, max\n`);
    });
  });

  it.each(['off', 'High', 'turbo', 'max"\nenable_mcp = true\n#', ''])('refuses the reasoning level %j', (effort) => {
    const result = run('mistral-5-0-flash', effort);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.replace(/\r\n/g, '\n')).toBe('Hosted Vibe takes a reasoning effort of low, medium, high, xhigh, max\n');
  });
});
