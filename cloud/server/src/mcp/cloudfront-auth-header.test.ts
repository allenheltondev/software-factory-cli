import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The Lambda@Edge function in cloud/infra/template.yaml that gives an MCP client back the
 * WWW-Authenticate header API Gateway renames, run here on a CloudFront origin-response event.
 * Whether CloudFront invokes it on a 401 is checked through CloudFront by scripts/smoke.mjs after
 * each deploy; this checks what it does and where it is attached.
 */
const template = readFileSync(fileURLToPath(new URL('../../../infra/template.yaml', import.meta.url)), 'utf8');
const block = template.slice(template.indexOf('  McpAuthHeaderEdgeFunction:'));
const lines = block.slice(block.indexOf('ZipFile: |') + 'ZipFile: |'.length).split('\n').slice(1);
const code = lines.slice(0, lines.findIndex((l) => l !== '' && !l.startsWith('          '))).join('\n');
type Headers = Record<string, { key: string; value: string }[]>;
const module = { exports: {} as { handler?: (event: unknown) => Promise<{ status: string; headers: Headers }> } };
new Function('module', 'exports', code)(module, module.exports);
const handler = module.exports.handler!;
const event = (status: string, headers: Headers) => ({ Records: [{ cf: { response: { status, headers } } }] });

describe("the MCP endpoint's auth header function (Lambda@Edge, origin response)", () => {
  it('restores the header API Gateway renamed on a 401', async () => {
    const value = 'Bearer resource_metadata="https://updraft.example/.well-known/oauth-protected-resource/api/mcp"';
    const out = await handler(event('401', {
      'x-amzn-remapped-www-authenticate': [{ key: 'x-amzn-Remapped-WWW-Authenticate', value }],
      'content-type': [{ key: 'Content-Type', value: 'application/json' }],
    }));
    expect(out.status).toBe('401');
    expect(out.headers).toEqual({
      'www-authenticate': [{ key: 'WWW-Authenticate', value }],
      'content-type': [{ key: 'Content-Type', value: 'application/json' }],
    });
  });

  it('leaves other responses, and a header already there, alone', async () => {
    const plain = { 'content-type': [{ key: 'Content-Type', value: 'application/json' }] };
    expect((await handler(event('200', { ...plain }))).headers).toEqual(plain);
    const both = { 'www-authenticate': [{ key: 'WWW-Authenticate', value: 'Bearer' }], 'x-amzn-remapped-www-authenticate': [{ key: 'x', value: 'Bearer x' }] };
    expect((await handler(event('401', { ...both }))).headers).toEqual(both);
  });

  it('runs on origin response for /api/mcp, ahead of /api/*, outside the Globals Lambda@Edge cannot take', () => {
    const mcp = template.indexOf('- PathPattern: /api/mcp');
    const api = template.indexOf('- PathPattern: /api/*');
    expect(mcp).toBeGreaterThan(0);
    expect(mcp).toBeLessThan(api);
    const behavior = template.slice(mcp, api);
    expect(behavior).toContain('EventType: origin-response');
    expect(behavior).toContain('LambdaFunctionARN: !Ref McpAuthHeaderEdgeVersion');
    expect(block.slice(0, block.indexOf('Code:'))).toMatch(/Type: AWS::Lambda::Function[\s\S]*Architectures: \[x86_64\]/);
  });

  it('lets the deploy role replicate it, in a policy the function waits for', () => {
    const start = template.indexOf('  ClaudeImageDeploymentPolicy:');
    const policy = template.slice(start, template.indexOf('\n\n  ', start));
    expect(policy).toContain('Roles: [!Ref ClaudeImageDeploymentRoleName]');
    expect(policy).toContain('Action: [lambda:GetFunction, lambda:EnableReplication*, lambda:DisableReplication*]');
    expect(policy).toContain('function:${AWS::StackName}-McpAuthHeaderEdgeFunction-*');
    expect(policy).toContain('iam:AWSServiceName: replicator.lambda.amazonaws.com');
    // A conditional resource cannot be a DependsOn target, so the function names the policy.
    expect(block.slice(0, block.indexOf('Code:'))).toContain('${ClaudeImageDeploymentPolicy}');
  });
});
