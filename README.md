# Portfolio — Automation & Integration Tools

Small, zero-dependency Node.js tools built for real-world freelance/automation use cases. Every project runs on plain `node` (>=18) with no `npm install` required.

## Projects

| Project | What it does | Stack |
|---|---|---|
| [scrape-api](scrape-api/) | REST API that scrapes any URL → clean `title`/`text`/`links` JSON | Node.js `http` + `fetch` |
| [changelog-watch](changelog-watch/) | CLI that polls a changelog page and reports new versions (stateful diffing) | Node.js CLI |
| [ai-proxy](ai-proxy/) | HTTP proxy routing chat requests to OpenAI / Anthropic / Gemini, with mock fallback | Node.js `http` + `fetch` |
| [changelog-analyzer](changelog-analyzer/) | **Flagship:** AI-powered changelog analyzer — tracks release pages, diffs versions, generates LLM summaries of breaking changes | Node.js full-stack, zero-dep |
| [prompt-manager](prompt-manager/) | Prompt template manager — save/version/share {{var}} prompts + run via LLM providers | Node.js full-stack, zero-dep |
| [ai-code-reviewer](ai-code-reviewer/) | GitHub PR → LLM code review bot (webhook + HMAC, demo mode) | Node.js, GitHub App ready |
| [n8n-ai-workflows](n8n-ai-workflows/) | Pack of 5 importable n8n workflows: automation + LLM calls | n8n templates |

## Quick start

```bash
cd scrape-api && npm start   # POST /scrape {"url": "https://example.com"}
cd changelog-watch && node index.js https://example.com/CHANGELOG.md
cd ai-proxy && npm start     # POST /chat {"messages": [{"role":"user","content":"hi"}]}
```

See each project's README for API details and limitations.
