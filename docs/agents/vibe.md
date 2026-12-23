# Mistral Vibe in local Updraft

Install the [Vibe CLI](https://docs.mistral.ai/vibe/code/cli/install-setup) on the
machine running Updraft and make sure `vibe --version` works. The adapter was
tested with Vibe 3.1.4.

In your local Updraft config, use `execution.mode: live` and add a profile to a pool
used by an implementation or review workflow. Set `model` to a Vibe model alias. Omit it to
use the model selected in Vibe. Set `effort` to a reasoning level. Omit it to keep the level
in the model's Vibe config, or the provider's default when that sets none.

```yaml
execution:
  mode: live
agents:
  mistral:
    adapter: vibe
    model: devstral-local
    effort: high
    maxConcurrent: 1
pools:
  mistral:
    agents: [mistral]
```

- **Mistral API credits.** Set `MISTRAL_API_KEY` in the environment that starts
  Updraft. Configure the Mistral model you have access to in Vibe and use that
  alias as the profile's `model`. Keep the key out of Updraft YAML. See
  [Vibe API keys and profiles](https://docs.mistral.ai/vibe/code/cli/api-keys-profiles).
- **Open weights.** Serve your model through Ollama, llama.cpp, LM Studio, or
  another OpenAI-compatible server. Add its provider URL and model alias to your
  Vibe config, then use that alias in Updraft. A key is only needed if your
  endpoint requires one. See [Vibe offline models](https://docs.mistral.ai/vibe/code/cli/offline-models).

`effort` becomes `vibe --thinking <level>`, which applies to that run and is not saved. Vibe
3.1.4 knows `off`, `low`, `medium`, `high`, `xhigh` and `max`, also takes a level the model's
`thinking_levels` lists, and sends the level to the provider as written, so the provider decides
whether the model takes it. Mistral 5 models take `low`, `high` and `max`, and run at `high` when
no level is sent. Several profiles can share a model and differ only in `effort`.

For local inference with background network calls disabled, set
`enable_telemetry = false` and `enable_update_checks = false` in Vibe's config
and disable any tools or connectors that use remote services.

**Default permission profile: full auto.** Updraft runs Vibe headlessly in the job worktree as

```text
vibe --workdir <worktree> --output text --trust --auto-approve <agents.<name>.args> --prompt
```

- `--auto-approve` approves every tool call, the equivalent of Claude Code's
  `bypassPermissions` and Kiro's `--trust-all-tools`. Since Vibe 2.11.1 a headless run without it
  denies each call that would ask (`Tool call denied: file_system.bash (needs approval, which a
  headless run cannot give)`), which includes tests and `git commit`. It is not a sandbox:
  commands run as your user. See [isolation](../isolation.md).
- `--trust` trusts the worktree for that run only. Without it Vibe ignores the repository's
  `AGENTS.md` and project configuration.

For a narrower profile, set `--approval-policy <name>`, `--smart-approve` or
`--agent <policy name>` in the agent's `args`; any of them replaces `--auto-approve`. A
`default_approval_policy` in Vibe's own config does not. Whatever Vibe then cannot commit,
Updraft [commits after the run](../verification.md#uncommitted-files).

Updraft runs the repository's configured verification commands as usual.
`updraft agents` checks discovery without calling a model. Its `--deep` probe
uses the active model in Vibe's own configuration.

This adapter supports implementation, review, and revision in local Updraft.
Host runs record Vibe's reported input, output and cached tokens, model steps,
and estimated cost when available. With local OpenTelemetry enabled, they appear
on the agent-run span. Vibe can report cost as zero for an unpriced model, so
use your Mistral account for actual credit charges.
Updraft removes the temporary export and its journal copies after the run. If
cleanup fails, the worker logs the directory and retries on startup once the run
is closed.
