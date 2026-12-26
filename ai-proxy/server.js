// ai-proxy — a tiny zero-dependency HTTP proxy for chat completions.
//
// Routes POST /chat to OpenAI, Anthropic, or Gemini based on the `provider`
// field (or whichever API key is configured). With no API keys it falls back
// to a deterministic mock so it always runs.
//
// Built on node:http + global fetch only. No dependencies.

import http from 'node:http';

const PORT = Number(process.env.PORT || 3000);
const MAX_BODY = 64 * 1024; // 64KB
const UPSTREAM_TIMEOUT_MS = 15_000;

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

// ---------- provider adapters ----------
// Each returns { model, content }.

async function callOpenAI({ messages, model }, apiKey) {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages }),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${data.error?.message || res.statusText}`);
  return {
    model: data.model || model,
    content: data.choices?.[0]?.message?.content ?? '',
  };
}

async function callAnthropic({ messages, model }, apiKey) {
  // Anthropic requires alternating roles starting with user; we prepend a
  // system-ish user turn if needed and drop any system messages into the
  // `system` param.
  const system = [];
  const converted = [];
  for (const m of messages) {
    if (m.role === 'system') system.push(m.content);
    else if (m.role === 'user' || m.role === 'assistant') converted.push({ role: m.role, content: m.content });
    else converted.push({ role: 'user', content: m.content });
  }
  // Merge consecutive same-role messages isn't required by the API for 2+
  // user turns? Actually it is — enforce alternation.
  const merged = [];
  for (const m of converted) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content += '\n\n' + m.content;
    else merged.push({ ...m });
  }
  if (merged.length && merged[0].role === 'assistant') {
    merged.unshift({ role: 'user', content: 'Hello.' });
  }
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      system: system.join('\n\n') || undefined,
      messages: merged,
    }),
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

async function callGemini({ messages, model }, apiKey) {
  // Gemini: system -> systemInstruction, the rest -> contents with 'model' role.
  const systemParts = [];
  const contents = [];
  for (const m of messages) {
    if (m.role === 'system') systemParts.push({ text: m.content });
    else if (m.role === 'assistant') contents.push({ role: 'model', parts: [{ text: m.content }] });
    else contents.push({ role: 'user', parts: [{ text: m.content }] });
  }
  const body = { contents };
  if (systemParts.length) body.systemInstruction = { parts: systemParts };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error?.message || res.statusText;
    throw new Error(`Gemini ${res.status}: ${msg}`);
  }
  const content = (data.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || '')
    .join('\n');
  return { model: data.modelVersion || model, content };
}

const CALLERS = { openai: callOpenAI, anthropic: callAnthropic, gemini: callGemini };

// ---------- mock fallback ----------

function mockReply(messages) {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const text = lastUser ? lastUser.content : '(no user message)';
  const summary = text.length > 80 ? text.slice(0, 77) + '...' : text;
  return {
    provider: 'mock',
    model: 'mock-1',
    mock: true,
    content: `[mock reply] You said: "${summary}". Configure OPENAI_API_KEY, ANTHROPIC_API_KEY, or GEMINI_API_KEY for a real response.`,
  };
}

// ---------- request handlers ----------

async function handleChat(req, res) {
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

  const { messages, provider, model } = body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return json(res, 400, { error: 'messages must be a non-empty array of {role, content}' });
  }
  for (const m of messages) {
    if (!m || typeof m.role !== 'string' || typeof m.content !== 'string') {
      return json(res, 400, { error: 'each message needs string role and content' });
    }
  }
  if (provider !== undefined && !PROVIDERS.includes(provider)) {
    return json(res, 400, { error: `provider must be one of: ${PROVIDERS.join(', ')}` });
  }

  // Pick provider: explicit choice wins; otherwise first configured key.
  let chosen = provider;
  if (!chosen) {
    chosen = PROVIDERS.find((p) => API_KEYS[p]);
    if (!chosen) return json(res, 200, mockReply(messages));
  }

  const apiKey = API_KEYS[chosen];
  if (!apiKey) {
    // Explicit provider requested but no key for it — fall back to mock.
    const out = mockReply(messages);
    out.mock = true;
    out.note = `no ${chosen} API key configured; returning mock`;
    return json(res, 200, out);
  }

  const usedModel = model || DEFAULT_MODELS[chosen];
  try {
    const result = await CALLERS[chosen]({ messages, model: usedModel }, apiKey);
    return json(res, 200, { provider: chosen, ...result });
  } catch (err) {
    return json(res, 502, { error: `upstream ${chosen} call failed: ${err.message}` });
  }
}

function handleHealth(req, res) {
  json(res, 200, {
    ok: true,
    providers: PROVIDERS.filter((p) => API_KEYS[p]),
    defaults: DEFAULT_MODELS,
  });
}

// ---------- server ----------

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') return handleHealth(req, res);
    if (req.method === 'POST' && req.url === '/chat') return await handleChat(req, res);
    if (req.method === 'GET' && (req.url === '/' || req.url === '/')) {
      return json(res, 200, {
        name: 'ai-proxy',
        endpoints: { 'POST /chat': 'chat completion proxy', 'GET /health': 'status' },
      });
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  const configured = PROVIDERS.filter((p) => API_KEYS[p]);
  console.log(`ai-proxy listening on http://localhost:${PORT}`);
  console.log(`configured providers: ${configured.length ? configured.join(', ') : 'none — mock mode'}`);
});
