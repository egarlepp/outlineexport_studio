// Smoke test: runs the real server against a mock Outline API and checks the zips it builds.
// Catches dependency upgrades that break exporting (e.g. archiver 8 dropping its factory function).
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const JSZip = require('jszip');

const IMG = '11111111-1111-1111-1111-111111111111';
const TREE = [
  { id: 'a', title: 'Getting Started', children: [
    { id: 'a1', title: 'Install', children: [{ id: 'a1x', title: 'Windows Setup', children: [] }] },
  ] },
  { id: 'b', title: 'FAQ', children: [] },
  { id: 'b2', title: 'faq', children: [] },
];
const BY_ID = {};
(function walk(nodes) { for (const n of nodes) { BY_ID[n.id] = n; walk(n.children); } })(TREE);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

let mock, server, mockPort, serverPort, exportDir;

function listen(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
}
async function freePort() {
  const s = http.createServer();
  const port = await listen(s);
  await new Promise(r => s.close(r));
  return port;
}

before(async () => {
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.url.startsWith('/files/')) { res.setHeader('content-type', 'image/png'); return res.end(PNG); }
      const route = req.url.replace(/^\/api/, '');
      const json = body ? JSON.parse(body) : {};
      if (route === '/attachments.redirect') {
        res.statusCode = 302;
        res.setHeader('location', `http://127.0.0.1:${mockPort}/files/${json.id}.png`);
        return res.end();
      }
      const replies = {
        '/auth.info': () => ({ data: { user: { name: 'Test' } } }),
        '/collections.list': () => ({ data: [{ id: 'col', name: 'Team Handbook' }], policies: [{ id: 'col', abilities: { export: false } }] }),
        '/collections.documents': () => ({ data: TREE }),
        '/documents.info': () => ({ data: { title: BY_ID[json.id].title, text: `# ${BY_ID[json.id].title}\n\n![img](/api/attachments.redirect?id=${IMG})\n` } }),
      };
      res.setHeader('content-type', 'application/json');
      if (!replies[route]) { res.statusCode = 404; return res.end('{}'); }
      res.end(JSON.stringify(replies[route]()));
    });
  });
  mockPort = await listen(mock);
  serverPort = await freePort();
  exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outline-exporter-test-'));

  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.v6.1.js')], {
    env: {
      ...process.env,
      OUTLINE_BASE: `http://127.0.0.1:${mockPort}/api`,
      OUTLINE_API_KEY: 'test-key',
      EXPORT_BASE: exportDir,
      PORT: String(serverPort),
      HOST: '127.0.0.1',
      RATE_LIMIT_DELAY_MS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  server.stdout.on('data', d => { output += d; });
  server.stderr.on('data', d => { output += d; });
  const deadline = Date.now() + 10000;
  while (!/listening on/.test(output)) {
    if (server.exitCode !== null) throw new Error('Server exited early:\n' + output);
    if (Date.now() > deadline) throw new Error('Server did not start:\n' + output);
    await new Promise(r => setTimeout(r, 100));
  }
});

after(async () => {
  if (server && server.exitCode === null) server.kill();
  if (mock) await new Promise(r => mock.close(r));
  if (exportDir) fs.rmSync(exportDir, { recursive: true, force: true });
});

async function exportZip(body) {
  const res = await fetch(`http://127.0.0.1:${serverPort}/api/export.fallback.save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'col', ...body }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const result = JSON.parse(text);
  const zip = await JSZip.loadAsync(fs.readFileSync(result.path));
  return { result, zip, names: Object.keys(zip.files).filter(n => !zip.files[n].dir).sort() };
}

test('nested layout mirrors the page tree and shares attachments', async () => {
  const { result, zip, names } = await exportZip({ format: 'html', outDir: path.join(exportDir, 'nested') });
  assert.equal(result.layout, 'nested');
  assert.deepEqual(names, [
    'Team-Handbook/FAQ.html',
    'Team-Handbook/Getting-Started.html',
    'Team-Handbook/Getting-Started/Install.html',
    'Team-Handbook/Getting-Started/Install/Windows-Setup.html',
    `Team-Handbook/_attachments/${IMG}.png`,
    'Team-Handbook/_structure.json',
    'Team-Handbook/faq-2.html',
  ]);
  const deep = await zip.file('Team-Handbook/Getting-Started/Install/Windows-Setup.html').async('string');
  assert.match(deep, new RegExp(`src="\\.\\./\\.\\./_attachments/${IMG}\\.png"`));
  const structure = JSON.parse(await zip.file('Team-Handbook/_structure.json').async('string'));
  assert.equal(structure.layout, 'nested');
  assert.equal(structure.documents.find(d => d.id === 'a1x').parentId, 'a1');
});

test('flat layout keeps one folder per page', async () => {
  const { names } = await exportZip({ format: 'outline-markdown', layout: 'flat', outDir: path.join(exportDir, 'flat') });
  assert.ok(names.includes('Team-Handbook/Windows-Setup/Windows-Setup.md'), names.join('\n'));
  assert.ok(names.includes(`Team-Handbook/Windows-Setup/_attachments/Windows-Setup/${IMG}.png`), names.join('\n'));
});

test('unknown layout is rejected', async () => {
  const res = await fetch(`http://127.0.0.1:${serverPort}/api/export.fallback.save`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'col', layout: 'sideways' }),
  });
  assert.equal(res.status, 400);
});

test('cross-origin and foreign-host requests are refused', async () => {
  const base = `http://127.0.0.1:${serverPort}`;
  const cross = await fetch(base + '/api/config', { headers: { origin: 'https://evil.example' } });
  assert.equal(cross.status, 403);
  const config = await fetch(base + '/api/config');
  assert.equal(config.status, 200);
  const j = await config.json();
  assert.equal(j.hasToken, true);
  assert.ok(!JSON.stringify(j).includes('test-key'), 'config must not expose the API key');
});

test('UI and its vendored libraries are served locally', async () => {
  const base = `http://127.0.0.1:${serverPort}`;
  for (const p of ['/', '/app.js', '/vendor/jszip.min.js', '/vendor/marked.umd.js']) {
    const res = await fetch(base + p);
    assert.equal(res.status, 200, p);
  }
  const csp = (await fetch(base + '/')).headers.get('content-security-policy');
  assert.match(csp, /script-src 'self';/);
});
