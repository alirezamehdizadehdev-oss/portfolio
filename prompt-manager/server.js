// prompt-manager — save, version, share, and run prompt templates against
// LLM providers. Zero dependencies: node:http + node:crypto + global fetch.
//
// Data persists to ./.prompt-manager-data.json next to this file.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3300);
const MAX_BODY = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 30_000;
const DATA_FILE = path.join(__dirname, '.prompt-manager-data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const PROVIDERS = ['openai', 'anthropic', 'gemini'];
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

// ---------- storage ----------

let prompts = new Map(); // id -> prompt

function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (Array.isArray(raw.prompts)) {
      for (const p of raw.prompts) if (p && p.id) prompts.set(p.id, p);
    }
  } catch {
    // missing or corrupt file — start empty
  }
}

let saveTimer = null;
function saveData() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ prompts: [...prompts.values()] }, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  }, 200);
}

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

async function readJson(req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    json(res, 413, { error: err.message });
    return null;
  }
  try {
    return JSON.parse(raw || '{}');
  } catch {
    json(res, 400, { error: 'invalid JSON body' });
    return null;
  }
}

const isStr = (v) => typeof v === 'string' && v.trim().length > 0;

function summary(p) {
  return {
    id: p.id,
    name: p.name,
    shareId: p.shareId,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    versionCount: p.versions.length,
    latestVersion: p.versions[p.versions.length - 1]?.v ?? 0,
    variables: extractVars(p.versions[p.versions.length - 1]?.template || ''),
  };
}

function full(p) {
  return { ...summary(p), versions: p.versions.map((v) => ({ v: v.v, template: v.template, createdAt: v.createdAt })) };
}

function findByShareId(shareId) {
  for (const p of prompts.values()) if (p.shareId === shareId) return p;
  return null;
}

function extractVars(template) {
  return [...new Set([...template.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)].map((m) => m[1]))];
}

function fillTemplate(template, variables = {}) {
  // Replace {{var}} placeholders; missing variables render as empty string.
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, name) => {
    const v = variables[name];
    return v === undefined || v === null ? '' : String(v);
  });
}

// ---------- provider adapters (ported from ../ai-proxy) ----------

async function callOpenAI({ prompt, model }, apiKey) {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${data.error?.message || res.statusText}`);
  return { model: data.model || model, content: data.choices?.[0]?.message?.content ?? '' };
}

async function callAnthropic({ prompt, model }, apiKey) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model, max_tokens: 2048, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${data.error?.message || res.statusText}`);
  const content = (data.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  return { model: data.model || model, content };
}

