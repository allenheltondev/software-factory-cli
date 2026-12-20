import type { DeleteCommand, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { createDynamoOAuthStore } from './store.js';

const later = () => Math.floor(Date.now() / 1000) + 60;
const earlier = () => Math.floor(Date.now() / 1000) - 60;

describe('OAuth store', () => {
  it('keeps each record under its own key with its expiry as the TTL', async () => {
    const send = vi.fn().mockResolvedValue({});
    const store = createDynamoOAuthStore('t', { send } as never);
    const expiresAt = later();
    await store.putClient({ clientId: 'updraft_client_1', clientName: 'Claude', redirectUris: ['https://claude.ai/cb'], createdAt: 1, expiresAt } as never);
    const [cmd] = send.mock.calls[0] as [PutCommand];
    expect(cmd).toBeInstanceOf(PutCommand);
    expect(cmd.input.Item).toMatchObject({ pk: 'MCPOAUTH#CLIENT#updraft_client_1', sk: 'CLIENT', ttl: expiresAt, clientName: 'Claude' });
  });

  it('reads consistently, and treats a record past its expiry as gone though TTL has not removed it', async () => {
    const send = vi.fn().mockResolvedValueOnce({ Item: { pk: 'p', sk: 's', ttl: 1, tokenId: 'a', expiresAt: later() } }).mockResolvedValueOnce({ Item: { tokenId: 'b', expiresAt: earlier() } });
    const store = createDynamoOAuthStore('t', { send } as never);
    expect(await store.getToken('a')).toEqual({ tokenId: 'a', expiresAt: expect.any(Number) });
    expect((send.mock.calls[0]![0] as GetCommand).input).toMatchObject({ Key: { pk: 'MCPOAUTH#TOKEN#a', sk: 'TOKEN' }, ConsistentRead: true });
    expect(await store.getToken('b')).toBeNull();
  });

  it('takes a code by deleting it, so only one exchange gets it', async () => {
    const send = vi.fn().mockResolvedValueOnce({ Attributes: { codeHash: 'h', expiresAt: later() } }).mockResolvedValueOnce({});
    const store = createDynamoOAuthStore('t', { send } as never);
    expect(await store.takeCode('h')).toMatchObject({ codeHash: 'h' });
    expect((send.mock.calls[0]![0] as DeleteCommand).input).toMatchObject({ Key: { pk: 'MCPOAUTH#CODE#h', sk: 'CODE' }, ReturnValues: 'ALL_OLD' });
    expect(await store.takeCode('h')).toBeNull();
  });

  it('marks a refresh token used once, conditionally', async () => {
    const send = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'ConditionalCheckFailedException' }));
    const store = createDynamoOAuthStore('t', { send } as never);
    expect(await store.useRefresh('r', 't5')).toBe(true);
    const cmd = send.mock.calls[0]![0] as UpdateCommand;
    expect(cmd.input).toMatchObject({ Key: { pk: 'MCPOAUTH#TOKEN#r', sk: 'TOKEN' }, ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(usedAt)' });
    expect(await store.useRefresh('r', 't6')).toBe(false);
    send.mockRejectedValueOnce(new Error('throttled'));
    await expect(store.useRefresh('r', 't7')).rejects.toThrow('throttled');
  });
});
