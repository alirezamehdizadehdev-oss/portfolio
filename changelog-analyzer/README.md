# changelog-analyzer

Paste a changelog or releases-page URL → the app fetches it, extracts version
entries, diffs them against the last run, and asks an LLM what's new:
breaking changes, features, and upgrade safety. Runs with **zero npm
dependencies** (`node:http` + global `fetch`) and falls back to a deterministic
heuristic analysis when no API key is configured, so it always demos offline.

## Quickstart

```bash
npm start            # or: PORT=3200 node server.js
```

Requires Node >= 18. Open http://localhost:3200, paste a changelog URL
(e.g. `https://keepachangelog.com/en/1.0.0/` or a GitHub releases page), and hit
**Analyze**.

## Env vars

| Variable | Provider | Notes |
|---|---|---|
| `OPENAI_API_KEY` | `openai` | default model `gpt-4o-mini` |
| `ANTHROPIC_API_KEY` | `anthropic` | default model `claude-3-5-haiku-latest` |
| `GEMINI_API_KEY` | `gemini` | default model `gemini-1.5-flash` |
| `PORT` | — | default `3200` |

The first configured key in that order is used. No keys → **mock mode**
(deterministic keyword heuristics over the extracted text).

## API

### `GET /`

Serves the single-page UI (`public/index.html`).

### `GET /api/health`

```json
{ "ok": true, "llm": "openai" }
```

`llm` is `openai` | `anthropic` | `gemini` | `mock`.

### `POST /api/analyze`

```bash
curl -s http://localhost:3200/api/analyze \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/changelog", "maxVersions": 50}'
```

- `url` (required): http(s) changelog page.
- `maxVersions` (optional): max version entries to consider (default 50, cap 200).

Response:

```json
{
  "url": "https://example.com/changelog",
  "title": "Example Changelog",
  "is_first_run": true,
  "new_versions": [
    { "version": "2.4.1", "date": "2025-01-10", "snippet": "…", "link": "https://…" }
  ],
  "analysis": {
    "summary": "…",
    "breaking_changes": ["…"],
    "features": ["…"],
    "upgrade_advice": "…"
  },
  "llm": "mock"
}
```

Errors are `{ "error": "…" }` with 400/413/502 status codes.

## How it works

1. **Fetch** the URL (15s timeout, HTML/text/markdown content types).
2. **Extract** title, visible text, and links with a script/style-stripping
   HTML-to-text pass (same approach as `../scrape-api`).
3. **Detect versions** with a semver-ish regex; each version line starts a block
   whose following lines become its snippet (same approach as
   `../changelog-watch`). Markdown/plain-text bodies are wrapped as pseudo-HTML.
4. **Diff** against `.changelog-analyzer-state.json`, keyed by normalized URL
   (lowercase host, no hash/trailing slash). First run is a baseline — all
   versions count as "new".
5. **Analyze**: with a configured key, prompts the LLM for a strict JSON object
   `{summary, breaking_changes[], features[], upgrade_advice}`; response text is
   scraped for the first JSON object. On no key or LLM failure, a deterministic
   mock runs keyword heuristics (`breaking`, `security`, `deprecat*`, …) over the
   version snippets.

## Architecture notes

- **Zero dependencies** — `node:http`, `node:fs/promises`, global `fetch` only.
- **Provider fallback** — OpenAI → Anthropic → Gemini picked by env key order;
  each provider's request/response shape is mapped individually. Gemini gets
  `responseMimeType: application/json`; OpenAI gets `response_format: json_object`.
- **Mock mode** — heuristic analysis is deterministic, so the app is fully
  demoable offline and `GET /api/health` honestly reports `llm: "mock"`.
- **State** — single JSON file keyed by normalized URL; version history capped
  at 500 entries per URL. Best-effort writes (never fails a request).

## Limitations

- Version extraction is regex-based — exotic changelog formats may be missed or
  over-split. No JavaScript rendering (SPA-only changelogs won't work).
- Snippets are truncated at 240 chars; only the *new* versions are sent to the
  LLM (falling back to the top 5 known versions when there's no diff).
- The LLM is optional — without a key you get keyword heuristics, not real
  analysis. No streaming, no retries, no auth on the server itself.
- Request body capped at 64KB; upstream fetch timeout 15s; LLM timeout 30s.

## License

MIT
