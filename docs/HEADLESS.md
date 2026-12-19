# Headless Mode

Run OpenAgent non-interactively for scripts, CI, and other agents — the same workflow as
`claude -p`, `codex exec`, and `opencode run`.

```bash
openagent -p "explain what src/cli.js does"
```

Headless mode prints no banner, spinners, or ANSI styling. The answer goes to **stdout**;
progress and logs go to **stderr**, so you can pipe the output safely.

## Flags

| Flag | Description |
|------|-------------|
| `-p, --print [prompt]` | Run one prompt and exit. Piped stdin is **prepended** as context; with no prompt, stdin *is* the prompt. Words after `-p` are joined into the prompt. |
| `--output-format <fmt>` | `text` (default), `json`, or `stream-json`. |
| `--max-turns <n>` | Cap agent iterations (positive integer). |
| `-m, --model <id>` | Model id, e.g. `anthropic/claude-sonnet-4.5`, `ollama/qwen3`. Defaults to `$OPENAGENT_MODEL`, then the most recently used model. |
| `--permission-mode <mode>` | `read-only`, `plan`, `ask`, `accept-edits`, or `auto`. **Headless default: `accept-edits`.** `ask` can't prompt in headless mode, so every approval request is **denied automatically** with a message on stderr. |
| `--allowed-tools <rules>` | Comma-separated allow rules, e.g. `read_file,exec(npm test:*)`. Commas inside `(...)` are preserved. Can be repeated. |
| `--disallowed-tools <rules>` | Comma-separated deny rules, e.g. `exec(git push:*)`. |
| `-c, --continue` | Resume the most recent session for the working directory. |
| `-r, --resume [id]` | Resume a specific session (id, or a unique prefix/suffix). Interactively, `--resume` with no id opens the picker. |
| `--cwd <dir>` | Working directory (default: current directory). |
| `--trust-project` | Apply the working directory's `.openagent` config for this run (see [Folder trust](#folder-trust)). |
| `-q, --quiet` | Suppress progress output on stderr (errors are still shown). |
| `--full-access` | Alias for `--permission-mode auto`. |

`--continue`, `--resume`, `--model`, `--permission-mode`, and the tool rules also work in
interactive mode.

## Output formats

### `text`

Prints only the final answer:

```bash
openagent -p "what's the latest version in CHANGELOG.md?" > answer.txt
```

### `json`

Prints a single JSON object on one line:

```json
{
  "type": "result",
  "subtype": "success",
  "is_error": false,
  "result": "The final answer…",
  "session_id": "session_1792761912343_lnt25f",
  "num_turns": 3,
  "duration_ms": 8421,
  "total_cost_usd": 0.0123,
  "usage": { "input_tokens": 5120, "output_tokens": 640, "cached_tokens": 4096 },
  "stop_reason": "completed",
  "model": "anthropic/claude-sonnet-4.5"
}
```

- `subtype` is `success`, `error_max_turns`, or `error_during_execution`.
- On failure, `is_error` is `true` and an `error` field is added.
- `permission_denials` lists any tool calls that were denied.

### `stream-json`

Emits newline-delimited JSON events, one per line. Each event also has an `event` field
that matches the gateway event names in `src/gateway/events.js`.

| `type` | `event` | Fields |
|--------|---------|--------|
| `system` (`subtype: init`) | — | `model`, `cwd`, `permission_mode`, `tools`, `resumed` |
| `assistant` (`subtype: text_delta`) | `content_delta` | `delta`, `iteration` |
| `tool_use` | `tool_call_start` | `id`, `name`, `input` |
| `tool_result` | `tool_call_end` | `tool_use_id`, `name`, `is_error`, `content` |
| `system` (`subtype: status` / `retry` / `compaction` / `permission_denied`) | — | `message` … |
| `result` | `done` | same fields as the `json` result |

Every event carries `session_id` and `timestamp`.

```bash
openagent -p "run the tests and fix failures" --output-format stream-json \
  | jq -c 'select(.type=="tool_use") | {name, input}'
```

## Exit codes

