# Checkpoints, Custom Commands & Markdown Subagents

OpenAgent supports three Claude-Code / OpenCode-style features:

| Feature | Claude Code equivalent | Where it lives |
|---|---|---|
| Automatic per-turn checkpoints + `/rewind` | `/rewind`, OpenCode `/undo` | `src/agent/TurnCheckpointer.js` |
| Markdown custom slash commands | `.claude/commands/*.md` | `src/commands/markdownLoader.js`, `src/cli/extendedCommands.js` |
| Markdown subagents | `.claude/agents/*.md` | `src/commands/markdownLoader.js`, `src/agent/subagents/specializations.js` |

---

## 1. Automatic checkpoints & `/rewind`

Each user prompt starts a **turn** (the CLI calls `beginTurn(label)`). Before any OpenAgent file tool
changes a path, it calls `capture(path)`. The first capture of a path in a turn stores the original
content, or a "did-not-exist" marker for new files.

Tools that capture: `write_file`, `edit_file` (all modes, including `undo`), `search_and_replace`,
`delete_file` (files and whole directories), `move_file` (source and destination), `apply_patch`
(add/update/delete), `write_file_blocks`, `multi_edit`, and `applyMultiFileEdits()` in `EditEngine.js`.

### Commands

| Command | Effect |
|---|---|
| `/rewind` or `/rewind list` | List turns that changed files (oldest → newest) |
| `/rewind <id>` | Restore every file changed in turn `<id>` **and every later turn** to its state before `<id>`. Files that didn't exist are deleted. |
| `/rewind last` | Rewind only the most recent turn with changes |
| `/rewind ~N` | Rewind the last N turns with changes |
| `/rewind <id> --dry-run` | Show what would be restored or deleted |
| `/checkpoints` | List checkpoints plus store size |
| `/checkpoints <id>` | Per-file `+added -removed` summary for that turn compared to current files |

Aliases: `/rw` → `/rewind`, `/cp` → `/checkpoints`.

Rewound turns are removed from history. Rewind only touches **code**; the conversation history stays as it is.

### Storage

```
<project>/.openagent/checkpoints/<sessionId>/
  manifest.json      turns → { path: { existed, blob | skipped } }
  blobs/<sha256>     original file bytes (content-addressed, deduplicated)
```

- Keeps the last **50 turns** per session and the newest **10 session** folders. Unreferenced blobs are garbage-collected.
- Files **> 5 MB** and **binary files** (NUL byte in the first 8 KB) are recorded as `skipped` and are **not restorable**.
- Paths inside `.git` and inside the checkpoint store are never captured.
- Works in non-git directories. (`.openagent/` is already in `.gitignore`.)
- Disable with `OPENAGENT_CHECKPOINTS=off`.
- `capture()` does nothing until `beginTurn()` is called, so SDK and test usage never writes checkpoint data.

### API

```js
import * as cp from './src/agent/TurnCheckpointer.js';
cp.configure({ rootDir, sessionId, maxTurns, maxFileBytes });  // optional
await cp.beginTurn('user prompt text');
await cp.capture(absPath);            // before mutating
await cp.listTurns();                 // [{id,label,createdAt,current,files:[{path,status,restorable}]}]
await cp.rewind(turnId, { code: true });
await cp.rewindLast();
await cp.diffSummary(turnId);
```

### Limitations

- **Shell commands are not tracked.** Changes made through `exec` (scripts, `npm`, `git checkout`, formatters, etc.) are not captured, and rewind will not revert them. Use the git checkpoint tools (`src/tools/checkpointTools.js`) for those.
- Files changed outside OpenAgent after a checkpoint get overwritten by rewind.
- The old `/undo` (single `.bak` restore) and `edit_file { undo: true }` still work as before. `/rewind last` is the more complete replacement.

---

## 2. Custom slash commands

Put markdown files in:

| Location | Scope | Precedence |
|---|---|---|
| `<project>/.openagent/commands/**/*.md` | project | highest |
| `<project>/.claude/commands/**/*.md` | project (Claude Code compatible) | middle |
| `~/.openagent/commands/**/*.md` | user | lowest |

The command name is the relative path without `.md`, with subfolders joined by `:`. For example,
`.openagent/commands/git/commit.md` becomes `/git:commit`.

```markdown
---
description: Write a conventional commit for staged changes
argument-hint: [scope] [extra notes]
model: anthropic/claude-haiku-4.5
allowed-tools: Bash(git diff:*), Bash(git commit:*)
---
Review the staged diff and write a conventional commit message with scope `$1`.
Extra notes from the user: $ARGUMENTS

Follow the conventions in @CONTRIBUTING.md
```

Body placeholders:

- `$ARGUMENTS`: the whole argument string.
- `$1`..`$9`: positional arguments (shell-style quoting: `/cmd "two words" next`).
- If the body has no placeholders, the arguments are appended as `ARGUMENTS: ...`.
- `@path/to/file`: the file content is inlined after the reference, inside a `<file path="...">` fenced block (up to 256 KB). Paths resolve from the working directory, and `~` works. References to missing files are left as they are.

`model` and `allowed-tools` are passed back to the CLI as hints. Files are cached and reloaded when any file's mtime or the file list changes.

`/commands` lists all custom commands.

### CLI integration contract (`src/cli/extendedCommands.js`)

```js
const r = await handleExtendedCommand(name, argsString, { session, cli, print });
// false               → not ours; fall through to "Unknown command"
// true                → handled (output already printed via print)
// { prompt, model, allowedTools, command } → send `prompt` to the agent as a user message
listExtendedCommands(); // [{ name, description, source }] for /help and completion
```

---

## 3. Markdown subagents

Put files in `<project>/.openagent/agents/*.md`, `<project>/.claude/agents/*.md`, or
`~/.openagent/agents/*.md`. Precedence is the same as for commands, and markdown agents
**override built-ins with the same id**.

```markdown
---
name: security-auditor
description: Audits code for security vulnerabilities
tools: Read, Grep, Glob, web_search
model: anthropic/claude-sonnet-4.5
maxIterations: 40
---
You are a security auditor. Look for injection, authz gaps, secrets in code...
```

- `name` sets the id used by `delegate_task` (`specialization: "security-auditor"`). It is normalized to lowercase-with-dashes and defaults to the file name.
- `tools` is a comma list or YAML list. Omit it (or use `*`) for all tools. Claude Code names are mapped:
  `Read`→`read_file, read_files, read_image`, `Write`→`write_file`, `Edit`/`MultiEdit`→`edit_file, search_and_replace`,
  `Bash`→`exec, exec_background, process_status`, `Grep`→`search_in_files`, `Glob`→`find_files`,
  `LS`→`list_directory, file_tree`, `WebFetch`→`fetch_url, read_webpage`, `WebSearch`→`web_search`.
  Native OpenAgent names pass through unchanged. Unknown tools are ignored. The subagent gets a
  **restricted ToolRegistry** that contains only these tools.
- `model` overrides the parent model (`inherit` = no override).
- The body becomes the system prompt. OpenAgent appends the environment/project context as it does for built-ins.

`/agents` (when routed to `handleExtendedCommand`) lists built-in and markdown agents.
`SubagentManager.listSpecializations({ cwd })` returns the merged list.

> Note: the `delegate_task` tool schema in `src/tools/subagentTools.js` still has an `enum` of the
> built-in names. Strict providers may reject custom ids until that enum is relaxed or generated
> dynamically. That file is outside this change's scope.
