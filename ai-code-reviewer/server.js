// ai-code-reviewer — a GitHub-App-style webhook receiver that reviews pull
// requests with an LLM (or deterministic heuristics) and posts the review as a
// PR comment. Works in DEMO mode with zero credentials; live mode activates
// when GITHUB_WEBHOOK_SECRET / GITHUB_TOKEN are set.
//
// Zero dependencies: node:http + node:crypto (HMAC) + global fetch.

import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3300);
const MAX_BODY = 2 * 1024 * 1024; // GitHub webhook payloads can be large
const LLM_TIMEOUT_MS = 30_000;
const GH_TIMEOUT_MS = 15_000;
const MAX_REVIEWS = 50;
const INDEX_HTML = path.join(__dirname, 'public', 'index.html');

const WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const REVIEW_EVENTS = new Set(['opened', 'synchronize', 'reopened']);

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

const mode = WEBHOOK_SECRET ? 'live' : 'demo';
const reviews = []; // newest first; also the demo inspection surface
let stats = { webhooks: 0, reviews: 0, errors: 0, lastWebhookAt: null };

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
        reject(new Error('body exceeds 2MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function verifySignature(rawBody, header) {
  if (!WEBHOOK_SECRET) return true; // demo mode: accept everything
  if (!header || !header.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(rawBody)
    .digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- mock (heuristic) review ----------

const SECRET_RES = [
  /api[_-]?key\s*[:=]/i,
  /password\s*[:=]/i,
  /secret\s*[:=]/i,
  /token\s*[:=]/i,
  /sk-[a-zA-Z0-9]{16,}/,
  /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
  /AKIA[0-9A-Z]{16}/, // AWS access key id
];
const WARN_RES = [
  [/console\.(log|debug|info)/, 'debug logging left in'],
  [/\bTODO\b|\bFIXME\b|\bHACK\b|\bXXX\b/, 'unresolved TODO/FIXME marker'],
  [/\beval\s*\(/, 'use of eval()'],
  [/dangerouslySetInnerHTML/, 'dangerouslySetInnerHTML usage'],
  [/innerHTML\s*=/, 'innerHTML assignment (XSS risk)'],
  [/process\.env\.[A-Z_]+(?!\s*[?])/ , 'env var accessed without guard'],
];

function scanPatch(filename, patch) {
  const findings = [];
  if (!patch) return findings;
  const added = patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
  for (const line of added) {
    for (const re of SECRET_RES) {
      if (re.test(line)) {
        findings.push({ file: filename, severity: 'high', message: 'possible hardcoded secret detected' });
        break;
      }
    }
    for (const [re, msg] of WARN_RES) {
      if (re.test(line)) {
        findings.push({ file: filename, severity: 'medium', message: msg });
      }
    }
  }
  return findings;
}

function mockReview(pr) {
  const files = pr.files || [];
  const findings = [];
  for (const f of files) findings.push(...scanPatch(f.filename, f.patch));
  const { additions = 0, deletions = 0, changed_files = files.length } = pr;
  const lines = additions + deletions;

  const summary =
    `Reviewed ${changed_files} file${changed_files === 1 ? '' : 's'} ` +
    `(+${additions}/-${deletions}, ~${lines} lines changed) across ` +
    `${files.map((f) => `\`${f.filename}\``).slice(0, 8).join(', ')}` +
    `${files.length > 8 ? ` and ${files.length - 8} more` : ''}.`;

  let verdict;
  const highs = findings.filter((f) => f.severity === 'high').length;
  const mediums = findings.filter((f) => f.severity === 'medium').length;
  if (highs > 0) verdict = '⚠️ **Request changes** — potential secrets in the diff.';
  else if (mediums > 5) verdict = '💬 **Comment** — several hygiene issues worth addressing.';
  else if (mediums > 0) verdict = '👍 **Approve with comments** — minor issues only.';
  else verdict = '👍 **Approve** — no issues found by heuristics.';

  const body = [
    '## 🤖 AI Code Review (heuristic mock)',
    '',
    `**${pr.title}** — #${pr.number}`,
    '',
    summary,
    '',
    verdict,
    '',
    findings.length
      ? '### Findings\n' +
        findings
          .slice(0, 15)
          .map((f) => `- 🔴 **${f.severity}** \`${f.file}\` — ${f.message}`)
          .join('\n') +
        (findings.length > 15 ? `\n- …and ${findings.length - 15} more` : '')
      : '_No findings — diff contains no console.log, TODO, or secret-like patterns in added lines._',
    '',
    '_Generated in demo mode (no LLM key configured). Configure `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY` for a real review._',
  ].join('\n');

  return {
    body,
    findings: findings.map((f) => ({ severity: f.severity, file: f.file, message: f.message })),
    source: 'mock',
  };
}

// ---------- LLM review ----------

function buildPrompt(pr) {
  const files = (pr.files || [])
    .map((f) => `### ${f.filename} (+${f.additions ?? '?'}/-${f.deletions ?? '?'})\n\`\`\`diff\n${(f.patch || '(patch unavailable)').slice(0, 8000)}\n\`\`\``)
    .join('\n\n');
  return [
    'You are a senior code reviewer. Review this pull request and respond with a concise markdown review comment.',
    'Focus on: correctness bugs, security issues (secrets, injection, XSS), error handling, and maintainability.',
    'Start with a one-line verdict (Approve / Comment / Request changes), then a short bulleted findings list with file references.',
    'Keep it under 400 words. Do not repeat the diff back.',
    '',
    `PR title: ${pr.title}`,
    `Repo: ${pr.repoFullName || 'unknown'}`,
    `Changed files: ${pr.changed_files ?? (pr.files || []).length}, +${pr.additions ?? '?'}/-${pr.deletions ?? '?'}`,
    '',
    files || '(no file patches available in payload)',
  ].join('\n');
}

async function chatOnce(provider, prompt) {
  const model = DEFAULT_MODELS[provider];
  if (provider === 'openai') {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEYS.openai}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 1200 }),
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
        'x-api-key': API_KEYS.anthropic,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model, max_tokens: 1200, messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Anthropic ${res.status}: ${data.error?.message || res.statusText}`);
    return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  }
  // gemini
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${API_KEYS.gemini}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${data.error?.message || res.statusText}`);
  return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('\n');
}

