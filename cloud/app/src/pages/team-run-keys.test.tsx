import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import type { TeamRunKey, TeamRunKeysView } from '../api/client';
import { fakeApi } from '../test/fakeApi';
import { TeamRunKeysPage } from './TeamRunKeysPage';

const PLAINTEXT = `updraft_tr_55_0123456789abcdef_${'a'.repeat(64)}`;
const KEY: TeamRunKey = { keyId: '0123456789abcdef', name: 'Nimbus', scopes: ['team-runs:read', 'team-runs:start'], prefix: 'updraft_tr_55_0123456789abcdef', createdAt: '2026-12-18T00:00:00.000Z', createdBy: 'pat' };
const view = (over: Partial<TeamRunKeysView> = {}): TeamRunKeysView => ({
  keys: [], max: 10, scopes: ['team-runs:read', 'team-runs:start'], ...over,
});

const show = (api: ReturnType<typeof fakeApi>) =>
  render(
    <MemoryRouter initialEntries={['/installations/55/team-run-keys']}>
      <Routes>
        <Route path="/installations/:id/team-run-keys" element={<TeamRunKeysPage api={api} />} />
      </Routes>
    </MemoryRouter>,
  );

describe('TeamRunKeysPage', () => {
  it('creates a key with its scopes and shows the key once, until dismissed', async () => {
    const createTeamRunKey = vi.fn().mockResolvedValue({ ...view({ keys: [KEY] }), key: KEY, plaintext: PLAINTEXT });
    show(fakeApi({ teamRunKeys: vi.fn().mockResolvedValue(view()), createTeamRunKey }));
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Name'), 'Nimbus');
    const create = screen.getByRole('button', { name: 'Create key' });
    expect(create).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /team-runs:read/ }));
    await user.click(screen.getByRole('checkbox', { name: /team-runs:start/ }));
    await user.click(create);
    expect(createTeamRunKey).toHaveBeenCalledWith(55, { name: 'Nimbus', scopes: ['team-runs:read', 'team-runs:start'] });
    expect(await screen.findByTestId('team-run-key-plaintext')).toHaveTextContent(PLAINTEXT);
    expect(screen.getByTestId('team-run-key-created')).toHaveTextContent('never shown again');
    // Listed by prefix only.
    const row = screen.getByTestId(`team-run-key-${KEY.keyId}`);
    expect(row).toHaveTextContent('updraft_tr_55_0123456789abcdef_…');
    expect(row).not.toHaveTextContent('a'.repeat(64));
    expect(row).toHaveTextContent('Never used');
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByTestId('team-run-key-plaintext')).toBeNull();
    expect(document.body).not.toHaveTextContent(PLAINTEXT);
  });

  it('revokes a key', async () => {
    const revokeTeamRunKey = vi.fn().mockResolvedValue(view());
    show(fakeApi({ teamRunKeys: vi.fn().mockResolvedValue(view({ keys: [{ ...KEY, lastUsedAt: new Date().toISOString() }] })), revokeTeamRunKey }));
    const row = await screen.findByTestId(`team-run-key-${KEY.keyId}`);
    expect(row).toHaveTextContent('Last used');
    await userEvent.click(within(row).getByRole('button', { name: 'Revoke' }));
    expect(revokeTeamRunKey).toHaveBeenCalledWith(55, KEY.keyId);
    await waitFor(() => expect(screen.queryByTestId(`team-run-key-${KEY.keyId}`)).toBeNull());
  });
});
