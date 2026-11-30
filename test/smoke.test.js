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
      let reply;
      switch (route) {
        case '/auth.info': reply = { data: { user: { name: 'Test' } } }; break;
        case '/collections.list': reply = { data: [{ id: 'col', name: 'Team Handbook' }], policies: [{ id: 'col', abilities: { export: false } }] }; break;
        case '/collections.documents': reply = { data: TREE }; break;
        case '/documents.info': {
          const doc = BY_ID[json.id];
          reply = { data: { title: doc.title, text: `# ${doc.title}\n\n![img](/api/attachments.redirect?id=${IMG})\n` } };
          break;
        }
        default: break;
      }
      res.setHeader('content-type', 'application/json');
      if (!reply) { res.statusCode = 404; return res.end('{}'); }
      res.end(JSON.stringify(reply));
    });
  });
  mockPort = await listen(mock);
  serverPort = await freePort();
  exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outline-exporter-test-'));

  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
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

async function api(pathname, body) {
  const res = await fetch(`http://127.0.0.1:${serverPort}/api${pathname}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body || {}),
  });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

test('paths outside the export folder are refused', async () => {
  const sibling = exportDir + '2';
  for (const outDir of ['..', '../escape', '/etc', sibling, path.join(exportDir, '..', path.basename(exportDir) + '2')]) {
    const r = await api('/fs.test', { outDir });
    assert.equal(r.status, 400, `${outDir}: ${r.text}`);
  }
  assert.ok(!fs.existsSync(sibling), 'nothing may be created next to the export folder');
  for (const p of ['../../etc/passwd', '/etc/passwd', path.join(sibling, 'x.zip')]) {
    const res = await fetch(`http://127.0.0.1:${serverPort}/api/files.serve?p=${encodeURIComponent(p)}`);
    assert.equal(res.status, 400, p);
  }
  const list = await api('/files.list2', { dir: '../' });
  assert.equal(list.status, 400);
  const bad = await api('/export.fallback.save3', { id: 'col', outDir: '../../tmp' });
  assert.equal(bad.status, 400);
});

test('save3 writes <run>/<Collection>/<Collection>.zip once, with nothing left over', async () => {
  const outDir = 'runs';
  const r = await api('/export.fallback.save3', { id: 'col', format: 'html', outDir, timestamped: true, runLabel: '../Weekly' });
  assert.equal(r.status, 200, r.text);
  const j = JSON.parse(r.text);
  const rel = path.relative(exportDir, j.path).split(path.sep);
  assert.equal(rel.length, 4, rel.join('/'));
  assert.equal(rel[0], 'runs');
  // '../Weekly' is cleaned to '_Weekly': no separators or leading dots survive.
  assert.match(rel[1], /^\d{8}-\d{6}__Weekly$/);
  assert.deepEqual(rel.slice(2), ['Team Handbook', 'Team Handbook.zip']);
  const runs = fs.readdirSync(path.join(exportDir, 'runs'));
  assert.equal(runs.length, 1, 'one run folder: ' + runs.join(', '));
  const left = fs.readdirSync(path.join(exportDir, 'runs', rel[1], 'Team Handbook'));
  assert.deepEqual(left, ['Team Handbook.zip']);
  const listed = JSON.parse((await api('/files.list2', {})).text);
  assert.ok(listed.files.some(f => f.path === j.path && f.created > 0));
});

test('errors reach the browser without stack traces', async () => {
  const badJson = await api('/fs.test', '{not json');
  assert.equal(badJson.status, 400);
  assert.doesNotMatch(badJson.text, /\n\s+at /);
  const badId = await api('/export.fallback.save', { id: '../../x' });
  assert.equal(badId.status, 400);
  assert.match(badId.text, /collection id/);
  const proto = await fetch(`http://127.0.0.1:${serverPort}/vendor/__proto__`);
  assert.equal(proto.status, 404);
});

test('API responses carry rate-limit headers', async () => {
  const r = await api('/fs.test', {});
  assert.equal(r.status, 200, r.text);
  assert.ok(r.headers.get('ratelimit') || r.headers.get('ratelimit-policy'), 'RateLimit headers expected');
});

test('README version matches package.json', () => {
  const root = path.join(__dirname, '..');
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const line = readme.match(/^\*\*Version:\*\* (\d+\.\d+\.\d+)/m);
  assert.ok(line, 'README needs a "**Version:** x.y.z" line');
  assert.equal(line[1], version, 'bump the README Version line together with package.json');
  assert.ok(readme.includes(`### ${version}`), `add a "### ${version}" changelog entry to the README`);
  const viewer = fs.readFileSync(path.join(root, 'tools', 'Outline-Backup-Viewer.html'), 'utf8');
  const v = viewer.match(/^const VERSION = '(\d+\.\d+\.\d+)';$/m);
  assert.ok(v, 'the viewer needs its VERSION constant');
  assert.equal(v[1], version, 'run npm run sync-version so the viewer shows the package.json version');
});

test('exporter page shows the package.json version beside its name', async () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const config = await (await fetch(`http://127.0.0.1:${serverPort}/api/config`)).json();
  assert.equal(config.version, version);
  const html = await (await fetch(`http://127.0.0.1:${serverPort}/`)).text();
  assert.match(html, /Outline Export Studio <span[^>]*id="appVersion"/);
});
