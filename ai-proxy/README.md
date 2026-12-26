# ai-proxy

A tiny, zero-dependency HTTP proxy that routes chat messages to OpenAI, Anthropic, or Gemini. Runs with **no dependencies** (`node:http` + global `fetch`) and falls back to a deterministic mock when no API key is configured, so it always demos.

## Run

```bash
npm start            # or: PORT=3999 node server.js
```

Requires Node >= 18.

## Env vars

| Variable | Provider | Notes |
|---|---|---|
| `OPENAI_API_KEY` | `openai` | default model `gpt-4o-mini` |
| `ANTHROPIC_API_KEY` | `anthropic` | default model `claude-3-5-haiku-latest` |
| `GEMINI_API_KEY` | `gemini` | default model `gemini-1.5-flash` |
| `PORT` | — | default `3000` |

Default provider = first key found in the order above. No keys → mock mode.

## Endpoints

### `POST /chat`

```bash
curl -s http://localhost:3000/chat \
  -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"Say hi in one word"}]}'
```

With a provider and optional model override:

```bash
curl -s http://localhost:3000/chat \
  -H 'content-type: application/json' \
  -d '{"provider":"anthropic","model":"claude-3-5-sonnet-latest","messages":[{"role":"user","content":"hi"}]}'
```

Response: `{provider, model, content}` — plus `mock: true` in mock mode.

### `GET /health`

```bash
curl -s http://localhost:3000/health
# {"ok":true,"providers":["openai"],"defaults":{...}}
```

`providers` lists only configured keys; empty array = mock mode.

## Provider mapping notes

- **OpenAI**: `messages` passed through as-is; response = `choices[0].message.content`.
- **Anthropic**: `system` role pulled out into the `system` param; remaining messages are merged to enforce strict user/assistant alternation (API requirement). Sends `x-api-key` + `anthropic-version: 2023-06-01`. `max_tokens` fixed at 1024.
- **Gemini**: `system` → `systemInstruction`; `assistant` → `model` role. API key goes in the `?key=` query param.

## Limits / honest caveats

- Mock mode echoes the last user message — deterministic, not intelligent.
- No streaming; responses are buffered.
- No retries, no rate limiting, no auth on the proxy itself — don't expose it.
- Upstream timeout 15s; request body capped at 64KB.
- Anthropic message merging is lossy for complex multi-turn histories.
- Streaming-capable provider responses are normalized to plain text.
