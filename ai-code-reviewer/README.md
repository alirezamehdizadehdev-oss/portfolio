# ai-code-reviewer

A GitHub-App-style bot that receives `pull_request` webhook events, generates a
code review with an LLM (or deterministic heuristics), and posts it as a PR
comment. **Zero npm dependencies** — `node:http` + `node:crypto` (HMAC) +
global `fetch`. Runs fully in **demo mode** with no credentials so it's
demoable offline; live mode activates when env vars are set.

## Quickstart (demo mode)

```bash
npm start                 # or: PORT=3300 node server.js
```

Requires Node >= 18. Open http://localhost:3300 for the dashboard, then fire a
fake webhook:

```bash
curl -s http://localhost:3300/webhook \
  -H 'content-type: application/json' \
  -H 'x-github-event: pull_request' \
  -d '{
    "action": "opened",
    "number": 42,
    "pull_request": {
      "number": 42,
      "title": "Add rate limiter",
      "html_url": "https://github.com/acme/api/pull/42",
      "diff_url": "https://github.com/acme/api/pull/42.diff",
      "additions": 87, "deletions": 12, "changed_files": 3,
      "user": {"login": "dev-user"},
      "files": [
        {"filename": "src/limiter.js", "additions": 60, "deletions": 4,
         "patch": "@@ -1,3 +1,60 @@\n+const api_key = \"sk-abc123def456ghi789\";\n+// TODO: handle burst\n+console.log(\"limiter init\");"}
      ]
    },
    "repository": {"full_name": "acme/api"}
  }'
```

Then inspect the result:

```bash
curl -s http://localhost:3300/reviews        # stored review (demo)
curl -s http://localhost:3300/health         # {ok, mode:'demo', llm:'mock', stats}
```

The dashboard at `/` shows mode, webhook stats, and recent reviews with
severity highlights.

## Live mode

Set env vars to go live — see **[GITHUB_APP_SETUP.md](GITHUB_APP_SETUP.md)**
for the step-by-step GitHub App / webhook guide.

| Variable | Purpose |
|---|---|
| `GITHUB_WEBHOOK_SECRET` | Enables HMAC-SHA256 verification of `X-Hub-Signature-256`. **Set this → mode becomes `live`.** |
| `GITHUB_TOKEN` | PAT or installation token; used to post the review comment via the GitHub API. |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` | First configured key (in that order) generates the review. None → mock heuristics. |
| `PORT` | Default `3300`. |

## API

| Route | Description |
|---|---|
| `GET /` | Dashboard UI (`public/index.html`). |
| `GET /health` | `{ ok, mode: 'live'\|'demo', llm, githubToken, stats }`. |
| `POST /webhook` | GitHub webhook endpoint. Verifies signature when secret is set; on `pull_request` `opened`/`synchronize`/`reopened` generates + posts a review. |
| `GET /reviews?limit=N` | Recent generated reviews (demo inspection; also populated in live mode). |

Webhook responses: `{ ok, reviewId, source, posted }` or `{ ok, skipped }` for
non-PR events. Errors are `{ error }` JSON with 400/401/413/500.

## Architecture

```
GitHub ──pull_request──▶ POST /webhook ──▶ HMAC verify (if secret set)
                              │
                              ▼
                    extract PR title, files[], patches, stats
                              │
              ┌───────────────┴───────────────┐
              ▼ LLM key set                   ▼ no key → mock
        OpenAI/Anthropic/Gemini        heuristic scan of added lines:
        → markdown review               console.log, TODO/FIXME,
                                        secrets (api_key, password,
                                        sk-…, AKIA…, PEM blocks)
              │                               │
              └───────────────┬───────────────┘
                              ▼
        GITHUB_TOKEN + repo info? ──yes──▶ POST /repos/{o}/{r}/issues/{pr}/comments
                              │no
                              ▼
                  store in memory → GET /reviews + dashboard
```

- `server.js` (~400 lines): HTTP server, signature verification, LLM clients,
  mock heuristics, GitHub comment posting, in-memory review store (max 50).
- `public/index.html`: single-page dashboard, polls `/health` + `/reviews`.
- Review severity in mock mode: `high` = secret-like pattern, `medium` =
  hygiene (console.log, TODO, eval, innerHTML…).

## Limitations

- **Diff fetching**: the reviewer uses `pull_request.files[].patch` from the
  webhook payload — GitHub truncates/omits patches for large PRs (>300 files).
  For full diffs you'd need to fetch `pull_request.diff_url` with a token;
  currently only file names/stats are used in that case.
- **Mock heuristics** are regex-based and noisy by design — they flag patterns,
  not intent. Secrets detection is a demo aid, not a scanner.
- **No persistence**: reviews live in memory and reset on restart.
- **Single comment per event**: no threading, no line-level review comments
  (`/pulls/{n}/comments`), and no check-run integration.
- LLM prompt is capped (~8k chars per file patch) to stay within token budgets.