| Code | Meaning |
|------|---------|
| `0` | Success |
| `1` | Runtime error (API failure, missing API key, agent error/abort, `consecutive_api_errors`) |
| `2` | Bad arguments (unknown flag, invalid value, no prompt, missing `--cwd`, session not found) |

In `json` and `stream-json` mode, errors are still written to stdout as a `result` object with
`is_error: true`.

## Examples

```bash
# Pipe context in; stdin is prepended to the prompt
git diff | openagent -p "review this diff for bugs" --output-format json

# Read-only analysis
openagent -p "summarize the architecture" --permission-mode read-only

# Let it run tests, but nothing else from the shell
openagent -p "make the failing test pass" \
  --allowed-tools "read_file,edit_file,exec(npm test:*)" \
  --disallowed-tools "exec(git push:*)" --max-turns 25

# Multi-step: continue the same session
openagent -p "add input validation to src/api.js"
openagent -c -p "now add tests for it"

# Resume a specific session by id
openagent --resume session_1792761912343_lnt25f -p "what did we change?"

# Capture the session id for later
sid=$(openagent -p "start a refactor plan" --output-format json | jq -r .session_id)
```

## Interactive approvals & modes

In interactive mode, a tool call that needs approval shows a prompt:

```
  ⚠ approval needed exec
  args   rm -rf build
  [y] allow  [a] always  [n] deny ›
```

- `y` / Enter — allow once
- `a` — always allow (session rule)
- `n` / Esc / Ctrl+C — deny

Use `/mode` to cycle through permission modes, `/mode <name>` to set one, and `/mode list` to
show them all. `/resume [id]` resumes a saved session from inside the CLI.

## Folder trust

A repository can ship OpenAgent config that runs code or widens permissions: allow rules,
`defaultMode` and hooks in `.openagent/settings.json`, the legacy `.openagent/hooks.json`,
`.openagent/providers.json` and project plugins in `.openagent/plugins/`. That config is
ignored until you trust the folder; deny and ask rules always apply.

- Interactive runs ask once when such config exists (no / this session / remember the folder).
  Remembered folders are stored in `~/.openagent/trusted-folders.json` and cover subfolders.
- Headless runs never prompt: unless the folder is already remembered, they print a notice on
  stderr and ignore the config. Pass `--trust-project` or set `OPENAGENT_TRUST_PROJECT=1` to
  apply it for one run.

## GitHub Action

A composite action lives at `.github/actions/openagent`:

```yaml
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - id: agent
        uses: ./.github/actions/openagent
        with:
          prompt: "Review the changes in this PR and list any bugs."
          model: anthropic/claude-sonnet-4.5
          permission-mode: read-only
          allowed-tools: "read_file,exec(git diff:*)"
          openrouter-api-key: ${{ secrets.OPENROUTER_API_KEY }}
      - run: echo "${{ steps.agent.outputs.result }}"
```

**Inputs:** `prompt` (required), `openrouter-api-key` (required), `model`, `permission-mode`
(default `accept-edits`), `allowed-tools`, `disallowed-tools`, `max-turns`, `working-directory`,
`trust-project` (default `false`; only enable it for code you trust, never for pull requests
from forks), `node-version`.

The action runs the OpenAgent code at the ref you reference it by (pin a tag or commit SHA when
using it from another repository); it does not download a package from npm.

**Outputs:** `result`, `session-id`, `is-error`, `cost-usd`, `json` (path to the full result
file). The answer is also written to the job summary.

## Environment

| Variable | Purpose |
|----------|---------|
| `OPENROUTER_API_KEY` | API key (or a provider key such as `ANTHROPIC_API_KEY`; local `ollama/…` models need none) |
| `OPENAGENT_MODEL` | Default model for headless runs |
| `OPENAGENT_FULL_ACCESS=true` | Same as `--full-access` |
| `OPENAGENT_TRUST_PROJECT=1` | Same as `--trust-project` |
| `OPENAGENT_HOME` | User config directory (default `~/.openagent`): settings, MCP servers and tokens, trusted folders, plugins, history |
| `OPENAGENT_STDIN_TIMEOUT_MS` | How long to wait for the first stdin chunk when no `-p` prompt text is given (default `5000`). With prompt text the wait is 1.5s. Once data starts flowing, stdin is read to EOF. |
