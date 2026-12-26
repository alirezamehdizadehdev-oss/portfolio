// In-process smoke test: captures the http.createServer handler and drives it
// with fake req/res (loopback TCP is unavailable in this sandbox).
import http from 'node:http';
import { Readable } from 'node:stream';

let handler;
const origCreate = http.createServer;
http.createServer = (fn) => { handler = fn; return origCreate.call(http, fn); };

await import('./server.js');
await new Promise(r => setTimeout(r, 300));

function fakeReq(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  req.method = method;
  req.url = url;
  req.headers = { host: 'localhost:3300' };
  return req;
}

function fakeRes() {
  const res = {
    status: null, headers: {}, body: '',
    writeHead(s, h) { this.status = s; Object.assign(this.headers, h || {}); },
    end(d) { this.body = d || ''; return this; },
  };
  return res;
}

async function call(method, url, body) {
  const req = fakeReq(method, url, body ? JSON.stringify(body) : undefined);
  const res = fakeRes();
  await handler(req, res);
  let parsed; try { parsed = JSON.parse(res.body); } catch { parsed = res.body; }
  return { status: res.status, body: parsed, ctype: res.headers['content-type'] };
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, JSON.stringify(extra)); }
}

// health
let r = await call('GET', '/api/health');
check('health', r.status === 200 && r.body.ok === true && Array.isArray(r.body.llm), r);

// index page
r = await call('GET', '/');
check('GET / serves html', r.status === 200 && String(r.body).includes('prompt-manager'), { s: r.status });

// create prompt
r = await call('POST', '/api/prompts', { name: 'Greeter', template: 'Say hello to {{name}} in {{lang}} style.' });
check('create prompt 201', r.status === 201 && r.body.versions.length === 1, r);
const id = r.body.id, shareId = r.body.shareId;
check('shareId present', typeof shareId === 'string' && shareId.length >= 8, shareId);

// list
r = await call('GET', '/api/prompts');
check('list prompts', r.status === 200 && r.body.prompts.length === 1 && r.body.prompts[0].variables.includes('name'), r.body);

// get full
r = await call('GET', `/api/prompts/${id}`);
check('get full', r.status === 200 && r.body.versions.length === 1 && r.body.shareId === shareId, r.status);

// validation errors
r = await call('POST', '/api/prompts', { name: '' });
check('create validation 400', r.status === 400, r);
r = await call('POST', '/api/prompts/00000000-0000-0000-0000-000000000000/run', { variables: {} });
check('run missing 404', r.status === 404, r);
r = await call('POST', `/api/prompts/${id}/run`, { variables: 'x' });
check('run bad variables 400', r.status === 400, r);

// new version
r = await call('POST', `/api/prompts/${id}/versions`, { template: 'v2: Greet {{name}} warmly.' });
check('new version 201', r.status === 201 && r.body.versions.length === 2 && r.body.versions[1].v === 2, r);

// run (mock — no API keys in env)
r = await call('POST', `/api/prompts/${id}/run`, { variables: { name: 'Ada', lang: 'pirate' } });
check('run mock 200', r.status === 200 && r.body.provider === 'mock' && r.body.version === 2, r);
check('run filled vars', r.body.output && r.body.output.includes('v2: Greet Ada warmly.'), r.body.output);

// run with explicit provider but no key -> mock with note
r = await call('POST', `/api/prompts/${id}/run`, { variables: { name: 'X' }, provider: 'openai' });
check('run explicit-no-key mock', r.status === 200 && r.body.provider === 'mock' && /no openai/.test(r.body.note || ''), r);

// bad provider
r = await call('POST', `/api/prompts/${id}/run`, { variables: {}, provider: 'nope' });
check('run bad provider 400', r.status === 400, r);

// share endpoints
r = await call('GET', `/api/share/${shareId}`);
check('api share json', r.status === 200 && r.body.name === 'Greeter' && r.body.version === 2, r);
r = await call('GET', `/s/${shareId}`);
check('share html page', r.status === 200 && String(r.body).includes('Greeter'), { s: r.status });
r = await call('GET', '/s/deadbeefdeadbeef');
check('share 404', r.status === 404, r);

// unknown route
r = await call('GET', '/nope');
check('404 unknown', r.status === 404, r);

// 64KB body limit
const big = JSON.stringify({ name: 'x'.repeat(70 * 1024), template: 't' });
const req = fakeReq('POST', '/api/prompts', big);
const res = fakeRes();
await handler(req, res);
check('64KB limit 413', res.status === 413, res.status);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
