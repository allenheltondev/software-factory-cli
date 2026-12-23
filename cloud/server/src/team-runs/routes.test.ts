import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * The team run routes in the webhook function (#241): no API Gateway authorizer, so the function
 * is their authentication. A SigV4 identity alone (what AWS_IAM used to vouch for) is no longer
 * accepted, and a key that is not even shaped like one is refused before anything is read.
 */

let handler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;

beforeAll(async () => {
  ({ handler } = (await import('../webhook-lambda.js')) as unknown as { handler: typeof handler });
});

const event = (resource: string, httpMethod: string, headers: Record<string, string> = {}, identity: Record<string, string> = {}) => ({
  resource, httpMethod, path: resource, headers, body: httpMethod === 'POST' ? '{}' : null, isBase64Encoded: false,
  pathParameters: null, queryStringParameters: null,
  requestContext: { identity },
}) as unknown as APIGatewayProxyEvent;

describe('team run routes (#241)', () => {
  it('refuses a request without a key, even one that carries an IAM identity, with 401 unauthorized', async () => {
    const res = await handler(event('/api/team-runs/catalog', 'GET', {}, { userArn: 'arn:aws:iam::123456789012:user/nimbus', accountId: '123456789012' }));
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ disposition: 'unauthorized' });
  });

  it('refuses a malformed key with 401 and never echoes it', async () => {
    const res = await handler(event('/api/team-runs/catalog', 'GET', { 'X-Api-Key': 'sk-not-an-updraft-key-0123456789' }));
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toContain('sk-not');
  });

  it('checks the key on every team run route', async () => {
    for (const [resource, method] of [['/api/team-runs/catalog', 'GET'], ['/api/team-runs/jobs/{jobId}', 'GET'], ['/api/team-runs', 'POST']] as const) {
      const res = await handler(event(resource, method));
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body)).toEqual({ disposition: 'unauthorized' });
    }
  });

  it('answers 404 on a team run route that does not exist', async () => {
    const res = await handler(event('/api/team-runs/{proxy+}', 'GET'));
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ disposition: 'not_found' });
  });
});
