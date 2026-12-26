# scrape-api

Zero-dependency REST API that scrapes any URL and returns clean `title`, `text`, and `links` as JSON. Built with only Node.js built-ins (`node:http`, `fetch`) — no npm packages to audit or update.

## Why this exists

A minimal, self-hostable alternative to hosted scraping APIs for the common case: "give me the readable content of this page." Useful for feeding pages into LLMs, building search indexes, or monitoring content changes.

## Run

```bash
npm start          # listens on :3000 (override with PORT env)
```

## API

### `POST /scrape`

```bash
curl -X POST http://localhost:3000/scrape \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com", "maxChars": 5000}'
```

Response:

```json
{
	"url": "https://example.com",
	"title": "Example Domain",
	"text": "Example Domain\nThis domain is for use in illustrative examples…",
	"links": [{ "url": "https://www.iana.org/domains/example", "label": "More information…" }]
}
```

### `GET /health`

Liveness check.

## Notes & limits

- HTML only; non-HTML responses return `415`-style `502` errors.
- No JavaScript rendering (no headless browser) — SPAs that require JS won't produce content.
- 15s upstream timeout, 64KB max request body.
- For JS-heavy sites or anti-bot protection, pair with a real browser automation layer.
