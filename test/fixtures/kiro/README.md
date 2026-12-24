# Kiro CLI output fixtures

Written by the real `kiro-cli` 3.5.0 (Linux x86_64, the release the job image pins), run as the
adapter runs it: `chat --no-interactive --v3 --trust-all-tools --output-format stream-json`.
Only the working directory's path was changed.

- `stream-json-3.5.0.jsonl`: a run with two shell commands, the second exiting 3. The model
  service was a local stand-in, not Kiro's, so the replies, the credit amounts and the model
  list are made up; every record's shape is Kiro's own. The stand-in also sent token counts
  (`metadataEvent.tokenUsage`). None of them is in the output: this release drops them.
- `stream-json-error-3.5.0.jsonl`: a run that failed (exit 1) because no model service answered.
