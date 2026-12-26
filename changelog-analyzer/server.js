// changelog-analyzer — paste a changelog URL, get new version entries and an
// AI-generated analysis (breaking changes, features, upgrade advice).
//
// Zero dependencies: node:http + global fetch only. If no LLM API key is
// configured (OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY), falls back
// to a deterministic heuristic "mock" analysis so it always runs offline.

import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3200);
const MAX_BODY = 64 * 1024; // 64KB
const FETCH_TIMEOUT_MS = 15_000;
const LLM_TIMEOUT_MS = 30_000;
const STATE_FILE = path.join(__dirname, '.changelog-analyzer-state.json');
const INDEX_HTML = path.join(__dirname, 'public', 'index.html');

const PROVIDER_ORDER = ['openai', 'anthropic', 'gemini'];
const API_KEYS = {
  openai: process.env.OPENAI_API_KEY,
  anthropic: process.env.ANTHROPIC_API_KEY,
  gemini: process.env.GEMINI_API_KEY,
};
const DEFAULT_MODELS = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
  gemini: 'gemini-1.5-flash',
};

// ---------- helpers ----------

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body exceeds 64KB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function normalizeUrl(raw) {
  const u = new URL(raw);
  u.hash = '';
  u.hostname = u.hostname.toLowerCase();
  if (u.pathname !== '/' && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
  return u.toString();
}

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

// ---------- HTML extraction (ported from ../scrape-api) ----------

function extractHtml(html, baseUrl) {
  const title =
    decodeEntities(
      (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')
        .replace(/<[^>]+>/g, '')
        .trim(),
    ) || null;

  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');

  const text = decodeEntities(
    cleaned
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|section|article|li|h[1-6]|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();

  const links = [];
  const seen = new Set();
  for (const m of cleaned.matchAll(/<a\s[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let href = m[1];
    try {
      href = new URL(href, baseUrl).toString();
    } catch {
      continue;
    }
    if (seen.has(href)) continue;
    seen.add(href);
    const label = decodeEntities(m[2].replace(/<[^>]+>/g, '').trim());
    links.push({ url: href, label: label || href });
    if (links.length >= 100) break;
  }

  return { title, text, links };
}

// ---------- version extraction (ported from ../changelog-watch) ----------

const VERSION_RE = /v?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?/i;
const DATE_RE = /\b(\d{4}-\d{2}-\d{2}|\d{1,2} [A-Z][a-z]+ \d{4}|[A-Z][a-z]+ \d{1,2},? \d{4})\b/;
const LINK_RE = /\[([^\]]*)\]\(([^)]+)\)/;
const ENTITIES = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"',
  '&#39;': "'", '&apos;': "'", '&nbsp;': ' ',
};

// HTML -> line-oriented text, preserving links as [text](href).
function htmlToLines(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(
      /<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi,
      (_, href, inner) => `[${inner.replace(/<[^>]+>/g, '').trim()}](${href})`,
    )
    .replace(/<h[1-6][^>]*>/gi, '\n# ').replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|ul|ol)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (m) => ENTITIES[m])
    .split('\n').map((l) => l.trim()).filter(Boolean);
}

