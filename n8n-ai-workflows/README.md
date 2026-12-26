# n8n AI Workflow Pack

Five ready-to-import n8n workflow templates combining automation triggers with LLM calls (OpenAI/Anthropic/Gemini).

## Workflows

| File | What it does |
|---|---|
| `01-changelog-monitor-ai-summary` | Daily schedule → fetch changelog → extract new versions → LLM summary → Slack/email notify |
| `02-ai-content-rewriter` | Webhook/form input → LLM rewrite/enhance → response |
| `03-rss-ai-digest` | RSS feed → dedup/filter → LLM digest of top items → email |
| `04-lead-enrichment-ai` | Webhook lead → data enrichment → LLM scoring/qualification → sheet/Slack |
| `05-api-monitor-ai-triage` | Health-check schedule → on error → LLM analysis + fix suggestion → alert |

## Import

n8n → Workflows → Import from File → pick a JSON. Set credentials where nodes reference them (`openAiApi`, `gmailOAuth2`, `slackApi`, etc.).

## Validate

```bash
npm run validate   # checks every workflow JSON structure
```
