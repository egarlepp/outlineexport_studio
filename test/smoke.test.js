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
  { id: 'a', title: 'Getting Started', url: '/doc/getting-started-GetStart01', children: [
    { id: 'a1', title: 'Install', url: '/doc/install-Install001', children: [
      { id: 'a1x', title: 'Windows Setup', url: '/doc/windows-setup-WinSetup01', children: [] },
    ] },
  ] },
  { id: 'b', title: 'FAQ', url: '/doc/faq-FaqPage001', children: [] },
  { id: 'b2', title: 'faq', url: '/doc/faq-FaqPage002', children: [] },
];
const BY_ID = {};
(function walk(nodes) { for (const n of nodes) { BY_ID[n.id] = n; walk(n.children); } })(TREE);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

// What the mock Outline was asked to create, for the restore tests.
const outline = { created: [], imported: [], uploads: [], updates: [], docs: new Map(), seq: 0 };
function resetOutline() { outline.created = []; outline.imported = []; outline.uploads = []; outline.updates = []; outline.docs = new Map(); }
function multipartFields(raw) {
  const fields = {};
  for (const m of raw.matchAll(/name="([^"]+)"(?:; filename="([^"]*)")?\r\n(?:Content-Type: [^\r]*\r\n)?\r\n([\s\S]*?)\r\n--/g)) {
    fields[m[1]] = m[2] !== undefined ? { filename: m[2], content: m[3] } : m[3];
  }
  return fields;
}
function newDoc(fields) {
  outline.seq++;
  const id = `new-${outline.seq}`;
  const doc = { id, url: `/doc/restored-${String(outline.seq).padStart(10, 'R')}`, ...fields };
  outline.docs.set(id, doc);
  return doc;
}
function documentText(id) {
  const doc = BY_ID[id];
  let text = `# ${doc.title}\n\n![img](/api/attachments.redirect?id=${IMG})\n`;
  if (id === 'a1x') text += `\nSee [Getting Started](/doc/getting-started-GetStart01#intro) and [elsewhere](https://other.example/doc/x-GetStart01).\n`;
  return text;
}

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
    const chunks = [];
    req.on('data', c => { chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('latin1');
      if (req.url.startsWith('/files/')) { res.setHeader('content-type', 'image/png'); return res.end(PNG); }
      const route = req.url.replace(/^\/api/, '');
      const isMultipart = /multipart\/form-data/.test(req.headers['content-type'] || '');
      const json = !isMultipart && raw ? JSON.parse(raw) : {};
      const authed = req.headers.authorization === 'Bearer test-key';
      if (route === '/attachments.redirect') {
        res.statusCode = 302;
        res.setHeader('location', `http://127.0.0.1:${mockPort}/files/${json.id}.png`);
        return res.end();
      }
      let reply;
      switch (route) {
        case '/auth.info': reply = { data: { user: { name: 'Test' } } }; break;
        case '/collections.list': reply = { data: [{ id: 'col', name: 'Team Handbook' }], policies: [{ id: 'col', abilities: { export: false, createDocument: true } }] }; break;
        case '/collections.documents': reply = { data: TREE }; break;
        case '/documents.info': {
          if (outline.docs.has(json.id)) { const d = outline.docs.get(json.id); reply = { data: { id: d.id, title: d.title, text: d.text } }; break; }
          const doc = BY_ID[json.id];
          if (doc) reply = { data: { title: doc.title, text: documentText(json.id) } };
          break;
        }
        case '/attachments.create': {
          const n = outline.uploads.length + 1;
          reply = { data: { uploadUrl: '/api/files.create', form: { key: `uploads/${n}/${json.name}` },
            attachment: { id: `att-${n}`, url: `/api/attachments.redirect?id=att-${n}` } } };
          break;
        }
        case '/files.create': {
          if (!authed) { res.statusCode = 401; return res.end('{}'); }
          const f = multipartFields(raw);
          outline.uploads.push({ key: f.key, filename: f.file?.filename, bytes: f.file?.content.length });
          res.statusCode = 200; return res.end('{}');
        }
        case '/documents.create': {
          const doc = newDoc({ title: json.title, text: json.text, collectionId: json.collectionId, parentDocumentId: json.parentDocumentId || null, publish: json.publish });
          outline.created.push(doc);
          reply = { data: { id: doc.id, url: doc.url } };
          break;
        }
        case '/documents.import': {
          if (!authed) { res.statusCode = 401; return res.end('{}'); }
          const f = multipartFields(raw);
          const html = f.file?.content || '';
          const title = (/<title>([^<]*)<\/title>/.exec(html) || [])[1] || f.file?.filename;
          // Roughly what Outline's converter does with links: Markdown links with the same href.
          const text = [...html.matchAll(/<a href="([^"]+)">([^<]*)<\/a>/g)].map(m => `[${m[2]}](${m[1]})`).join('\n');
          const doc = newDoc({ title, text, html, collectionId: f.collectionId, parentDocumentId: f.parentDocumentId || null, publish: f.publish === 'true' });
          outline.imported.push(doc);
          reply = { data: { id: doc.id, url: doc.url } };
          break;
        }
        case '/documents.update': {
          outline.updates.push({ id: json.id, text: json.text });
          const d = outline.docs.get(json.id);
          if (d) d.text = json.text;
          reply = { data: { id: json.id } };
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

// ---------- Outline re-import format ----------
test('Outline re-import zip matches what Outline\'s Markdown importer reads', async () => {
  const r = await api('/export.fallback.save3', { id: 'col', format: 'outline-import', layout: 'flat', outDir: 'reimport' });
  assert.equal(r.status, 200, r.text);
  const j = JSON.parse(r.text);
  assert.equal(j.layout, 'nested', 'the importer needs the nested layout, whatever was asked');
  assert.equal(path.basename(j.path), 'Team Handbook (Outline import).zip');
  const zip = await JSZip.loadAsync(fs.readFileSync(j.path));
  const names = Object.keys(zip.files).filter(n => !zip.files[n].dir);
  assert.deepEqual(names.filter(n => n.endsWith('.md')), [
    'Team Handbook/Getting-Started.md',
    'Team Handbook/Getting-Started/Install.md',
    'Team Handbook/Getting-Started/Install/Windows-Setup.md',
    'Team Handbook/FAQ.md',
    'Team Handbook/faq-2.md',
  ], 'real collection name on top, pages in sidebar order');
  assert.ok(names.includes(`Team Handbook/attachments/${IMG}.png`));
  const deep = await zip.file('Team Handbook/Getting-Started/Install/Windows-Setup.md').async('string');
  assert.match(deep, /^---\ntitle: "Windows Setup"\n---\n\n/);
  assert.doesNotMatch(deep, /^# Windows Setup/m, 'no repeated title heading');
  assert.match(deep, new RegExp(`!\\[img\\]\\(\\.\\./\\.\\./attachments/${IMG}\\.png\\)`));
  assert.match(deep, /\[Getting Started\]\(\.\.\/\.\.\/Getting-Started\.md#intro\)/, 'link to another page becomes a relative .md path');
  assert.match(deep, /\(https:\/\/other\.example\/doc\/x-GetStart01\)/, 'links to other hosts are left alone');
  const structure = JSON.parse(await zip.file('Team Handbook/_structure.json').async('string'));
  assert.equal(structure.format, 'outline-import');
  assert.equal(structure.documents.find(d => d.id === 'a').url, '/doc/getting-started-GetStart01');
});

// ---------- Restore to Outline ----------
async function restoreAndWait(body) {
  const start = await api('/restore.start', body);
  assert.equal(start.status, 200, start.text);
  let job = JSON.parse(start.text).job;
  const deadline = Date.now() + 15000;
  while (job.state === 'running' || job.state === 'queued') {
    assert.ok(Date.now() < deadline, 'restore did not finish');
    await new Promise(r => setTimeout(r, 50));
    job = (await (await fetch(`http://127.0.0.1:${serverPort}/api/restore.status?id=${job.id}`)).json()).job;
  }
  return job;
}
const byTitle = list => Object.fromEntries(list.filter(d => d.title).map(d => [d.title, d]));

test('restore check reads a backup without touching Outline', async () => {
  const exp = JSON.parse((await api('/export.fallback.save3', { id: 'col', format: 'outline-markdown', outDir: 'restore-md' })).text);
  resetOutline();
  const r = await api('/restore.plan', { path: exp.path });
  assert.equal(r.status, 200, r.text);
  const plan = JSON.parse(r.text);
  assert.equal(plan.pageCount, 5);
  assert.equal(plan.attachmentCount, 1, 'the shared image is uploaded once');
  assert.equal(plan.linkCount, 1);
  assert.deepEqual(plan.outline.map(p => `${p.depth}:${p.title}`), ['0:Getting Started', '1:Install', '2:Windows Setup', '0:FAQ', '0:faq']);
  assert.equal(outline.created.length + outline.uploads.length, 0, 'a check sends nothing to Outline');
});

test('restore recreates Markdown pages under a new page, with images and links', async () => {
  const exp = JSON.parse((await api('/export.fallback.save3', { id: 'col', format: 'outline-markdown', outDir: 'restore-md2' })).text);
  resetOutline();
  const job = await restoreAndWait({ path: exp.path, collectionId: 'col', mode: 'page', pageTitle: 'Restored test' });
  assert.equal(job.state, 'finished', JSON.stringify(job.failures));
  assert.equal(job.done, 5);
  const t = byTitle(outline.created);
  assert.equal(outline.created.length, 6, 'holder page + 5 pages');
  const holder = t['Restored test'];
  assert.equal(holder.parentDocumentId, null);
  assert.equal(t['Getting Started'].parentDocumentId, holder.id);
  assert.equal(t['Install'].parentDocumentId, t['Getting Started'].id);
  assert.equal(t['Windows Setup'].parentDocumentId, t['Install'].id);
  assert.equal(t['FAQ'].parentDocumentId, holder.id);
  for (const d of outline.created) { assert.equal(d.collectionId, 'col'); assert.equal(d.publish, true); }
  assert.equal(outline.uploads.length, 1, 'shared image uploaded once');
  assert.match(t['Windows Setup'].text, /!\[img\]\(\/api\/attachments\.redirect\?id=att-1\)/);
  assert.doesNotMatch(t['Windows Setup'].text, /^# Windows Setup/m, 'title is not repeated in the body');
  const upd = outline.updates.find(u => u.id === t['Windows Setup'].id);
  assert.ok(upd, 'links were updated after all pages existed');
  assert.ok(upd.text.includes(`[Getting Started](${t['Getting Started'].url}#intro)`), upd.text);
  assert.match(upd.text, /\[elsewhere\]\(https:\/\/other\.example\/doc\/x-GetStart01\)/, 'external links untouched');
  assert.ok(job.logPath && fs.existsSync(job.logPath), 'a restore log is written next to the zip');
  assert.equal(job.rootUrl, holder.url);
});

test('restore imports HTML backups with documents.import and keeps the tree', async () => {
  const exp = JSON.parse((await api('/export.fallback.save3', { id: 'col', format: 'html', outDir: 'restore-html' })).text);
  resetOutline();
  const job = await restoreAndWait({ path: exp.path, collectionId: 'col', mode: 'root', publish: false });
  assert.equal(job.state, 'finished', JSON.stringify(job.failures));
  assert.equal(outline.created.length, 0, 'no holder page in "top of the collection" mode');
  assert.equal(outline.imported.length, 5);
  const t = byTitle(outline.imported);
  assert.equal(t['Getting Started'].parentDocumentId, null);
  assert.equal(t['Windows Setup'].parentDocumentId, t['Install'].id);
  assert.equal(t['FAQ'].publish, false);
  assert.match(t['Windows Setup'].html, /src="\/api\/attachments\.redirect\?id=att-1"/);
});

test('restore reads Outline re-import zips and relinks their relative .md links', async () => {
  const exp = JSON.parse((await api('/export.fallback.save3', { id: 'col', format: 'outline-import', outDir: 'restore-import' })).text);
  resetOutline();
  const job = await restoreAndWait({ path: exp.path, collectionId: 'col', mode: 'root' });
  assert.equal(job.state, 'finished', JSON.stringify(job.failures));
  const t = byTitle(outline.created);
  assert.equal(t['Windows Setup'].parentDocumentId, t['Install'].id);
  const upd = outline.updates.find(u => u.id === t['Windows Setup'].id);
  assert.ok(upd && upd.text.includes(`(${t['Getting Started'].url}#intro)`), upd && upd.text);
});

test('restore refuses bad input', async () => {
  const exp = JSON.parse((await api('/export.fallback.save3', { id: 'col', outDir: 'restore-bad' })).text);
  assert.equal((await api('/restore.start', { path: exp.path, collectionId: '../x' })).status, 400);
  assert.equal((await api('/restore.plan', { path: '/etc/passwd' })).status, 400);
  assert.equal((await api('/restore.plan', { path: '../outside.zip' })).status, 400);
  fs.writeFileSync(path.join(exportDir, 'not-a-zip.zip'), 'nope');
  const bad = await api('/restore.plan', { path: 'not-a-zip.zip' });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /not a readable zip/);
});
