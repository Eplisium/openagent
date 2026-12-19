# Providers

OpenAgent uses **OpenRouter** by default. It can also call other providers directly: OpenAI, Anthropic (through its native Messages API), Google Gemini, Groq, DeepSeek, xAI, Mistral, and Together. It also works with local servers (Ollama, LM Studio) and any custom endpoint that speaks the OpenAI API or the Anthropic API.

The model id you pass (`--model`, `/model`, or the model browser) decides where a request goes. Nothing else needs to change.

## Built-in providers

| id | Kind | Base URL | Key env var | Plain `id/` prefix routes directly? |
|----|------|----------|-------------|-----------------------------|
| `openrouter` | openai-compatible | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | — (default) |
| `openai` | openai-compatible | `https://api.openai.com/v1` | `OPENAI_API_KEY` | no, use `openai-direct/` (see below) |
| `anthropic` | **anthropic** (native) | `https://api.anthropic.com/v1` | `ANTHROPIC_API_KEY` | no, use `anthropic-direct/` |
| `deepseek` | openai-compatible | `https://api.deepseek.com/v1` | `DEEPSEEK_API_KEY` | no, use `deepseek-direct/` |
| `gemini` | openai-compatible | `https://generativelanguage.googleapis.com/v1beta/openai` | `GEMINI_API_KEY` | yes |
| `groq` | openai-compatible | `https://api.groq.com/openai/v1` | `GROQ_API_KEY` | yes |
| `xai` | openai-compatible | `https://api.x.ai/v1` | `XAI_API_KEY` | yes |
| `mistral` | openai-compatible | `https://api.mistral.ai/v1` | `MISTRAL_API_KEY` | yes |
| `together` | openai-compatible | `https://api.together.xyz/v1` | `TOGETHER_API_KEY` | yes |
| `ollama` | openai-compatible, local | `http://localhost:11434/v1` | none | yes |
| `lmstudio` | openai-compatible, local | `http://localhost:1234/v1` | none | yes |

To override any base URL, set `OPENAGENT_<ID>_BASE_URL`, for example `OPENAGENT_OLLAMA_BASE_URL=http://gpu-box:11434/v1`. For OpenRouter, also set `OPENROUTER_BASE_URL`.

## How a model id picks its provider

The routing rules are applied in this order (`src/providers/registry.js → resolveModel`):

1. **`<id>-direct/<model>`** always goes to provider `<id>`. The `-direct` prefix is removed, so `anthropic-direct/claude-sonnet-4-5` sends `claude-sonnet-4-5` to `api.anthropic.com`. If the provider has no key, the request fails with a clear error naming the missing env var. It does **not** fall back to OpenRouter.
2. **`<id>/<model>`, where `<id>` is a known provider:**
   - `openai`, `anthropic`, and `deepseek` are also **OpenRouter vendor names**. So `anthropic/claude-sonnet-4.5` **stays on OpenRouter**, even if `ANTHROPIC_API_KEY` is set. This keeps existing configs and favorites working exactly as before. To send plain `anthropic/...` straight to Anthropic, set `OPENAGENT_PROVIDER_ANTHROPIC=direct` (or `OPENAGENT_PROVIDER_OPENAI` / `OPENAGENT_PROVIDER_DEEPSEEK`). In that mode the id after the slash must be the provider's own model name.
   - Every other provider id (`groq`, `gemini`, `xai`, `mistral`, `together`, `ollama`, `lmstudio`, custom ids) routes directly **only if that provider is configured**. Configured means its key env var is set, or it is local/keyless. If it isn't configured, the full id goes to OpenRouter unchanged.
3. **Anything else** goes to the default provider with the id unchanged. The default is `openrouter`. To use another, set `OPENAGENT_DEFAULT_PROVIDER`, for example `ollama`, so a bare `llama3.2` runs locally.

Only the first `/` is used for routing, so nested ids work: `lmstudio/qwen/qwen3-8b` sends `qwen/qwen3-8b` to LM Studio.

Examples:

```text
openai/gpt-5                      → OpenRouter (model "openai/gpt-5")
anthropic-direct/claude-opus-4-1  → Anthropic Messages API (model "claude-opus-4-1")
openai-direct/gpt-4o              → api.openai.com (model "gpt-4o")
groq/llama-3.3-70b-versatile      → Groq if GROQ_API_KEY is set, else OpenRouter
ollama/llama3.2:3b                → http://localhost:11434/v1 (no key needed)
gemini/gemini-2.5-flash           → Gemini OpenAI-compatible endpoint (GEMINI_API_KEY)
```

