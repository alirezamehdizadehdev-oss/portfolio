// smoke-test.mjs — in-process test harness (no sockets needed).
// Stubs http.createServer before importing server.js, then feeds fake
// request/response objects through the real route handler.
// Usage: node smoke-test.mjs

import http from 'node:http';
import { EventEmitter } from 'node:events';

let handler;
const fakeServer = {
  listen(_port, cb) { cb && cb(); },
  on() {},
};
http.createServer = (fn) => { handler = fn; return fakeServer; };

await import('./server.js');

function fakeReq({ method = 'GET', url = '/', headers = {}, body = '' }) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  queueMicrotask(() => {
    if (body) req.emit('data', Buffer.from(body));
    req.emit('end');
  });
  return req;
}

function fakeRes() {
  const res = {
    status: null,
    headers: {},
    body: '',
    writeHead(s, h) { res.status = s; Object.assign(res.headers, h); },
    end(d) { res.body = d || ''; },
  };
  return res;
}

async function call(opts) {
  const res = fakeRes();
  await handler(fakeReq(opts), res);
  return { status: res.status, json: JSON.parse(res.body) };
}

const prPayload = JSON.stringify({
  action: 'opened',
  number: 42,
  pull_request: {
    number: 42,
    title: 'Add rate limiter',
    html_url: 'https://github.com/acme/api/pull/42',
    diff_url: 'https://github.com/acme/api/pull/42.diff',
    additions: 87, deletions: 12, changed_files: 2,
    user: { login: 'dev' },
    files: [
      { filename: 'src/limiter.js', additions: 60, deletions: 4,
        patch: '@@ -1,3 +1,60 @@\n+const api_key = "sk-abc123def456ghi789";\n+// TODO: handle burst\n+console.log("init");' },
      { filename: 'src/index.js', additions: 27, deletions: 8,
        patch: '@@ -1 +1 @@\n-console.log("old");' },
    ],
  },
  repository: { full_name: 'acme/api' },
});

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
};

console.log('health:');
const h = await call({ url: '/health' });
check('status 200', h.status === 200);
check('mode demo', h.json.mode === 'demo');
check('llm mock', h.json.llm === 'mock');

console.log('webhook (demo, no signature):');
const w = await call({
  method: 'POST', url: '/webhook',
  headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request' },
  body: prPayload,
});
check('status 200', w.status === 200, JSON.stringify(w.json));
check('source mock', w.json.source === 'mock');
check('posted false (no token)', w.json.posted === false);

console.log('reviews:');
const r = await call({ url: '/reviews?limit=5' });
check('one review stored', r.json.reviews.length === 1);
const rev = r.json.reviews[0];
check('repo captured', rev.repo === 'acme/api');
check('pr number', rev.pr.number === 42);
check('high finding (sk- secret)', rev.findings.some((f) => f.severity === 'high'));
check('medium finding (console.log/TODO)', rev.findings.some((f) => f.severity === 'medium'));
check('body has verdict', /Approve|Request changes|Comment/.test(rev.body));

console.log('skipped events:');
const skip = await call({
  method: 'POST', url: '/webhook',
  headers: { 'x-github-event': 'push' },
  body: JSON.stringify({ ref: 'refs/heads/main' }),
});
check('push skipped', skip.json.skipped !== undefined);

console.log('bad input:');
const bad = await call({ method: 'POST', url: '/webhook', headers: {}, body: 'not json' });
check('invalid JSON -> 400', bad.status === 400);
const nf = await call({ url: '/nope' });
check('404', nf.status === 404);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
