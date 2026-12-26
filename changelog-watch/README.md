# changelog-watch

Zero-dependency CLI that watches a changelog or releases page, extracts version entries, diffs them against a saved state file, and prints what's new. Built with only Node.js built-ins (`fetch`, `node:fs`, `node:path`) — nothing to install, nothing to audit.

## Why this exists

A cron-friendly way to get notified when a project ships a new release: point it at a CHANGELOG.md, GitHub releases page, or vendor changelog, run it on a schedule, and diff the output. The state file makes "what changed since last run" trivial.

## Run

```bash
npm start -- <url>            # or: node index.js <url>
```

Requires Node 18+ (for global `fetch` and `AbortSignal.timeout`). No `npm install` needed.

## Usage

```bash
node index.js https://example.com/CHANGELOG.md
node index.js https://github.com/some/project/releases --json
node index.js <url> --limit 10 --state /tmp/my-state.json
```

First run reports everything found as a **baseline** and saves state to `./.changelog-watch-state.json`. Later runs report only versions not seen before.

### Options

| Flag | Description |
| --- | --- |
| `--state <path>` | State file path (default: `./.changelog-watch-state.json`) |
| `--json` | Print new versions as a JSON array |
| `--limit N` | Max versions to consider from the page (default: 50) |

## Sample output

```
2 new versions at https://example.com/CHANGELOG.md:

  2.4.1  —  2025-01-14  https://github.com/x/y/releases/tag/v2.4.1
      Fix crash on empty input; bump deps.
  2.4.0  —  2025-01-10  https://github.com/x/y/releases/tag/v2.4.0
      Add --watch mode and JSON output.
```

`--json` emits `[{ version, snippet, link, date }]` instead.

## How it works

- Fetches the URL with a polite user-agent and a 15s timeout.
- For HTML pages, strips tags/scripts and converts headings, list items, and `<a>` tags into line-oriented text (links become `[label](href)`); plain-text/markdown changelogs are used as-is.
- Scans lines for semver-ish versions (`v?\d+\.\d+(\.\d+)?(-pre)?`), treating each match as the start of an entry and following lines as its snippet (capped at 240 chars). First link and date-like string in a block are captured.
- State file stores lowercased version strings already seen; comparison dedupes case-insensitively and sorts newest-first when versions parse.

## Notes & limits

- Regex-based extraction — it finds version-looking strings, not semantic "release" structures. Pages with versions in weird formats may produce noise (or nothing).
- No JavaScript rendering — SPAs that build their changelog client-side won't work. Serve-side rendered pages and raw markdown are fine.
- Snippets are truncated at 240 chars; only the first link/date per block is captured.
- State is keyed by version string only — if a project reuses version numbers (rare), old entries won't re-report.
- Not a notification system: pair with cron + whatever alerting you like (`&& curl ...`, email, etc.).
