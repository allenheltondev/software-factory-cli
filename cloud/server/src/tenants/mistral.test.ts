import { expect, it, vi } from 'vitest';

const { checkAgentKeyWithProvider } = await import('./key-check.js');
const { compileTenantConfig } = await import('./config.js');
const { defaultConsoleConfig, toTenantSubmission } = await import('./console.js');

it('checks a Studio key only at the official Mistral models endpoint', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
  await expect(checkAgentKeyWithProvider(request)('MISTRAL_API_KEY', 'fake-studio-key')).resolves.toBe('valid');
  expect(request).toHaveBeenCalledWith('https://api.mistral.ai/v1/models', expect.objectContaining({
    headers: { authorization: 'Bearer fake-studio-key' },
    redirect: 'error',
  }));
});

it('compiles a Vibe trigger with only its own tenant key in the sandbox', () => {
  const config = defaultConsoleConfig({ login: 'owner', keys: new Set(['MISTRAL_API_KEY']) });
  config.agents.vibe!.model = 'mistral-large-4-0';
  // One agent codes and reviews: self-review is an explicit opt-in, never a default.
  config.workflows.implement!.review.allowSameAgent = true;
  config.repositories['acme/site'] = { enabled: true, workflows: ['implement'], publish: 'draft-pr', commentOnFailure: true, verify: [] };
  const result = compileTenantConfig(toTenantSubmission(config), { appId: 1 }, new Map([['acme/site', 42]]));
  expect(result).toMatchObject({
    ok: true,
    dispatch: { repositories: { 'acme/site': { keys: ['MISTRAL_API_KEY'] } } },
  });
  expect(result.ok && result.files['config.yaml']).toMatch(/env:\n\s+- MISTRAL_API_KEY/);
  expect(result.ok && result.files['config.yaml']).not.toContain('effort');
});

const withEffort = (effort: string) => {
  const config = defaultConsoleConfig({ login: 'owner', keys: new Set(['MISTRAL_API_KEY']) });
  config.agents.vibe = { ...config.agents.vibe!, model: 'mistral-5-0-flash', effort };
  config.workflows.implement!.review.allowSameAgent = true;
  config.repositories['acme/site'] = { enabled: true, workflows: ['implement'], publish: 'draft-pr', commentOnFailure: true, verify: [] };
  return compileTenantConfig(toTenantSubmission(config), { appId: 1 }, new Map([['acme/site', 42]]));
};

it.each(['low', 'medium', 'high', 'xhigh', 'max'])('accepts the reasoning effort %s for Vibe', (effort) => {
  const result = withEffort(effort);
  expect(result.ok && result.files['config.yaml']).toMatch(new RegExp(`model: mistral-5-0-flash\\n\\s+effort: ${effort}\\n`));
});

it.each(['off', 'turbo', 'High'])('refuses the reasoning effort %s for Vibe', (effort) => {
  expect(withEffort(effort)).toMatchObject({
    ok: false,
    errors: [expect.objectContaining({ path: expect.stringMatching(/^agents\.[^.]+\.effort$/), message: 'one of low, medium, high, xhigh, max' })],
  });
});
