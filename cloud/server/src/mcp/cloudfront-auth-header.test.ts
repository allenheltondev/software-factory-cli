import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The CloudFront function in cloud/infra/template.yaml that gives an MCP client back the
 * WWW-Authenticate header API Gateway renames. Run here as CloudFront runs it: a plain `handler`.
 */
const template = readFileSync(fileURLToPath(new URL('../../../infra/template.yaml', import.meta.url)), 'utf8');
const block = template.slice(template.indexOf('  McpAuthHeaderFunction:'));
const code = block.slice(block.indexOf('FunctionCode: |') + 'FunctionCode: |'.length).split('\n')
  .slice(1).filter((_, i, lines) => lines.slice(0, i + 1).every((l) => l === '' || l.startsWith('        '))).join('\n');
type Headers = Record<string, { value: string }>;
const handler = new Function(`${code}; return handler;`)() as (event: { response: { statusCode: number; headers: Headers } }) => { headers: Headers };

describe('the MCP endpoint\'s CloudFront auth header function', () => {
  it('restores the header API Gateway renamed', () => {
    const value = 'Bearer resource_metadata="https://updraft.example/.well-known/oauth-protected-resource/api/mcp"';
    const out = handler({ response: { statusCode: 401, headers: { 'x-amzn-remapped-www-authenticate': { value }, 'content-type': { value: 'application/json' } } } });
    expect(out.headers).toEqual({ 'www-authenticate': { value }, 'content-type': { value: 'application/json' } });
  });

  it('leaves other responses, and a header already there, alone', () => {
    expect(handler({ response: { statusCode: 200, headers: { 'content-type': { value: 'application/json' } } } }).headers).toEqual({ 'content-type': { value: 'application/json' } });
    const both = { 'www-authenticate': { value: 'Bearer' }, 'x-amzn-remapped-www-authenticate': { value: 'Bearer x' } };
    expect(handler({ response: { statusCode: 401, headers: { ...both } } }).headers).toEqual(both);
  });

  it('is attached to /api/mcp ahead of /api/*', () => {
    const mcp = template.indexOf('- PathPattern: /api/mcp');
    expect(mcp).toBeGreaterThan(0);
    expect(mcp).toBeLessThan(template.indexOf('- PathPattern: /api/*'));
    expect(template.slice(mcp, template.indexOf('- PathPattern: /api/*'))).toContain('FunctionARN: !GetAtt McpAuthHeaderFunction.FunctionARN');
  });
});
