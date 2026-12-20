# 🚀 OpenAgent Changelog

## Unreleased

### Added
- **Folder trust** — project `.openagent` config (settings allow rules, `defaultMode`, hooks, providers, plugins) is ignored until the folder is trusted (`--trust-project`, `OPENAGENT_TRUST_PROJECT=1`, or the remembered list in `~/.openagent/trusted-folders.json`)
- **Headless mode** — `openagent -p` with `--output-format text|json|stream-json`, plus a composite GitHub Action at `.github/actions/openagent` (see `docs/HEADLESS.md`)
- **Direct model providers** — OpenAI, Anthropic (native Messages API), Gemini, Groq, DeepSeek, xAI, Mistral, Together, Ollama/LM Studio and custom endpoints (see `docs/PROVIDERS.md`)
- **Permission modes and rules** — `read-only`, `plan`, `ask`, `accept-edits`, `auto`, with allow/deny/ask rules and lifecycle hooks wired end to end
- **Per-turn edit checkpoints and `/rewind`** — restore files changed in a turn
- **Custom commands and agents** — markdown-defined slash commands and subagents (see `docs/COMMANDS_AND_AGENTS.md`)
- **Prompt caching and `tool_search`** â€” stable tool set with deferred skills/memory/task/subagent tools
- **Browser and checkpoint tools are wired into sessions** â€” `browser_*` (11, Playwright loaded lazily; graceful error when not installed) and `checkpoint_*` (7, git-tagged checkpoints) are registered by `AgentSession` and stay deferred behind `tool_search`. The unused `canvasTools.js` module (5 tools, incompatible with the AG-UI event API) was removed.
- **Smaller install** â€” dropped unused runtime dependencies `boxen`, `chalk`, `inquirer`, `which`; examples now use the in-repo `chalk-compat` / `inquirer-compat` shims and `node:fs`

### Security
- Gateway daemon requires `GATEWAY_AUTH_TOKEN` off loopback and restricts browser origins via `GATEWAY_CORS_ORIGINS`; the companion server follows the same rules with `OPENAGENT_COMPANION_TOKEN` / `OPENAGENT_COMPANION_ORIGINS`
- Plugin tools are treated like shell commands (at least `execute`) and need approval unless a rule allows them

### Changed
- `npm test` now runs the script tests (`tests/cli-regressions.js`, `tests/agent-workspace-test.js`) after Vitest
- `checkpointTools` now expose `execute` (was `handler`, which `ToolRegistry.register` rejects) and declare `category: 'checkpoint'` + explicit permission classes (`checkpoint_restore`/`checkpoint_delete` are destructive)

---

## v4.2.0 - Comprehensive Documentation & Tooling Release

### 📚 New Documentation

- **ENVIRONMENT_VARIABLES.md**: Complete reference for all 27 environment variables with types, defaults, descriptions, and examples
- **ARCHITECTURE.md**: System architecture with component diagrams, agent engine flow, tool system design, subagent delegation, and session management
- **TOOLS_REFERENCE.md**: Full reference for all 44 tools across 6 categories (file, shell, web, git, subagent, task) with parameters and examples
- **CLI_REFERENCE.md**: Complete CLI command reference with all `/commands`, aliases, workflow templates, and usage examples

### 🛠️ New Tools

- **`read_image`**: Read image files (PNG, JPG, GIF, WebP, BMP, SVG) and return base64 for vision analysis
- **`delete_file`**: Safe file deletion with confirmation guard (`confirm=true` required)
- **`move_file`**: Move or rename files and directories
- **`find_files`**: Find files by glob pattern with ignore support
- **`diff_files`**: Compare two files line-by-line and show differences
- **`delegate_pipeline`**: Sequential pipeline delegation where each stage uses the previous stage's output via `{{previous}}` placeholder
- **`send_subagent_message`**: Send messages to a subagent's message queue (persists after completion)
- **`get_subagent_messages`**: Retrieve and clear pending messages for a subagent
- **`set_shared_context`**: Set shared context values accessible by all subagents
- **`get_shared_context`**: Get shared context values by key or retrieve all