const cleanLine = (s) =>
  s.replace(LINK_RE, '').replace(DATE_RE, '')
    .replace(/^[-*#\s]+/, '').replace(/\s{2,}/g, ' ').trim();

// A "block" starts at a line containing a semver-ish version; following lines
// until the next version become its snippet.
function extractVersions(html, limit) {
  const lines = htmlToLines(html);
  const entries = [];
  let cur = null;
  const flush = () => { if (cur) entries.push(cur); cur = null; };
  for (const line of lines) {
    const m = line.match(VERSION_RE);
    if (m) {
      flush();
      if (entries.length >= limit) break;
      const link = line.match(LINK_RE);
      const date = line.match(DATE_RE);
      cur = {
        version: m[0].replace(/^v/i, ''),
        snippet: '',
        link: link?.[2] || null,
        date: date?.[1] || null,
      };
      const rest = cleanLine(line.slice(line.indexOf(m[0]) + m[0].length));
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
    const piece = cleanLine(line);
    if (piece && cur.snippet.length < 240) {
      cur.snippet = cur.snippet ? `${cur.snippet} ${piece}`.slice(0, 240) : piece.slice(0, 240);
    }
  }
  flush();
  const seen = new Set();
  return entries.filter((e) => {
    const k = e.version.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---------- state diff ----------

async function loadState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

async function saveState(state) {
  try {
    await writeFile(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
  } catch {
    // state is best-effort; don't fail the request
  }
}

// ---------- LLM providers ----------

async function chatOnce(provider, prompt, apiKey) {
  const model = DEFAULT_MODELS[provider];
  if (provider === 'openai') {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 1200,
      }),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${data.error?.message || res.statusText}`);
    return data.choices?.[0]?.message?.content ?? '';
  }
  if (provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1200,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Anthropic ${res.status}: ${data.error?.message || res.statusText}`);
    return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  }
  // gemini
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json' },
    }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${data.error?.message || res.statusText}`);
  return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('\n');
}

function parseAnalysisJson(text) {
  if (!text) return null;
  // Strip code fences, then find the first JSON object.
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(cleaned.slice(start, end + 1));
    return {
      summary: String(obj.summary || ''),
      breaking_changes: Array.isArray(obj.breaking_changes) ? obj.breaking_changes.map(String) : [],
      features: Array.isArray(obj.features) ? obj.features.map(String) : [],
      upgrade_advice: String(obj.upgrade_advice || ''),
    };
  } catch {
    return null;
  }
}

// ---------- deterministic mock analysis ----------

const MOCK_KEYWORDS = {
  breaking: /\b(breaking|breaking change|removed|drop(?:ped|ping)?|no longer|incompatible|migration required)\b/i,
  security: /\b(security|vulnerab\w*|cve-\d+|exploit|xss|csrf|injection)\b/i,
  deprecate: /\b(deprecat\w*|sunset|end[- ]of[- ]life|eol|legacy)\b/i,
  feature: /\b(add(?:ed|s|ing)?|new|introduc\w*|support(?:s|ed|ing)?|implement\w*|feat(?:ure)?)\b/i,
};

function mockAnalysis(versions, title) {
  const breaking = [];
  const features = [];
  const notes = [];
  const combined = versions.map((v) => `${v.version}: ${v.snippet}`).join('\n');
  for (const v of versions) {
    const text = `${v.version} ${v.snippet}`;
    if (MOCK_KEYWORDS.breaking.test(text) || MOCK_KEYWORDS.deprecate.test(text)) {
      breaking.push(`${v.version}: ${v.snippet || 'Potential breaking change flagged by keywords.'}`.slice(0, 200));
    } else if (MOCK_KEYWORDS.feature.test(text)) {
      features.push(`${v.version}: ${v.snippet || 'New functionality detected.'}`.slice(0, 200));
    }
    if (MOCK_KEYWORDS.security.test(text)) {
      notes.push(`${v.version} mentions security-related changes — review before upgrading.`);
    }
  }
  const n = versions.length;
  const summary =
    `${title || 'This changelog'} shows ${n} version entr${n === 1 ? 'y' : 'ies'}. ` +
    (breaking.length
      ? `${breaking.length} entr${breaking.length === 1 ? 'y' : 'ies'} may contain breaking changes.`
      : 'No obvious breaking changes were detected by keyword heuristics.') +
    (features.length ? ` ${features.length} look like feature additions.` : '');
  const upgrade_advice = breaking.length
    ? 'Review the flagged entries carefully, check the migration guide if one exists, and upgrade in a staging environment first.'
    : 'Looks safe to upgrade; still run your test suite and pin versions in production.';
  return {
    summary,
    breaking_changes: breaking.slice(0, 8),
    features: features.slice(0, 8),
    upgrade_advice,
    mock_notes: notes.slice(0, 5),
  };
}

function buildPrompt({ url, title, versions }) {
  const lines = versions
    .map((v) => `- ${v.version}${v.date ? ` (${v.date})` : ''}: ${v.snippet || '(no details)'}${v.link ? ` [${v.link}]` : ''}`)
    .join('\n');
  return [
    'You are a software release analyst. Analyze these changelog entries and respond with ONLY a JSON object (no markdown) with exactly these keys:',
    '{"summary": string, "breaking_changes": string[], "features": string[], "upgrade_advice": string}',
    'Rules: breaking_changes = entries that may break existing usage (API removals, behavior changes, required migrations). features = notable additions/improvements. upgrade_advice = 1-3 sentences on whether/when to upgrade.',
    '',
    `URL: ${url}`,
    `Page title: ${title || 'unknown'}`,
    'New versions since last check:',
    lines || '(none)',
  ].join('\n');
}

async function generateAnalysis({ url, title, versions }) {
  const provider = PROVIDER_ORDER.find((p) => API_KEYS[p]);
  if (!provider) {
    return { analysis: mockAnalysis(versions, title), llm: 'mock' };
  }
  try {
    const raw = await chatOnce(provider, buildPrompt({ url, title, versions }), API_KEYS[provider]);
    const analysis = parseAnalysisJson(raw);
    if (analysis) return { analysis, llm: provider };
    // LLM responded but not valid JSON — fall back to mock rather than fail.
    const mock = mockAnalysis(versions, title);
    mock.llm_warning = `${provider} returned unparseable output; showing heuristic analysis.`;
    return { analysis: mock, llm: 'mock' };
  } catch (err) {
    const mock = mockAnalysis(versions, title);
    mock.llm_warning = `${provider} call failed (${err.message}); showing heuristic analysis.`;
    return { analysis: mock, llm: 'mock' };
  }
}

// ---------- routes ----------

async function handleAnalyze(req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    return json(res, 413, { error: err.message });
  }

  let body;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return json(res, 400, { error: 'invalid JSON body' });
  }

  const { url, maxVersions } = body;
  if (!url || typeof url !== 'string') {
    return json(res, 400, { error: 'missing "url" in body' });
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return json(res, 400, { error: 'invalid URL' });
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    return json(res, 400, { error: 'only http(s) URLs allowed' });
  }

  const limit = Number.isInteger(maxVersions) && maxVersions > 0
    ? Math.min(maxVersions, 200)
    : 50;

  let page;
  try {
    const upstream = await fetch(parsed.toString(), {
      headers: {
        'user-agent': 'changelog-analyzer/1.0 (+https://github.com)',
        accept: 'text/html,application/xhtml+xml,text/markdown,*/*',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!upstream.ok) throw new Error(`upstream returned ${upstream.status}`);
    const ctype = upstream.headers.get('content-type') || '';
    if (!/html|text\/plain|markdown|octet-stream/.test(ctype) && ctype) {
      throw new Error(`unsupported content-type: ${ctype}`);
    }
    const rawText = await upstream.text();
    // For non-HTML bodies (e.g. raw markdown), wrap lines as pseudo-HTML so
    // the version extractor still works.
    const html = /html/i.test(ctype) || /<html[\s>]/i.test(rawText.slice(0, 2000))
      ? rawText
      : rawText.split('\n').map((l) => `<p>${l}</p>`).join('\n');
    page = { html, finalUrl: upstream.url || parsed.toString() };
  } catch (err) {
    return json(res, 502, { error: `fetch failed: ${err.message}` });
  }

  const extracted = extractHtml(page.html, page.finalUrl);
  const allVersions = extractVersions(page.html, limit);

  const key = normalizeUrl(page.finalUrl);
  const state = await loadState();
  const entry = state[key] || { seen: [] };
  const seen = new Set(entry.seen.map((v) => v.toLowerCase()));
  const isFirstRun = seen.size === 0;
  const newVersions = isFirstRun
    ? allVersions
    : allVersions.filter((v) => !seen.has(v.version.toLowerCase()));

  for (const v of allVersions) seen.add(v.version.toLowerCase());
  state[key] = { seen: [...seen].slice(0, 500), updatedAt: new Date().toISOString() };
  await saveState(state);

  const { analysis, llm } = await generateAnalysis({
    url: page.finalUrl,
    title: extracted.title,
    versions: newVersions.length ? newVersions : allVersions.slice(0, 5),
  });

  return json(res, 200, {
    url: page.finalUrl,
    title: extracted.title,
    is_first_run: isFirstRun,
    new_versions: newVersions.map(({ version, date, snippet, link }) => ({
      version, date, snippet, link,
    })),
    analysis,
    llm,
  });
}

function handleHealth(req, res) {
  const llm = PROVIDER_ORDER.find((p) => API_KEYS[p]) || 'mock';
  json(res, 200, { ok: true, llm });
}

async function handleIndex(req, res) {
  try {
    const html = await readFile(INDEX_HTML, 'utf8');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch {
    json(res, 500, { error: 'index.html not found' });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    if (req.method === 'GET' && url.pathname === '/') return await handleIndex(req, res);
    if (req.method === 'GET' && url.pathname === '/api/health') return handleHealth(req, res);
    if (req.method === 'POST' && url.pathname === '/api/analyze') return await handleAnalyze(req, res);
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  const llm = PROVIDER_ORDER.find((p) => API_KEYS[p]);
  console.log(`changelog-analyzer listening on http://localhost:${PORT}`);
  console.log(`llm: ${llm || 'mock (no API keys configured)'}`);
});