async function generateReview(pr) {
  const provider = PROVIDER_ORDER.find((p) => API_KEYS[p]);
  if (!provider) return mockReview(pr);
  try {
    const body = await chatOnce(provider, buildPrompt(pr));
    if (!body.trim()) throw new Error('empty response');
    return { body: body.trim(), findings: [], source: provider };
  } catch {
    const mock = mockReview(pr);
    mock.body = mock.body.replace(
      '_Generated in demo mode (no LLM key configured)._',
      `_LLM call failed; showing heuristic fallback._`,
    );
    return mock;
  }
}

// ---------- posting ----------

async function postToGitHub(repoFullName, prNumber, body) {
  if (!GITHUB_TOKEN || !repoFullName || !prNumber) return { posted: false, reason: 'no token or repo info' };
  const res = await fetch(`https://api.github.com/repos/${repoFullName}/issues/${prNumber}/comments`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${GITHUB_TOKEN}`,
      'user-agent': 'ai-code-reviewer',
      accept: 'application/vnd.github+json',
    },
    body: JSON.stringify({ body }),
    signal: AbortSignal.timeout(GH_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${data.message || res.statusText}`);
  return { posted: true, commentUrl: data.html_url };
}

// ---------- webhook ----------

async function handleWebhook(req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    return json(res, 413, { error: err.message });
  }

  const sig = req.headers['x-hub-signature-256'];
  if (!verifySignature(raw, sig)) {
    stats.errors++;
    return json(res, 401, { error: 'invalid signature' });
  }

  stats.webhooks++;
  stats.lastWebhookAt = new Date().toISOString();
  const event = req.headers['x-github-event'];

  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8') || '{}');
  } catch {
    return json(res, 400, { error: 'invalid JSON payload' });
  }

  const pr = payload.pull_request;
  if (event !== 'pull_request' || !pr || !REVIEW_EVENTS.has(payload.action)) {
    return json(res, 200, { ok: true, skipped: `event=${event} action=${payload.action || '-'}` });
  }

  const repoFullName = payload.repository?.full_name;
  const review = {
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    event: payload.action,
    repo: repoFullName || null,
    pr: {
      number: pr.number,
      title: pr.title,
      url: pr.html_url,
      diffUrl: pr.diff_url,
      additions: pr.additions,
      deletions: pr.deletions,
      changedFiles: pr.changed_files,
      author: pr.user?.login,
    },
  };

  const result = await generateReview({
    title: pr.title,
    number: pr.number,
    files: pr.files || [], // up to 3000 files / patches may be truncated by GitHub
    additions: pr.additions,
    deletions: pr.deletions,
    changed_files: pr.changed_files,
    repoFullName,
  });

  review.source = result.source;
  review.body = result.body;
  review.findings = result.findings || [];
  review.stats = { high: review.findings.filter((f) => f.severity === 'high').length };

  try {
    const post = await postToGitHub(repoFullName, pr.number, result.body);
    review.posted = post.posted;
    review.commentUrl = post.commentUrl || null;
    if (!post.posted) review.postNote = post.reason;
  } catch (err) {
    review.posted = false;
    review.postNote = err.message;
    stats.errors++;
  }

  reviews.unshift(review);
  if (reviews.length > MAX_REVIEWS) reviews.length = MAX_REVIEWS;
  stats.reviews++;

  return json(res, 200, { ok: true, reviewId: review.id, source: review.source, posted: review.posted });
}

// ---------- routes ----------

function handleIndex(req, res) {
  readFile(INDEX_HTML, 'utf8')
    .then((html) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    })
    .catch(() => json(res, 500, { error: 'index.html not found' }));
}

function handleHealth(req, res) {
  const llm = PROVIDER_ORDER.find((p) => API_KEYS[p]) || 'mock';
  json(res, 200, {
    ok: true,
    mode, // 'live' when GITHUB_WEBHOOK_SECRET is set, else 'demo'
    llm,
    githubToken: Boolean(GITHUB_TOKEN),
    stats,
  });
}

function handleReviews(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const limit = Math.min(Number(url.searchParams.get('limit')) || 20, MAX_REVIEWS);
  json(res, 200, { reviews: reviews.slice(0, limit), stats });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    if (req.method === 'GET' && url.pathname === '/') return handleIndex(req, res);
    if (req.method === 'GET' && url.pathname === '/health') return handleHealth(req, res);
    if (req.method === 'GET' && url.pathname === '/reviews') return handleReviews(req, res);
    if (req.method === 'POST' && url.pathname === '/webhook') return await handleWebhook(req, res);
    json(res, 404, { error: 'not found' });
  } catch (err) {
    stats.errors++;
    json(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  const llm = PROVIDER_ORDER.find((p) => API_KEYS[p]);
  console.log(`ai-code-reviewer listening on http://localhost:${PORT}`);
  console.log(`mode: ${mode} | llm: ${llm || 'mock (no API keys configured)'} | github token: ${GITHUB_TOKEN ? 'set' : 'unset'}`);
  console.log(mode === 'demo' ? 'webhook: signature verification OFF (set GITHUB_WEBHOOK_SECRET for live mode)' : 'webhook: HMAC-SHA256 verification ON');
});