### ✨ CLI Improvements

- **Workflow Templates** (`/templates`): 6 built-in workflow templates — Code Review, Bug Investigation, Feature Development, Refactoring, Documentation, Test Suite Creation
- **`/doctor` command**: Environment health checks for API connection, model availability, tool registry, memory usage, and disk access
- **Smart Error Recovery**: Context-aware error suggestions based on error type
- **Intelligent Prompt Suggestions**: Context-aware suggestions for coding, file, and general tasks
- **First-Run Onboarding Wizard**: Guided setup for new users
- **Persistent Local State**: State persisted in `~/.openagent/state.json` across sessions
- **Command Aliases**: `q`=exit, `c`=chat, `a`=agent, `n`=new, `m`=model, `s`=stats, `h`=help, `t`=tools, `cl`=clear, `st`=stream, `v`=verbose, `tmp`=templates, `doc`=doctor
- **`!` Shell Prefix**: Run shell commands directly with `!<command>`

### 🔧 Tool Improvements

- **`edit_file`**: Added `useRegex` (regex patterns), `dryRun` (preview changes), `undo` (restore from .bak), `continueOnError` (batch resilience), line-level change tracking
- **`exec`**: Automatic PowerShell detection for Windows — PowerShell cmdlets auto-routed to `powershell` shell
- **`web_search`**: 8 search backends with automatic fallback — Tavily, Serper, Brave, Startpage, Searx, Mojeek, DuckDuckGo, plus result caching
- **`read_webpage`**: Multiple extraction modes (`readable`, `text`, `markdown`, `raw`) with smart HTML content detection
- **`fetch_url`**: Support for GET/POST/PUT/DELETE methods with custom headers and body

### 🏗️ Architecture Improvements

- **Native fetch (undici)**: Zero axios dependency — all HTTP uses Node.js native fetch
- **AbortController**: Request and stream cancellation support
- **Request Deduplication**: Identical in-flight requests are coalesced
- **Content-Hashed Cache Keys**: No cache collisions
- **Real Cost Tracking**: Cost data from API usage responses
- **Provider Preferences**: Latency optimization via OpenRouter provider preferences
- **Enhanced Subagent Orchestration**: Pipeline, parallel, synthesis, and message-based coordination
- **Circuit Breaker**: Automatic failure detection — stops execution after consecutive failures
- **Stall Detection**: Detects repeated identical tool calls and stops the agent

### 🐛 Bug Fixes

- Fixed context token estimation accuracy for code vs. text content
- Fixed race condition in auto-save timer with in-flight save tracking
- Fixed model selection fallback when recent model is no longer available
- Fixed tool result truncation to respect `MAX_TOOL_RESULT_CHARS` consistently
- Fixed Windows path resolution for `project:`, `workdir:`, and `workspace:` prefixes
- Fixed background process output buffer overflow (capped at 50KB, keeps last 25KB)

---

## v4.1.0 - Multimodal & Vision Release

- Vision model support with drag-and-drop image analysis
- Multimodal message construction for vision-capable models
- File drag-and-drop detection in CLI
- Mixed content handling (text + images)

## v4.0.0 - Modern Architecture Release

- Native fetch (zero axios dependency)
- AbortController for request/stream cancellation
- Request deduplication for identical in-flight requests
- Content-hashed cache keys (no collisions)
- Real cost tracking from API usage data
- Provider preferences for latency optimization
- Improved streaming with proper SSE parsing
- Enhanced subagent orchestration

## v3.0.0 - Production-Grade Release

### 🎯 Major Improvements

#### Agent Engine (`Agent.js`)
- **Enhanced Error Handling**: New custom error types (`AgentError`, `ToolExecutionError`, `ContextOverflowError`)
- **Retry Logic**: Automatic retry with exponential backoff for failed tool executions
- **Performance Metrics**: Track iterations, tool calls, errors, retries, and execution times
- **State Management**: Agent now tracks state (idle, running, paused, error, completed)
- **Parallel Tool Execution**: Independent tools (reads, searches) execute in parallel for speed
- **Improved Token Estimation**: More accurate estimation that accounts for code vs text
- **Checkpoint System**: Save and restore agent state during execution
- **New Callbacks**: `onIterationStart`, `onIterationEnd`, `onError` for better monitoring

