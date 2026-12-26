# GitHub App setup — AI Code Reviewer

The app can run in **demo mode** with zero configuration (see README). To receive
real `pull_request` webhooks from GitHub you need a GitHub App (or a repo
webhook) plus an LLM key.

## Option A — GitHub App (recommended)

1. Go to <https://github.com/settings/apps> → **New GitHub App**.
2. **GitHub App name**: `ai-code-reviewer` (must be globally unique).
3. **Homepage URL**: your deployed URL, e.g. `https://your-host/`.
4. **Webhook**:
   - Active: ✅
   - Webhook URL: `https://your-host/webhook`
   - Webhook secret: generate a strong random string — this becomes
     `GITHUB_WEBHOOK_SECRET`.
5. **Permissions** (Repository permissions):
   - **Pull requests**: Read-only (to read PR metadata/diff)
   - **Issues**: Read and write (PR comments are issue comments)
   - **Contents**: Read-only (optional, to fetch full diffs via API)
6. **Subscribe to events**: check **Pull request**.
7. Click **Create GitHub App**.
8. On the app page → **Private keys** → **Generate a private key** (only needed
   if you mint installation tokens; a PAT works too).
9. **Install App** → choose the repos to review.
10. Configure the server env:

    ```bash
    GITHUB_WEBHOOK_SECRET=<the webhook secret from step 4>
    GITHUB_TOKEN=<a PAT with repo scope, or an installation token>
    OPENAI_API_KEY=sk-...        # or ANTHROPIC_API_KEY / GEMINI_API_KEY
    PORT=3300
    ```

## Option B — plain repo webhook (simpler)

1. Repo → **Settings → Webhooks → Add webhook**.
2. Payload URL: `https://your-host/webhook`, Content type: `application/json`,
   Secret: same as `GITHUB_WEBHOOK_SECRET`, Events: **Pull requests**.
3. Use a fine-grained PAT (`GITHUB_TOKEN`) with Issues: write on that repo.

## Local testing with smee.io (no public URL needed)

```bash
npx smee-client --target http://localhost:3300/webhook --url https://smee.io/XXXX
```

Point the GitHub webhook at the smee.io channel URL; smee forwards events to
your local server.

## Payload notes

- `pull_request` events fire on `opened`, `synchronize` (new commits), and
  `reopened` — all trigger a review.
- GitHub includes `pull_request.files[]` with per-file patches for PRs up to
  ~300 files; larger PRs omit patches and the reviewer falls back to file names
  and stats.
- The review is posted via `POST /repos/{owner}/{repo}/issues/{number}/comments`.
