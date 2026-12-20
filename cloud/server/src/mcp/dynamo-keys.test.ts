import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { createDynamoMcpKeyStore, type McpKey } from './keys.js';

const row: McpKey = { keyId: '0123456789abcdef', label: 'laptop', scopes: ['jobs:read'], prefix: 'updraft_mcp_0123456789abcdef', hash: 'a'.repeat(64),
  userSub: 'user-1', username: 'pat', createdAt: '2026-12-20T00:00:00.000Z', expiresAt: '2027-03-20T00:00:00.000Z' };
const canceled = (codes: string[]) => new TransactionCanceledException({ message: 'canceled', $metadata: {}, CancellationReasons: codes.map((Code) => ({ Code })) });

describe('assistant key store', () => {
  it('writes the key and its place under the cap in one transaction', async () => {
    const send = vi.fn().mockResolvedValue({});
    const keys = createDynamoMcpKeyStore('t', { send } as never);
    expect(await keys.put(row, 5)).toBe('stored');
    const [cmd] = send.mock.calls[0] as [TransactWriteCommand];
    expect(cmd).toBeInstanceOf(TransactWriteCommand);
    const [put, cap] = cmd.input.TransactItems!;
    expect(put!.Put).toMatchObject({ Item: { pk: 'MCPKEY#0123456789abcdef', sk: 'KEY', userSub: 'user-1' }, ConditionExpression: 'attribute_not_exists(pk)' });
    expect(cap!.Update).toMatchObject({ Key: { pk: 'USER#user-1', sk: 'MCPKEYS' }, UpdateExpression: 'ADD keyIds :id',
      ConditionExpression: 'attribute_not_exists(keyIds) OR size(keyIds) < :max', ExpressionAttributeValues: { ':id': new Set([row.keyId]), ':max': 5 } });
    send.mockRejectedValueOnce(canceled(['None', 'ConditionalCheckFailed']));
    expect(await keys.put(row, 5)).toBe('full');
    send.mockRejectedValueOnce(canceled(['ConditionalCheckFailed', 'None']));
    expect(await keys.put(row, 5)).toBe('conflict');
  });

  it("revokes only the person's own key, and drops a stale id from their list", async () => {
    const send = vi.fn().mockResolvedValue({});
    const keys = createDynamoMcpKeyStore('t', { send } as never);
    expect(await keys.remove('user-1', row.keyId)).toBe(true);
    const [cmd] = send.mock.calls[0] as [TransactWriteCommand];
    expect(cmd.input.TransactItems![0]!.Delete).toMatchObject({ ConditionExpression: 'userSub = :sub', ExpressionAttributeValues: { ':sub': 'user-1' } });
    send.mockReset().mockRejectedValueOnce(canceled(['ConditionalCheckFailed', 'None'])).mockResolvedValueOnce({});
    expect(await keys.remove('user-2', row.keyId)).toBe(false);
    expect(send.mock.calls[1]![0]).toBeInstanceOf(UpdateCommand);
    expect((send.mock.calls[1]![0] as UpdateCommand).input.Key).toEqual({ pk: 'USER#user-2', sk: 'MCPKEYS' });
  });

  it('lists from the id set, consistently, and forgets ids whose rows are gone', async () => {
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof GetCommand) return { Item: { keyIds: new Set([row.keyId, 'ffffffffffffffff']) } };
      if (cmd instanceof BatchGetCommand) return { Responses: { t: [{ pk: 'MCPKEY#x', sk: 'KEY', ...row }] } };
      return {};
    });
    const keys = createDynamoMcpKeyStore('t', { send } as never);
    expect((await keys.list('user-1')).map((k) => k.keyId)).toEqual([row.keyId]);
    expect((send.mock.calls[0]![0] as GetCommand).input.ConsistentRead).toBe(true);
    const forget = send.mock.calls.map((c) => c[0]).find((c): c is UpdateCommand => c instanceof UpdateCommand)!;
    expect(forget.input).toMatchObject({ UpdateExpression: 'DELETE keyIds :ids', ExpressionAttributeValues: { ':ids': new Set(['ffffffffffffffff']) } });
  });
});
