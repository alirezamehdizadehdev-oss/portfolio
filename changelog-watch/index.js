#!/usr/bin/env node
// changelog-watch: fetch a changelog/releases page, extract version entries,
// diff against a saved state file, and print what's new. Zero dependencies.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const USER_AGENT = 'changelog-watch/1.0 (polite crawler; zero-dep node CLI)';
const FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_STATE = '.changelog-watch-state.json';
const VERSION_RE = /v?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?/i;
const DATE_RE = /\b(\d{4}-\d{2}-\d{2}|\d{1,2} [A-Z][a-z]+ \d{4}|[A-Z][a-z]+ \d{1,2},? \d{4})\b/;
const LINK_RE = /\[([^\]]*)\]\(([^)]+)\)/;
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };

function usage() {
  console.log(`Usage: node index.js <url> [--state <path>] [--json] [--limit N]

Watches a changelog or releases page for new version entries.

Options:
  --state <path>  State file path (default: ${DEFAULT_STATE})
  --json          Print new versions as a JSON array
  --limit N       Max versions to consider from the page (default: 50)
`);
}

function parseArgs(argv) {
  const args = { url: null, state: DEFAULT_STATE, json: false, limit: 50 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--json') { args.json = true; continue; }
    if (a === '--state') {
      args.state = argv[++i];
      if (!args.state) throw new Error('--state requires a path');
      continue;
    }
    if (a === '--limit') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1) throw new Error('--limit requires a positive integer');
      args.limit = n;
      continue;
    }
    if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`);
    if (args.url) throw new Error('Only one URL may be given');
    args.url = a;
  }
  if (!args.url) throw new Error('Missing URL');
  return args;
}

async function fetchPage(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,text/plain,*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const ctype = res.headers.get('content-type') || '';
  return { text: await res.text(), isHtml: /html/i.test(ctype) };
}

// HTML -> line-oriented text, preserving links as [text](href).
function htmlToLines(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi,
      (_, href, inner) => `[${inner.replace(/<[^>]+>/g, '').trim()}](${href})`)
    .replace(/<h[1-6][^>]*>/gi, '\n# ').replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|ul|ol)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, m => ENTITIES[m])
    .split('\n').map(l => l.trim()).filter(Boolean);
}

const clean = s => s.replace(LINK_RE, '').replace(DATE_RE, '').replace(/^[-*#\s]+/, '').replace(/\s{2,}/g, ' ').trim();

// Extract version entries. A "block" starts at a line containing a semver-ish
// version; following lines until the next version become its snippet.
function extractVersions(body, isHtml, limit) {
  const lines = isHtml ? htmlToLines(body) : body.split('\n').map(l => l.trim()).filter(Boolean);
  const entries = [];
  let cur = null;
  const flush = () => { if (cur) entries.push(cur); cur = null; };
  for (const line of lines) {
    const m = line.match(VERSION_RE);
    if (m) {
      flush();
      if (entries.length >= limit) break;
      const link = line.match(LINK_RE), date = line.match(DATE_RE);
      cur = { version: m[0].replace(/^v/i, ''), snippet: '', link: link?.[2] || null, date: date?.[1] || null };
      const rest = clean(line.slice(line.indexOf(m[0]) + m[0].length));
      if (rest) cur.snippet = rest.slice(0, 240);
      continue;
    }
    if (!cur) continue;
    const link = line.match(LINK_RE);
    if (!cur.link && link) cur.link = link[2];
    if (!cur.date) {
      const d = line.match(DATE_RE);
      if (d) cur.date = d[1];
    }
    const piece = clean(line);
    if (piece && cur.snippet.length < 240) {
      cur.snippet = cur.snippet ? `${cur.snippet} ${piece}`.slice(0, 240) : piece.slice(0, 240);
    }
  }
  flush();
  // Dedup by version string, keep first occurrence (top of page = newest).
  const seen = new Set();
  return entries.filter(e => {
    const k = e.version.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function parseVersion(v) {
  const m = String(v).match(/^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([\w.]+))?$/i);
  return m ? { nums: [+m[1], +m[2], +(m[3] || 0)], pre: (m[4] || '').toLowerCase() } : null;
}

// Negative if a < b; 0 when either side isn't parseable (caller keeps page order).
function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    const d = (pa.nums[i] || 0) - (pb.nums[i] || 0);
    if (d) return d;
  }
  return pa.pre === pb.pre ? 0 : pa.pre < pb.pre ? -1 : 1;
}

async function loadState(file) {
  try {
    return new Set(JSON.parse(await readFile(file, 'utf8')).seen || []);
  } catch {
    return new Set();
  }
}

async function saveState(file, url, seen) {
  const state = { url, updatedAt: new Date().toISOString(), seen: [...seen].slice(0, 500) };
  await writeFile(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    usage();
    process.exitCode = 1;
    return;
  }
  if (args.help) return usage();

  let page;
  try {
    page = await fetchPage(args.url);
  } catch (err) {
    console.error(`Error fetching ${args.url}: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const entries = extractVersions(page.text, page.isHtml, args.limit);
  if (entries.length === 0) {
    console.error(`No version entries found at ${args.url}`);
    process.exitCode = 1;
    return;
  }

  const stateFile = path.resolve(args.state);
  const seen = await loadState(stateFile);
  const isFirstRun = seen.size === 0;

  // New = not in state. First run is a baseline: everything counts as new.
  const fresh = isFirstRun ? entries : entries.filter(e => !seen.has(e.version.toLowerCase()));
  if (!isFirstRun && fresh.length > 1 && fresh.every(e => parseVersion(e.version))) {
    fresh.sort((a, b) => compareVersions(b.version, a.version)); // newest first
  }

  for (const e of entries) seen.add(e.version.toLowerCase());
  try {
    await saveState(stateFile, args.url, seen);
  } catch (err) {
    console.error(`Warning: could not write state file ${stateFile}: ${err.message}`);
  }

  if (args.json) {
    console.log(JSON.stringify(fresh.map(({ version, snippet, link, date }) =>
      ({ version, snippet, link, date })), null, 2));
    return;
  }
  if (fresh.length === 0) {
    console.log(`No new versions since last check (${entries.length} known).`);
    return;
  }
  const label = isFirstRun ? 'baseline' : 'new';
  console.log(`${fresh.length} ${label} version${fresh.length === 1 ? '' : 's'} at ${args.url}:\n`);
  for (const e of fresh) {
    const meta = [e.date, e.link].filter(Boolean).join('  ');
    console.log(`  ${e.version}${meta ? `  —  ${meta}` : ''}`);
    if (e.snippet) console.log(`      ${e.snippet}`);
  }
}

main().catch(err => {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
});
