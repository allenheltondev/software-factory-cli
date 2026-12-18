import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import type { BenchmarkKey, BenchmarkKeysView } from '../api/client';
import { fakeApi } from '../test/fakeApi';
import { BenchmarkKeysPage } from './BenchmarkKeysPage';

const PLAINTEXT = `updraft_bk_55_0123456789abcdef_${'a'.repeat(64)}`;
const KEY: BenchmarkKey = { keyId: '0123456789abcdef', name: 'Nimbus', scopes: ['benchmark:read', 'benchmark:dispatch'], prefix: 'updraft_bk_55_0123456789abcdef', createdAt: '2026-12-18T00:00:00.000Z', createdBy: 'pat' };
const view = (over: Partial<BenchmarkKeysView> = {}): BenchmarkKeysView => ({
  keys: [], enabled: true, max: 10, scopes: ['benchmark:read', 'benchmark:dispatch', 'benchmark:validate'], ...over,
});

const show = (api: ReturnType<typeof fakeApi>) =>
  render(
    <MemoryRouter initialEntries={['/installations/55/benchmark-keys']}>
      <Routes>
        <Route path="/installations/:id/benchmark-keys" element={<BenchmarkKeysPage api={api} />} />
      </Routes>
    </MemoryRouter>,
  );

describe('BenchmarkKeysPage', () => {
  it('creates a key with its scopes and shows the key once, until dismissed', async () => {
    const createBenchmarkKey = vi.fn().mockResolvedValue({ ...view({ keys: [KEY] }), key: KEY, plaintext: PLAINTEXT });
    show(fakeApi({ benchmarkKeys: vi.fn().mockResolvedValue(view()), createBenchmarkKey }));
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Name'), 'Nimbus');
    const create = screen.getByRole('button', { name: 'Create key' });
    expect(create).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /benchmark:read/ }));
    await user.click(screen.getByRole('checkbox', { name: /benchmark:dispatch/ }));
    await user.click(create);
    expect(createBenchmarkKey).toHaveBeenCalledWith(55, { name: 'Nimbus', scopes: ['benchmark:read', 'benchmark:dispatch'] });
    expect(await screen.findByTestId('benchmark-key-plaintext')).toHaveTextContent(PLAINTEXT);
    expect(screen.getByTestId('benchmark-key-created')).toHaveTextContent('never shown again');
    // Listed by prefix only.
    const row = screen.getByTestId(`benchmark-key-${KEY.keyId}`);
    expect(row).toHaveTextContent('updraft_bk_55_0123456789abcdef_…');
    expect(row).not.toHaveTextContent('a'.repeat(64));
    expect(row).toHaveTextContent('Never used');
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByTestId('benchmark-key-plaintext')).toBeNull();
    expect(document.body).not.toHaveTextContent(PLAINTEXT);
  });

  it('revokes a key', async () => {
    const revokeBenchmarkKey = vi.fn().mockResolvedValue(view());
    show(fakeApi({ benchmarkKeys: vi.fn().mockResolvedValue(view({ keys: [{ ...KEY, lastUsedAt: new Date().toISOString() }] })), revokeBenchmarkKey }));
    const row = await screen.findByTestId(`benchmark-key-${KEY.keyId}`);
    expect(row).toHaveTextContent('Last used');
    await userEvent.click(within(row).getByRole('button', { name: 'Revoke' }));
    expect(revokeBenchmarkKey).toHaveBeenCalledWith(55, KEY.keyId);
    await waitFor(() => expect(screen.queryByTestId(`benchmark-key-${KEY.keyId}`)).toBeNull());
  });

  it('says when benchmarks are not enabled for the installation and offers no form', async () => {
    show(fakeApi({ benchmarkKeys: vi.fn().mockResolvedValue(view({ enabled: false })) }));
    expect(await screen.findByTestId('benchmark-keys-off')).toHaveTextContent('not enabled');
    expect(screen.queryByRole('button', { name: 'Create key' })).toBeNull();
  });
});
