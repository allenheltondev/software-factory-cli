import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { StartIssueCard } from './start-issue';

const triggers = [
  { repository: 'acme/web', label: 'updraft' },
  { repository: 'acme/api', label: 'ready' },
];

describe('StartIssueCard', () => {
  it('says up front that the App applies the label, then starts the chosen issue', async () => {
    const startIssue = vi.fn().mockResolvedValue({ repository: 'acme/api', issue: 12, label: 'ready', requestedBy: 'pat', appliedBy: 'updraft[bot]' });
    const onStarted = vi.fn();
    render(<StartIssueCard api={{ startIssue }} installationId={55} triggers={triggers} onStarted={onStarted} />);
    expect(screen.getByTestId('start-issue')).toHaveTextContent(/shows as added by the App, not by you/);
    expect(screen.getByTestId('start-issue')).toHaveTextContent(/leaves a short comment on the issue/);
    const button = screen.getByRole('button', { name: /add label and start/i });
    expect(button).toBeDisabled();

    await userEvent.selectOptions(screen.getByLabelText(/repository and label/i), 'acme/api\u0000ready');
    await userEvent.type(screen.getByTestId('start-issue-number'), '#12');
    await userEvent.click(button);
    await waitFor(() => expect(startIssue).toHaveBeenCalledWith(55, { repository: 'acme/api', issue: 12, label: 'ready' }));
    expect(await screen.findByTestId('start-issue-done')).toHaveTextContent('updraft[bot] added ready to acme/api#12 for @pat');
    expect(onStarted).toHaveBeenCalledOnce();
  });

  it('shows why an issue could not be started', async () => {
    const startIssue = vi.fn().mockRejectedValue(new ApiError(409, 'already_labeled', '#12 already has the "updraft" label'));
    render(<StartIssueCard api={{ startIssue }} installationId={55} triggers={[triggers[0]!]} />);
    expect(screen.queryByLabelText(/repository and label/i)).not.toBeInTheDocument();
    await userEvent.type(screen.getByTestId('start-issue-number'), '12');
    await userEvent.click(screen.getByRole('button', { name: /add label and start/i }));
    expect(await screen.findByTestId('start-issue-error')).toHaveTextContent('already has the "updraft" label');
  });
});
