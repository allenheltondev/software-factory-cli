import { useState, type FormEvent } from 'react';
import { Alert, Button, Card, CardBody, CardDescription, CardHeader, CardTitle, Input, Select } from '@readysetcloud/ui';
import type { ApiClient, StartedIssue } from '../api/client';

type Trigger = { repository: string; label: string };
type State = { state: 'idle' | 'busy' } | { state: 'done'; started: StartedIssue } | { state: 'error'; message: string };

const key = (t: Trigger) => `${t.repository}\u0000${t.label}`;

/**
 * Start work on an issue without going to GitHub: the Updraft App applies the trigger label for
 * you. Says plainly what happens on GitHub, before and after: the label shows as applied by the
 * App, the job counts as started by you, and the App leaves a note on the issue saying so.
 * `triggers`: the labels you may start a job with (the overview's), in repositories that run them.
 */
export function StartIssueCard({ api, installationId, triggers, onStarted }: {
  api: Pick<ApiClient, 'startIssue'>;
  installationId: number;
  triggers: Trigger[];
  onStarted?: () => void;
}) {
  const [choice, setChoice] = useState(() => (triggers[0] ? key(triggers[0]) : ''));
  const [issue, setIssue] = useState('');
  const [state, setState] = useState<State>({ state: 'idle' });
  const trigger = triggers.find((t) => key(t) === choice) ?? triggers[0];
  const number = Number(issue.trim().replace(/^#/, ''));
  const valid = Number.isSafeInteger(number) && number > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!trigger || !valid) return;
    setState({ state: 'busy' });
    try {
      const started = await api.startIssue(installationId, { repository: trigger.repository, issue: number, label: trigger.label });
      setState({ state: 'done', started });
      setIssue('');
      onStarted?.();
    } catch (err) {
      setState({ state: 'error', message: err instanceof Error ? err.message : 'The issue could not be started.' });
    }
  }

  if (!trigger) return null;
  return (
    <Card data-testid="start-issue">
      <CardHeader>
        <CardTitle>Start work on an issue</CardTitle>
        <CardDescription>
          The Updraft GitHub App adds the <code>{trigger.label}</code> label to the issue for you. On GitHub the label shows as added by the App, not
          by you. Updraft records the job as started by you, and the App leaves a short comment on the issue saying you asked for it.
        </CardDescription>
      </CardHeader>
      <CardBody>
        <form className="flex flex-col gap-3 sm:flex-row sm:items-end" onSubmit={(e) => void submit(e)}>
          {triggers.length > 1 && (
            <Select label="Repository and label" value={choice} onChange={(e) => setChoice(e.target.value)}>
              {triggers.map((t) => (
                <option key={key(t)} value={key(t)}>
                  {t.repository} · {t.label}
                </option>
              ))}
            </Select>
          )}
          <Input
            label={triggers.length > 1 ? 'Issue number' : `Issue number in ${trigger.repository}`}
            inputMode="numeric"
            placeholder="123"
            value={issue}
            onChange={(e) => setIssue(e.target.value)}
            data-testid="start-issue-number"
          />
          <Button type="submit" loading={state.state === 'busy'} disabled={!valid}>
            Add label and start
          </Button>
        </form>
        {state.state === 'done' && (
          <Alert variant="success" className="mt-3" data-testid="start-issue-done">
            {state.started.appliedBy} added <code>{state.started.label}</code> to {state.started.repository}#{state.started.issue} for @{state.started.requestedBy}.
            The job appears here within a few seconds.
          </Alert>
        )}
        {state.state === 'error' && (
          <Alert variant="error" className="mt-3" data-testid="start-issue-error">
            {state.message}
          </Alert>
        )}
      </CardBody>
    </Card>
  );
}