## Custom providers

Custom providers are read from `~/.openagent/providers.json` (or `$OPENAGENT_HOME/providers.json`) and then from the project's `.openagent/providers.json`. If both define the same id, the project entry wins. The file can be an array, `{ "providers": [...] }`, or a map of `id → config`:

```json
[
  { "id": "vllm", "baseURL": "http://gpu-box:8000/v1", "apiKeyEnv": "VLLM_API_KEY", "kind": "openai-compatible" },
  { "id": "corp-claude", "baseURL": "https://llm-gateway.corp/anthropic/v1", "apiKeyEnv": "CORP_KEY", "kind": "anthropic" },
  { "id": "llamacpp", "baseURL": "http://127.0.0.1:8080/v1" }
]
```

Fields:

- `id`: lowercase, `[a-z0-9_.-]`. It can't be `openrouter` or end in `-direct`.
- `baseURL`: must start with `http(s)://`.
- `apiKeyEnv`: optional. If it is omitted, the provider is treated as keyless/local.
- `kind`: `openai-compatible` (the default) or `anthropic`.
- Optional: `headers`, `local`, `name`, `supportsModelsList`, `streamUsage`, `openrouterNamespace`.

If an entry uses a built-in id, its fields override that built-in's settings.

A malformed `providers.json` is ignored and won't stop startup.

## What changes per provider

- **OpenRouter** works exactly as before. It keeps the attribution headers (`HTTP-Referer`, `X-OpenRouter-Title`) and the OpenRouter-only fields (`provider` routing prefs, `transforms`, `route`, `models`, `plugins`).
- **Direct OpenAI-compatible providers** receive the provider's own model id and a `Bearer` key (no auth header for keyless/local providers). They also get:
  - none of the OpenRouter-only fields or headers;
  - `cache_control` markers stripped;
  - `stream_options.include_usage` on providers that support it.

  OpenAI direct also gets `max_completion_tokens`. For o-series and gpt-5 models, it also drops the sampling parameters those models reject.
- **Anthropic (native)** requests are translated by `src/providers/anthropicAdapter.js`:
  - System messages become `system` blocks.
  - Assistant `tool_calls` become `tool_use` blocks.
  - `tool` messages become `tool_result` blocks, merged into one user turn.
  - Images become `image` blocks.
  - Tools become `input_schema` definitions, and `tool_choice` is mapped (`required` → `any`).
  - `cache_control` breakpoints are preserved, so prompt caching works the same way it does through OpenRouter.

  Responses come back in the OpenAI shape, both JSON and SSE. Streamed tool calls arrive as indexed `tool_calls` argument fragments, `stop_reason` becomes `finish_reason`, and usage includes `prompt_tokens_details.cached_tokens` and `cache_write_tokens`.

`new OpenRouterClient({ baseURL })` with a non-default `baseURL` still pins **every** request to that single OpenAI-compatible endpoint (the old behaviour). To pin a client to one registry provider, use `new OpenRouterClient({ providerId: 'ollama' })`.

## Model browser

On startup, the model browser asks every configured direct provider and every local provider for `GET {baseURL}/models`. The timeout is short: 1.5s for local providers, 4s for remote ones. Results are cached in memory for 5 minutes, and failures for 30 seconds. Failed requests are skipped silently.

These models are added to the OpenRouter list using their routing ids, such as `ollama/qwen3:8b` or `anthropic-direct/claude-sonnet-4-5`. They are not written to the on-disk OpenRouter model cache.

## Provider status API

`src/providers/status.js` exports `listProviders({ probe })`, which returns `[{ id, name, kind, baseURL, configured, local, isDefault, source, apiKeyEnv, modelPrefix, reachable? }]`.

`reachable` is only included when you probe:

- `probe: true` checks local providers.
- `probe: 'all'` checks every configured provider.

A provider counts as reachable if it answers with any HTTP response. A future `/providers` command will use this.

## Programmatic use

```js
import { OpenRouterClient } from 'openagent/src/OpenRouterClient.js';
const client = new OpenRouterClient();
await client.chat('hi', { model: 'ollama/llama3.2' });
client.getProviderForModel('anthropic-direct/claude-sonnet-4-5'); // 'anthropic'
```
