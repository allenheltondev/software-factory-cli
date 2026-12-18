import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { createDynamoBenchmarkKeyStore, type BenchmarkKey } from './api-keys.js';

const row: BenchmarkKey = { keyId: '0123456789abcdef', name: 'Nimbus', scopes: ['benchmark:read'], prefix: 'updraft_bk_55_0123456789abcdef', hash: 'a'.repeat(64), createdAt: '', createdBy: 'pat' };
const canceled = (codes: string[]) => new TransactionCanceledException({ message: 'canceled', $metadata: {}, CancellationReasons: codes.map((Code) => ({ Code })) });

describe('benchmark key store (#241)', () => {
  it('writes a key with the uninstall check and the cap counter in one transaction', async () => {
    const send = vi.fn().mockResolvedValue({});
    const keys = createDynamoBenchmarkKeyStore('t', { send } as never);
    expect(await keys.put(55, row, 10)).toBe('stored');
    const [cmd] = send.mock.calls[0] as [TransactWriteCommand];
    expect(cmd).toBeInstanceOf(TransactWriteCommand);
    const items = cmd.input.TransactItems!;
    expect(items).toHaveLength(3);
    expect(items[2]!.Update).toMatchObject({ Key: { pk: 'TENANT#55', sk: 'BENCHKEYS' }, UpdateExpression: 'ADD #count :one',
      ConditionExpression: 'attribute_not_exists(#count) OR #count < :max', ExpressionAttributeValues: { ':one': 1, ':max': 10 } });
  });

  it("answers 'full' when the counter is at the cap, and 'uninstalled' / 'conflict' as before", async () => {
    const send = vi.fn();
    const keys = createDynamoBenchmarkKeyStore('t', { send } as never);
    send.mockRejectedValueOnce(canceled(['None', 'None', 'ConditionalCheckFailed']));
    expect(await keys.put(55, row, 10)).toBe('full');
    send.mockRejectedValueOnce(canceled(['ConditionalCheckFailed', 'None', 'None']));
    expect(await keys.put(55, row, 10)).toBe('uninstalled');
    send.mockRejectedValueOnce(canceled(['None', 'ConditionalCheckFailed', 'None']));
    expect(await keys.put(55, row, 10)).toBe('conflict');
  });

  it('revokes the row and gives its place back together; a missing row is false; a zero count never blocks a revoke', async () => {
    const send = vi.fn().mockResolvedValue({});
    const keys = createDynamoBenchmarkKeyStore('t', { send } as never);
    expect(await keys.remove(55, row.keyId)).toBe(true);
    const [cmd] = send.mock.calls[0] as [TransactWriteCommand];
    expect(cmd.input.TransactItems![1]!.Update).toMatchObject({ Key: { pk: 'TENANT#55', sk: 'BENCHKEYS' }, ExpressionAttributeValues: { ':minus': -1 } });
    send.mockReset().mockRejectedValueOnce(canceled(['ConditionalCheckFailed', 'None']));
    expect(await keys.remove(55, row.keyId)).toBe(false);
    send.mockReset().mockRejectedValueOnce(canceled(['None', 'ConditionalCheckFailed'])).mockResolvedValueOnce({});
    expect(await keys.remove(55, row.keyId)).toBe(true);
    expect(send.mock.calls[1]![0]).toBeInstanceOf(DeleteCommand);
  });
});
