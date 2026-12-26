# prompt-manager

A zero-dependency web app for saving, versioning, sharing, and **running** prompt templates against LLM providers (OpenAI, Anthropic, Gemini). Built with `node:http`, `node:crypto`, `node:fs`, and global `fetch` only — no npm dependencies. Requires Node >= 18.

## Features

- **Prompt library** — create prompts with a name and a template containing `{{variable}}` placeholders.
- **Versioning** — every save appends a new version; browse history and view any past version's template.
- **Run against real LLMs** — fills `{{variables}}` into the latest template and calls the configured provider (explicit `provider`/`model` override supported).
- **Mock fallback** — with no API keys configured, runs return a deterministic mock output so the app always works.
- **Sharing** — every prompt gets a public `shareId`; `/s/:shareId` renders a read-only page and `/api/share/:shareId` returns JSON.
- **Dark UI** — single-page vanilla JS frontend, no build step.

## Quick start

```bash
cd prompt-manager
npm start            # or: node server.js
# open http://localhost:3300
```

Environment variables (optional — pick whichever providers you want):

| Variable | Provider | Default model |
|---|---|---|
| `OPENAI_API_KEY` | openai | `gpt-4o-mini` |
| `ANTHROPIC_API_KEY` | anthropic | `claude-3-5-haiku-latest` |
| `GEMINI_API_KEY` | gemini | `gemini-1.5-flash` |

`PORT` overrides the listen port (default `3300`).

## API

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | `{ ok, llm }` — which providers are configured |
| GET | `/api/prompts` | List prompt summaries (id, name, latest version, variables) |
| POST | `/api/prompts` | `{ name, template }` → creates prompt at v1 |
| GET | `/api/prompts/:id` | Full prompt incl. all versions |
| POST | `/api/prompts/:id/versions` | `{ template }` → appends a new version |
| POST | `/api/prompts/:id/run` | `{ variables, provider?, model? }` → `{ output, provider, model, version }` |
| GET | `/api/share/:shareId` | Public read-only JSON view |
| GET | `/s/:shareId` | Public read-only HTML page |
| GET | `/` | Web UI (`public/index.html`) |

Bodies are JSON, limited to 64KB. Errors return `{ error: "..." }` with 4xx/5xx status.

## Architecture

- `server.js` — routing, JSON file storage (debounced atomic write to `.prompt-manager-data.json`), template filling, and provider adapters ported from `../ai-proxy`.
- `public/index.html` — vanilla JS SPA: prompt list, editor with live `{{var}}` detection, version dropdown, run panel, share-link copy.
- No database — prompts live in a single JSON file keyed by UUID, each with an unguessable `shareId`.

## Limitations

- Single-user, no auth — anyone with the URL can view a shared prompt; there is no editing via share links.
- No prompt renaming or deletion endpoints (UI supports create + new versions only).
- File storage is fine for a personal tool; not safe for concurrent multi-process writes.
- Upstream LLM errors surface as `502` with the provider's message.