#### OpenRouter Client (`OpenRouterClient.js`)
- **Request Caching**: Automatic caching of identical requests (5min TTL, configurable)
- **Rate Limit Handling**: Tracks rate limit headers and throttles requests accordingly
- **Budget Controls**: Track spending with configurable budget limits
- **Request Queue**: Prevents overwhelming the API with too many concurrent requests
- **Jitter in Retries**: Adds random jitter to prevent thundering herd on retries
- **Enhanced Stats**: Cache size, budget usage, rate limit remaining, avg duration

#### Tool Registry (`ToolRegistry.js`)
- **Input Validation**: Validates tool arguments against schema before execution
- **Timeout Handling**: Configurable timeouts for tool execution (default 30s)
- **Error Categorization**: Tools now return specific error types for better handling
- **Execution Statistics**: Track usage count per tool, success rates, avg duration
- **Tool Enable/Disable**: Dynamically enable/disable tools at runtime
- **Category Filtering**: Get tools by category
- **Sanitized Logging**: Automatically removes sensitive data from logs

#### CLI (`cli.js`)
- **Command Aliases**: Short aliases for common commands (q=exit, c=chat, a=agent, etc.)
- **Context Usage Display**: Shows context usage percentage in the prompt
- **Cost Tracking**: New `/cost` command to view spending breakdown
- **Session Reset**: New `/reset` command to clear everything
- **Auto-Save**: Automatic session saving every 5 minutes
- **Better Error Messages**: More informative error display
- **Performance Display**: Shows retry counts and timing info

#### Configuration (`config.js`)
- **More Models**: Added GPT-4o, O1-mini, Claude 3.5 Sonnet, Qwen Coder, etc.
- **New Categories**: Added BALANCED, AGENTS categories for better model selection
- **Performance Presets**: FAST, BALANCED, QUALITY, CODING presets
- **Better Defaults**: Claude Sonnet 4 as default (best for agents)
- **Extended Timeouts**: 2 minute default timeout for complex tasks
- **More Config Options**: Tool timeout, cache TTL, request intervals, etc.

### 🛠️ New Features

#### Quick Functions
```javascript
import { quickRun, quickChat, createAgent } from 'openagent';

// Quick one-off task
const result = await quickRun('Read package.json and summarize dependencies');

// Quick chat without tools
const response = await quickChat('What is the capital of France?');

// Create custom agent
const agent = await createAgent({ model: 'anthropic/claude-opus-4' });
```

#### Performance Presets
```javascript
import { PRESETS } from 'openagent';

// Use preset configurations
const agent = new Agent(PRESETS.CODING);  // Optimized for coding
const agent = new Agent(PRESETS.FAST);    // Optimized for speed
```

#### Minimal Registry (for testing)
```javascript
import { createMinimalRegistry } from 'openagent';

// Read-only tools, no shell/network access
const registry = createMinimalRegistry();
```

### 📊 Performance Improvements

- **Parallel Tool Execution**: Up to 3x faster for multi-file operations
- **Request Caching**: Eliminates redundant API calls
- **Better Context Management**: Smarter compaction reduces token usage
- **Optimized Retry Logic**: Faster recovery from transient failures

### 🔒 Security Improvements

- **Input Validation**: Prevents malformed tool arguments
- **Sanitized Logging**: Sensitive data removed from logs
- **Timeout Protection**: Prevents runaway tool executions
- **Budget Limits**: Prevents accidental overspending

---

## v2.0.0 - Multi-Agent Release

- Subagent delegation system
- Multi-agent orchestration
- Pipeline, parallel, and debate modes
- Session management with checkpoints
- Model browser with favorites

## v1.0.0 - Initial Release

- Core agent loop
- Tool calling system
- File, shell, web, git tools
- Streaming support
- Interactive CLI