async function callGemini({ prompt, model }, apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] }),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${data.error?.message || res.statusText}`);
  const content = (data.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || '')
    .join('\n');
  return { model: data.modelVersion || model, content };
}

const CALLERS = { openai: callOpenAI, anthropic: callAnthropic, gemini: callGemini };

function mockOutput(prompt) {
  const snippet = prompt.length > 120 ? prompt.slice(0, 117) + '...' : prompt;
  return {
    output: `[mock] No LLM API key configured. Filled prompt was:\n\n${snippet}\n\nSet OPENAI_API_KEY, ANTHROPIC_API_KEY, or GEMINI_API_KEY for a real run.`,
    provider: 'mock',
    model: 'mock-1',
    mock: true,
  };
}

// ---------- route handlers ----------

function handleHealth(req, res) {
  const configured = PROVIDERS.filter((p) => API_KEYS[p]);
  json(res, 200, { ok: true, llm: configured.length ? configured : ['mock'] });
}

async function handleCreatePrompt(req, res) {
  const body = await readJson(req, res);
  if (body === null) return;
  const { name, template } = body;
  if (!isStr(name)) return json(res, 400, { error: 'name is required' });
  if (!isStr(template)) return json(res, 400, { error: 'template is required' });
  const now = new Date().toISOString();
  const p = {
    id: crypto.randomUUID(),
    shareId: crypto.randomBytes(8).toString('hex'),
    name: name.trim(),
    createdAt: now,
    updatedAt: now,
    versions: [{ v: 1, template: template.trim(), createdAt: now }],
  };
  prompts.set(p.id, p);
  saveData();
  json(res, 201, full(p));
}

async function handleNewVersion(req, res, id) {
  const p = prompts.get(id);
  if (!p) return json(res, 404, { error: 'prompt not found' });
  const body = await readJson(req, res);
  if (body === null) return;
  if (!isStr(body.template)) return json(res, 400, { error: 'template is required' });
  const v = p.versions[p.versions.length - 1].v + 1;
  p.versions.push({ v, template: body.template.trim(), createdAt: new Date().toISOString() });
  p.updatedAt = p.versions[p.versions.length - 1].createdAt;
  saveData();
  json(res, 201, full(p));
}

async function handleRun(req, res, id) {
  const p = prompts.get(id);
  if (!p) return json(res, 404, { error: 'prompt not found' });
  const body = await readJson(req, res);
  if (body === null) return;
  const { variables, provider, model } = body;
  if (variables !== undefined && (typeof variables !== 'object' || variables === null || Array.isArray(variables))) {
    return json(res, 400, { error: 'variables must be an object of string values' });
  }
  if (provider !== undefined && !PROVIDERS.includes(provider)) {
    return json(res, 400, { error: `provider must be one of: ${PROVIDERS.join(', ')}` });
  }

  const latest = p.versions[p.versions.length - 1];
  const filled = fillTemplate(latest.template, variables || {});

  let chosen = provider;
  if (!chosen) chosen = PROVIDERS.find((pr) => API_KEYS[pr]);
  if (!chosen) {
    return json(res, 200, { ...mockOutput(filled), version: latest.v });
  }
  if (!API_KEYS[chosen]) {
    return json(res, 200, { ...mockOutput(filled), version: latest.v, note: `no ${chosen} API key configured; returning mock` });
  }
  const usedModel = model || DEFAULT_MODELS[chosen];
  try {
    const r = await CALLERS[chosen]({ prompt: filled, model: usedModel }, API_KEYS[chosen]);
    return json(res, 200, { output: r.content, provider: chosen, model: r.model, version: latest.v });
  } catch (err) {
    return json(res, 502, { error: `upstream ${chosen} call failed: ${err.message}`, provider: chosen, version: latest.v });
  }
}

function shareView(p) {
  const latest = p.versions[p.versions.length - 1];
  return {
    name: p.name,
    shareId: p.shareId,
    version: latest.v,
    versionCount: p.versions.length,
    variables: extractVars(latest.template),
    template: latest.template,
    createdAt: p.createdAt,
  };
}

// ---------- static ----------

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return json(res, 404, { error: 'not found' });
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
}

// ---------- server ----------

loadData();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const { pathname } = url;

    if (req.method === 'GET' && pathname === '/api/health') return handleHealth(req, res);

    if (req.method === 'GET' && pathname === '/api/prompts') {
      return json(res, 200, { prompts: [...prompts.values()].map(summary) });
    }
    if (req.method === 'POST' && pathname === '/api/prompts') return await handleCreatePrompt(req, res);

    const mPrompt = pathname.match(/^\/api\/prompts\/([\w-]+)$/);
    if (mPrompt) {
      const p = prompts.get(mPrompt[1]);
      if (!p) return json(res, 404, { error: 'prompt not found' });
      if (req.method === 'GET') return json(res, 200, full(p));
    }

    const mVersion = pathname.match(/^\/api\/prompts\/([\w-]+)\/versions$/);
    if (req.method === 'POST' && mVersion) return await handleNewVersion(req, res, mVersion[1]);

    const mRun = pathname.match(/^\/api\/prompts\/([\w-]+)\/run$/);
    if (req.method === 'POST' && mRun) return await handleRun(req, res, mRun[1]);

    // Public read-only share view (JSON API + HTML page).
    const mShare = pathname.match(/^\/(?:s|api\/share)\/([\w-]+)$/);
    if (req.method === 'GET' && mShare) {
      const p = findByShareId(mShare[1]);
      if (!p) return json(res, 404, { error: 'shared prompt not found' });
      if (pathname.startsWith('/api/')) return json(res, 200, shareView(p));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(renderSharePage(shareView(p)));
    }

    if (req.method === 'GET') return serveStatic(req, res, pathname);

    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: err.message });
  }
});

function renderSharePage(v) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(v.name)} — prompt-manager</title>
<style>body{font-family:system-ui;background:#0f1117;color:#e6e6e6;max-width:720px;margin:3rem auto;padding:0 1rem}
pre{background:#171a23;padding:1rem;border-radius:8px;white-space:pre-wrap;word-break:break-word}
h1{font-size:1.4rem}.muted{color:#888}</style></head><body>
<h1>${esc(v.name)}</h1>
<p class="muted">Shared prompt &middot; v${v.version} of ${v.versionCount} &middot; variables: ${v.variables.map(esc).join(', ') || 'none'}</p>
<pre>${esc(v.template)}</pre>
<p class="muted">Run it yourself at <a href="/" style="color:#7aa2ff">prompt-manager</a></p></body></html>`;
}

server.listen(PORT, () => {
  const configured = PROVIDERS.filter((p) => API_KEYS[p]);
  console.log(`prompt-manager listening on http://localhost:${PORT}`);
  console.log(`llm providers: ${configured.length ? configured.join(', ') : 'none — mock mode'}`);
});
