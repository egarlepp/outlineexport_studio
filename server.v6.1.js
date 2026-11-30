
// server.v6.1.2 (full).js — Patch: Windows-safe path checks + optional EXPORT_STRICT=0 to relax outDir sandbox
// Base: v6.1 (single-process UI+API with Docs/Profile)
// Run: npm install (installs pinned versions from package.json; see README re: archiver ^7.0.1)
const express = require('express');
const archiver = require('archiver');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { marked } = require('marked');

const app = express();
app.disable('x-powered-by');

// ---- Network exposure ----
// The server holds the Outline API key and can write files, so by default it only listens on
// the loopback interface and only answers requests addressed to this machine from its own UI.
// HOST=0.0.0.0 (e.g. inside Docker) widens the listener; ALLOWED_HOSTS adds extra host names
// (comma-separated, without port) that the Host/Origin check accepts.
const HOST = process.env.HOST || '127.0.0.1';
const PORT = parseInt(process.env.PORT || '8787', 10);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error(`Invalid PORT: ${process.env.PORT}`);
}
const ALLOWED_HOSTNAMES = new Set(
  ['localhost', '127.0.0.1', '[::1]', '::1']
    .concat(String(process.env.ALLOWED_HOSTS || '').split(','))
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
);
function hostnameOf(hostHeader){
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) { const end = h.indexOf(']'); return end > 0 ? h.slice(0, end + 1) : h; }
  return h.split(':')[0];
}
function isAllowedHost(hostHeader){ return ALLOWED_HOSTNAMES.has(hostnameOf(hostHeader)); }
// Base URL for the server's calls to its own endpoints. Uses the loopback address directly, since
// "localhost" can resolve to ::1 first and miss a listener bound to 127.0.0.1.
const SELF_HOST = (HOST === '0.0.0.0' || HOST === '::') ? '127.0.0.1' : HOST;
const SELF_BASE = `http://${SELF_HOST.includes(':') ? `[${SELF_HOST}]` : SELF_HOST}:${PORT}`;

// Rejects DNS-rebinding (unexpected Host header) and cross-site requests from other web pages,
// which could otherwise read collections or trigger exports with the server's API key.
app.use((req, res, next) => {
  if (!isAllowedHost(req.headers.host)) {
    return res.status(403).type('text/plain').send('Forbidden: unexpected Host header. Set ALLOWED_HOSTS to allow it.');
  }
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    let originHost = '';
    try { originHost = new URL(origin).host; } catch { originHost = ''; }
    if (!originHost || !isAllowedHost(originHost)) {
      return res.status(403).type('text/plain').send('Forbidden: cross-origin request.');
    }
  } else if (origin === 'null') {
    return res.status(403).type('text/plain').send('Forbidden: cross-origin request.');
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    return res.status(403).type('text/plain').send('Forbidden: cross-site request.');
  }
  next();
});

app.use(express.json({ limit: '4mb' }));

// Security headers
app.use((req,res,next)=>{
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','SAMEORIGIN');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; frame-ancestors 'self'; object-src 'none'");
  next();
});

// ---- Config ----
const BASE  = (process.env.OUTLINE_BASE || 'https://app.getoutline.com/api').replace(/\/$/, '');
const TOKEN = process.env.OUTLINE_API_KEY || '';
const EXPORT_BASE = process.env.EXPORT_BASE || ""; // safety root (recommended)
const EXPORT_STRICT = (process.env.EXPORT_STRICT ?? '1') !== '0'; // set 0 to allow any absolute outDir
const RL_DELAY_MS = parseInt(process.env.RATE_LIMIT_DELAY_MS || "600", 10);
const RL_MAX_RETRIES = parseInt(process.env.RATE_LIMIT_MAX_RETRIES || "6", 10);
const RL_JITTER_MS = parseInt(process.env.RATE_LIMIT_JITTER_MS || "250", 10);
const FALLBACK_SUFFIX = process.env.FALLBACK_SUFFIX ?? "";
const UI_DIR = process.env.UI_DIR || path.join(__dirname, 'public');
const APP_VERSION = (() => { try { return require('./package.json').version || 'dev'; } catch { return 'dev'; } })();
const PROFILE_PATH = process.env.PROFILE_PATH || path.join(process.cwd(), 'profile.json');

if (!TOKEN) console.warn('[WARN] OUTLINE_API_KEY is empty — Outline API calls will fail until it is set in the environment before starting the server.');

// ---- Helpers ----
function h(extra = {}){
  const hdrs = { 'content-type': 'application/json', accept: 'application/json', ...extra };
  if (TOKEN) hdrs['authorization'] = `Bearer ${TOKEN}`;
  return hdrs;
}
function sleep(ms){ return new Promise(r => setTimeout(r, ms)); }
function jitter(ms){ return Math.floor(Math.random() * ms); }
function safe(s){ return (s||'untitled').normalize('NFKD').replace(/[^\w\s.-]/g,'').trim().replace(/\s+/g,'-').slice(0,160); }
function renderHtmlPage(title, bodyHtml){
  const esc = s => String(s).replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(title)}</title>
<style>
  body{font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:840px;margin:40px auto;padding:0 20px;color:#1a1a1a}
  h1,h2,h3{line-height:1.25}
  img{max-width:100%}
  pre{background:#f4f4f5;padding:12px;border-radius:6px;overflow:auto}
  code{background:#f4f4f5;padding:2px 4px;border-radius:4px}
  pre code{background:none;padding:0}
  table{border-collapse:collapse}
  th,td{border:1px solid #ddd;padding:6px 10px}
  blockquote{border-left:4px solid #ddd;margin:0;padding:0 16px;color:#555}
</style>
</head>
<body>
<h1>${esc(title)}</h1>
${bodyHtml}
</body>
</html>
`;
}
function runStamp(){
  const d = new Date();
  const pad = n => String(n).padStart(2,'0');
  return `${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function norm(p){
  // Normalize for reliable string compare; case-insensitive on win32
  let s = path.resolve(p);
  if (process.platform === 'win32') s = s.toLowerCase();
  // Use forward slashes to avoid backslash escaping issues
  s = s.replace(/\\/g, '/');
  return s;
}
function withSep(p){
  return p.endsWith('/') ? p : (p + '/');
}
function isUnder(root, p){
  const path = require("node:path");
  const norm = s => {
    let n = path.resolve(String(s || ""));
    if (process.platform === "win32") n = n.toLowerCase();
    return n;
  };
  const r = norm(root);
  const a = norm(p);

  // Allow equality and subfolders; block parent/absolute escape.
  const rel = path.relative(r, a);
  return !rel || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
async function post(pathname, body, opts={}){
  let attempt = 0;
  let lastErr;
  while (attempt <= RL_MAX_RETRIES) {
    const res = await fetch(`${BASE}${pathname}`, { method: 'POST', headers: h(opts.headers||{}), body: JSON.stringify(body||{}) });
    const txt = await res.text().catch(()=>'');
    if (res.ok) {
      try { return JSON.parse(txt || '{}'); } catch (e) { throw new Error(`${pathname} JSON parse error: ${e.message}\n${txt}`); }
    }
    if (res.status === 429 || res.status === 503) {
      let waitMs = RL_DELAY_MS * Math.pow(2, attempt) + jitter(RL_JITTER_MS);
      const ra = res.headers.get('retry-after');
      if (ra) {
        const asInt = parseInt(ra, 10);
        if (!Number.isNaN(asInt)) waitMs = Math.max(waitMs, asInt * 1000);
      }
      await sleep(waitMs);
      attempt++;
      lastErr = new Error(`${pathname} ${res.status} ${res.statusText}\n${txt}`);
      continue;
    }
    const e = new Error(`${pathname} ${res.status} ${res.statusText}\n${txt}`);
    e.status = res.status;
    throw e;
  }
  lastErr = lastErr || new Error(`${pathname} exceeded retry budget`);
  lastErr.status = 429;
  throw lastErr;
}

async function resolveOutDir(baseDir, { timestamped=false, runLabel="" } = {}){
  let dir = baseDir || EXPORT_BASE || process.cwd();
  let abs = path.resolve(dir);
  if (EXPORT_BASE && EXPORT_STRICT) {
    const root = path.resolve(EXPORT_BASE);
    if (!isUnder(root, abs)) {
      throw new Error(`outDir must be under EXPORT_BASE (${root})`);
    }
  }
  if (timestamped) {
    const leaf = [runStamp(), safe(runLabel||"")].filter(Boolean).join("_");
    abs = path.join(abs, leaf);
  }
  await fsp.mkdir(abs, { recursive: true });
  return abs;
}
function ensureInside(base, p){
  const abs = path.resolve(p);
  const root = path.resolve(base || EXPORT_BASE || process.cwd());
  if (EXPORT_STRICT && !isUnder(root, abs)) throw new Error('Path outside allowed root');
  return abs;
}

// ---- API routers (unchanged vs v6.1) ----
const api = express.Router();
// No CORS: the UI is served from this same origin, and other origins must not call the API.

api.post('/collections.list', async (req, res) => {
  try { res.json(await post('/collections.list', req.body)); }
  catch(e){ replyErr(res, e); }
});
api.post('/collections.export', async (req, res) => {
  try { res.json(await post('/collections.export', req.body)); }
  catch(e){ replyErr(res, e); }
});
api.post('/fileOperations.info', async (req, res) => {
  try { res.json(await post('/fileOperations.info', req.body)); }
  catch(e){ replyErr(res, e); }
});
api.post('/file.redirect', async (req, res) => {
  try {
    const r = await fetch(`${BASE}/fileOperations.redirect`, {
      method: 'POST', headers: h({ accept: 'application/octet-stream' }),
      redirect: 'manual', body: JSON.stringify({ id: req.body.id })
    });
    const url = r.headers.get('location');
    if (!url) return res.status(502).json({ error: 'No redirect from Outline' });
    res.json({ url });
  } catch(e){ replyErr(res, e); }
});
api.get('/health', async (_req, res) => {
  try { const info = await post('/auth.info', {}); res.json({ ok:true, base:BASE, user: info?.data?.user?.name || 'unknown', version: APP_VERSION }); }
  catch(e){ replyErr(res, e); }
});
// Settings the UI shows read-only. Never includes the API key.
api.get('/config', (_req, res) => {
  res.json({ ok:true, version: APP_VERSION, base: BASE, hasToken: Boolean(TOKEN), exportBase: EXPORT_BASE, strict: EXPORT_STRICT, defaultLayout: DEFAULT_LAYOUT, layouts: [...LAYOUTS] });
});

// Run summary
api.post('/run.start', async (req, res) => {
  try {
    const { outDir='', timestamped=true, runLabel='' } = req.body||{};
    const dir = await resolveOutDir(outDir, { timestamped, runLabel });
    const startedAt = new Date().toISOString();
    res.json({ ok:true, dir, startedAt });
  } catch(e){ replyErr(res, e); }
});
api.post('/run.summary', async (req, res) => {
  try {
    const { dir, summary } = req.body||{};
    if (!dir || !summary) return res.status(400).json({ error: 'Missing dir or summary' });
    const absDir = ensureInside(EXPORT_BASE || process.cwd(), dir);
    const stamp = runStamp();
    const fileA = path.join(absDir, `run-summary-${stamp}.json`);
    const fileB = path.join(absDir, `_run-summary.json`);
    await fsp.writeFile(fileA, JSON.stringify(summary, null, 2), 'utf-8');
    await fsp.writeFile(fileB, JSON.stringify(summary, null, 2), 'utf-8');
    res.json({ ok:true, path: fileA, alias: fileB });
  } catch(e){ replyErr(res, e); }
});

// Profile
api.get('/profile', async (_req, res) => {
  try {
    const j = await fsp.readFile(PROFILE_PATH, 'utf-8').catch(()=>null);
    if (!j) return res.json({ ok:true, profile:null });
    res.json({ ok:true, profile: JSON.parse(j) });
  } catch(e){ replyErr(res, e); }
});
api.post('/profile', async (req, res) => {
  try {
    const profile = req.body?.profile;
    if (!profile) return res.status(400).json({ error: 'Missing profile' });
    await fsp.writeFile(PROFILE_PATH, JSON.stringify(profile, null, 2), 'utf-8');
    res.json({ ok:true, path: PROFILE_PATH });
  } catch(e){ replyErr(res, e); }
});

// Fallback export stream
api.post('/export.fallback', async (req, res) => {
  const id = req.body?.id;
  const format = req.body?.format;
  if (!id) return res.status(400).json({ error: 'Missing id' });
  let layout;
  try { layout = resolveLayout(req.body?.layout); } catch(e){ return res.status(400).json({ error: e.message }); }

  let name = `collection-${id}`;
  try {
    const list = await post('/collections.list', { limit: 200 });
    const hit = (list.data||[]).find(c => c.id === id);
    if (hit?.name) name = hit.name;
  } catch {}

  res.status(200);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${safe(name)}${FALLBACK_SUFFIX}.zip"`);

  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.on('warning', (err) => console.warn('archiver warning:', err.message));
  archive.on('error', (err) => { console.error('archiver error:', err); try{res.end();}catch{} });
  res.on('close', () => { try{archive.destroy();}catch{} });
  archive.pipe(res);

  try {
    const nodes = await getCollectionTree(id);
    const rootDir = safe(name);
    const documents = await exportDocsThrottled(nodes, rootDir, archive, format, layout);
    appendStructure(archive, rootDir, { id, name }, documents, layout);
    await archive.finalize();
  } catch(e){
    console.error('fallback export error:', e);
    try{ archive.abort(); }catch{}; try{ res.end(); }catch{};
  }
});

// Save-to-folder (native + fallback)
api.post('/export.native.save', async (req, res) => {
  const { id, format='outline-markdown', outDir='', timestamped=false, runLabel='' } = req.body||{};
  if (!id) return res.status(400).json({ error: 'Missing id' });

  const destDir = await resolveOutDir(outDir, { timestamped, runLabel });

  let name = `collection-${id}`;
  try {
    const list = await post('/collections.list', { limit: 200 });
    const hit = (list.data||[]).find(c => c.id === id);
    if (hit?.name) name = hit.name;
  } catch {}

  const ex = await post('/collections.export', { id, format });
  const opId = ex?.data?.fileOperation?.id;
  if (!opId) return res.status(502).json({ error: 'No fileOperation id from Outline' });

  let state = 'creating';
  const start = Date.now();
  while (!['complete','error','expired'].includes(state)) {
    await sleep(1500);
    const info = await post('/fileOperations.info', { id: opId });
    state = info?.data?.state || 'creating';
    if ((Date.now()-start) > 10*60*1000) throw new Error('Timeout waiting for native export');
  }
  if (state !== 'complete') return res.status(502).json({ error: `Native export ended in state ${state}` });

  const r = await fetch(`${BASE}/fileOperations.redirect`, {
    method: 'POST', headers: h({ accept: 'application/octet-stream' }),
    redirect: 'manual', body: JSON.stringify({ id: opId })
  });
  const url = r.headers.get('location');
  if (!url) return res.status(502).json({ error: 'No redirect from Outline' });

  const filename = `${safe(name)}_${safe(format)}.zip`;
  const filePath = path.join(destDir, filename);
  const tmpPath = filePath + ".part";

  const resp = await fetch(url);
  if (!resp.ok) return res.status(502).json({ error: `download failed ${resp.status} ${resp.statusText}` });

  const ws = fs.createWriteStream(tmpPath);
  const rs = resp.body ? Readable.fromWeb(resp.body) : Readable.from(Buffer.from(await resp.arrayBuffer()));
  await streamToFile(rs, ws);
  await fsp.rename(tmpPath, filePath);

  const stat = await fsp.stat(filePath).catch(()=>({size:0}));
  res.json({ ok:true, path: filePath, fileName: path.basename(filePath), size: stat.size, dir: destDir, method: 'native', collectionId: id, collectionName: name, format });
});

api.post('/export.fallback.save', async (req, res) => {
  const { id, outDir='', timestamped=false, runLabel='', format } = req.body||{};
  if (!id) return res.status(400).json({ error: 'Missing id' });
  let layout;
  try { layout = resolveLayout(req.body?.layout); } catch(e){ return res.status(400).json({ error: e.message }); }

  const destDir = await resolveOutDir(outDir, { timestamped, runLabel });

  let name = `collection-${id}`;
  try {
    const list = await post('/collections.list', { limit: 200 });
    const hit = (list.data||[]).find(c => c.id === id);
    if (hit?.name) name = hit.name;
  } catch {}

  const filename = `${safe(name)}${FALLBACK_SUFFIX}.zip`;
  const filePath = path.join(destDir, filename);
  const tmpPath = filePath + '.part';

  const out = fs.createWriteStream(tmpPath);
  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.on('warning', (err) => console.warn('archiver warning:', err.message));
  archive.on('error', (err) => { console.error('archiver error:', err); try{out.destroy(err);}catch{} });

  archive.pipe(out);

  try {
    const nodes = await getCollectionTree(id);
    const rootDir = safe(name);
    const documents = await exportDocsThrottled(nodes, rootDir, archive, format, layout);
    appendStructure(archive, rootDir, { id, name }, documents, layout);
    await archive.finalize();

    await new Promise((resolve, reject) => {
      out.on('finish', resolve);
      out.on('error', reject);
    });
    await fsp.rename(tmpPath, filePath);
    const stat = await fsp.stat(filePath).catch(()=>({size:0}));
    res.json({ ok:true, path: filePath, fileName: path.basename(filePath), size: stat.size, dir: destDir, method: 'fallback', layout, collectionId: id, collectionName: name });
  } catch(e){
    console.error('fallback.save error:', e);
    try { archive.abort(); } catch {}
    try { out.destroy(); } catch {}
    try { await fsp.unlink(tmpPath); } catch {}
    replyErr(res, e);
  }
});

// Files (list + serve)
api.post('/files.list', async (req, res) => {
  try {
    const root = req.body?.dir || EXPORT_BASE || process.cwd();
    const absRoot = path.resolve(root);
    if (EXPORT_BASE && EXPORT_STRICT) ensureInside(EXPORT_BASE, absRoot);
    const items = await listZipFiles(absRoot);
    res.json({ ok:true, root: absRoot, files: items });
  } catch(e){ replyErr(res, e); }
});
api.get('/files.serve', async (req, res) => {
  try {
    const p = req.query.p;
    if (!p || typeof p !== 'string') return res.status(400).send('Missing p');
    const root = EXPORT_BASE || process.cwd();
    const abs = ensureInside(root, p);
    if (path.extname(abs).toLowerCase() !== '.zip') return res.status(403).send('Only .zip files can be served');
    const stat = await fsp.stat(abs);
    if (!stat.isFile()) return res.status(404).send('Not a file');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', String(stat.size));
    fs.createReadStream(abs).pipe(res);
  } catch(e){ replyErr(res, e); }
});

// FS test
api.post('/fs.test', async (req, res) => {
  try {
    const outDir = req.body?.outDir || '';
    const testDir = await resolveOutDir(outDir, {});
    const testPath = path.join(testDir, `.__outline_test_${Date.now()}.tmp`);
    await fsp.writeFile(testPath, 'ok');
    await fsp.unlink(testPath);
    res.json({ ok:true, outDir: testDir, strict: EXPORT_STRICT, exportBase: EXPORT_BASE });
  } catch(e){ replyErr(res, e); }
});

app.use('/api', api);

// Docs page
app.get('/home', async (req, res) => {
  try {
    const mdPath = path.join(UI_DIR, 'docs', 'README.md');
    let md = null;
    try { md = await fsp.readFile(mdPath, 'utf-8'); } catch {}
    if (!md) {
      md = `# Outline Exporter
- Use **Load collections** → select → **Export** or **Batch export**.
- Turn on **Save to folder** to write ZIPs to the server path.
- The **Downloads** tab lets you preview Markdown inside a ZIP.
- **Profile** tab saves or loads a preset of fields and selected collections.

**Env vars**: \`OUTLINE_BASE\`, \`OUTLINE_API_KEY\`, \`EXPORT_BASE\`, \`PORT\`, \`HOST\` (default 127.0.0.1), \`ALLOWED_HOSTS\`, \`EXPORT_STRICT\` (0 to allow any outDir), \`EXPORT_LAYOUT\` (\`nested\` default, or \`flat\`).
`;
    }
    const html = marked.parse(md);
    res.type('html').send(`<article class="doc">${html}</article>`);
  } catch(e){ res.status(500).type('text/plain').send(String(e)); }
});

// Browser libraries, served from node_modules so the UI works offline and runs no third-party CDN code.
const VENDOR_FILES = {
  'jszip.min.js': path.join(__dirname, 'node_modules', 'jszip', 'dist', 'jszip.min.js'),
  'marked.umd.js': path.join(__dirname, 'node_modules', 'marked', 'lib', 'marked.umd.js'),
};
app.get('/vendor/:file', (req, res) => {
  const file = VENDOR_FILES[req.params.file];
  if (!file) return res.status(404).type('text/plain').send('Not found');
  res.type('application/javascript').sendFile(file, err => {
    if (err && !res.headersSent) res.status(500).type('text/plain').send('Vendor file missing; run npm install');
  });
});

// Static UI
app.use(express.static(UI_DIR, { index: ['index.html'] }));
app.get('/', async (req, res) => {
  const idx = path.join(UI_DIR, 'index.html');
  if (fs.existsSync(idx)) return res.sendFile(idx);
  res.type('html').send(`<!doctype html>
<html><head><meta charset="utf-8"><title>Outline Exporter</title></head>
<body style="font-family:system-ui;padding:24px">
 <h1>Outline Exporter</h1>
 <p>UI file not found in <code>${UI_DIR}</code>. Place <code>index.html</code> there and refresh.</p>
 <p><a href="/api/health" target="_blank">/api/health</a> · <a href="/home" target="_blank">/home</a></p>
</body></html>`);
});

// ---- Export helpers (same as v6.1) ----
async function getCollectionTree(id){
  let nodes = null;
  try {
    const tree = await post('/collections.documents', { id });
    nodes = tree.data || null;
  } catch {}
  if (!nodes) {
    const flat = await listDocsFlat(id);
    nodes = buildTreeFromFlat(flat);
  }
  return nodes;
}
async function listDocsFlat(collectionId) {
  const all = [];
  let offset = 0, limit = 200, more = true;
  while (more) {
    const page = await post('/documents.list', { collectionId, includeArchived: false, limit, offset });
    const chunk = page.data || [];
    all.push(...chunk);
    more = page.pagination?.more;
    offset += limit;
  }
  return all;
}
function buildTreeFromFlat(docs) {
  const byId = new Map(docs.map(d => [d.id, { ...d, children: [] }]));
  const roots = [];
  for (const d of byId.values()) {
    if (d.parentDocumentId && byId.has(d.parentDocumentId)) byId.get(d.parentDocumentId).children.push(d);
    else roots.push(d);
  }
  return roots;
}
// Zip layouts for fallback exports:
//  - 'nested' (default): folders follow Outline's page tree, like Outline's own export.
//      Collection/Page.html, Collection/Page/Sub-page.html, Collection/Page/Sub-page/Deeper.html
//    Attachments are stored once per collection in Collection/_attachments/ and linked relatively.
//  - 'flat': the pre-6.3 layout, every page one folder deep (Collection/Page/Page.html), with the
//    hierarchy recorded only in _structure.json.
const LAYOUTS = new Set(['nested', 'flat']);
const DEFAULT_LAYOUT = LAYOUTS.has(String(process.env.EXPORT_LAYOUT || '').toLowerCase())
  ? String(process.env.EXPORT_LAYOUT).toLowerCase() : 'nested';
function resolveLayout(requested){
  if (requested === undefined || requested === null || requested === '') return DEFAULT_LAYOUT;
  const l = String(requested).toLowerCase();
  if (!LAYOUTS.has(l)) {
    const e = new Error(`Unknown layout "${requested}" (use "nested" or "flat")`);
    e.status = 400;
    throw e;
  }
  return l;
}
// Folder and file names in the nested layout are capped so deep trees stay within Windows' path limit.
const NESTED_NAME_MAX = 80;
function nestedName(title){
  const s = safe(title).slice(0, NESTED_NAME_MAX).replace(/[.\s_-]+$/, '');
  return s || 'untitled';
}
// Windows file names are case-insensitive, so sibling names are compared in lower case.
function uniqueSibling(base, used){
  let candidate = base;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${base}-${n}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

// Plans every page's path from the collection tree before anything is fetched, so names are
// unique among siblings and each page's sub-pages sit in a folder named exactly like the page.
function planDocuments(nodes, rootDir, layout){
  const plan = [];
  const usedByScope = new Map();
  const usedIn = scope => { if (!usedByScope.has(scope)) usedByScope.set(scope, new Set()); return usedByScope.get(scope); };
  const stack = [...nodes].reverse().map(node => ({ node, parentId: null, folder: rootDir, depth: 0 }));
  while (stack.length) {
    const { node, parentId, folder, depth } = stack.pop();
    const title = node.title || node.id;
    let entry;
    if (layout === 'flat') {
      entry = { id: node.id, title, parentId, dir: `${rootDir}/${safe(title)}`, depth: 1, flat: true };
    } else {
      const base = uniqueSibling(nestedName(title), usedIn(folder));
      entry = { id: node.id, title, parentId, dir: folder, base, depth, childFolder: `${folder}/${base}` };
    }
    plan.push(entry);
    const children = node.children || [];
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ node: children[i], parentId: node.id, folder: entry.childFolder, depth: depth + 1 });
    }
  }
  return plan;
}

async function exportDocsThrottled(nodes, baseDir, archive, format, layout = DEFAULT_LAYOUT){
  const plan = planDocuments(nodes, baseDir, layout);
  // Attachments already written in this export (nested layout shares one folder per collection).
  const attachments = new Map();
  const documents = [];
  for (const entry of plan) {
    const written = await exportDoc(entry, archive, format, { rootDir: baseDir, attachments });
    documents.push({ id: entry.id, title: written.title, parentId: entry.parentId, path: written.path });
    await sleep(RL_DELAY_MS);
  }
  return documents;
}
// Records Outline's page hierarchy and order. In the flat layout this is the only place the
// hierarchy survives; in the nested layout it also keeps the exact sidebar order and the ids.
function appendStructure(archive, rootDir, collection, documents, layout = DEFAULT_LAYOUT){
  const structure = { type: 'outline-exporter-structure', version: 1, layout, exportedAt: new Date().toISOString(), collection, documents };
  archive.append(JSON.stringify(structure, null, 2), { name: `${rootDir}/_structure.json` });
}
async function exportDoc(entry, archive, format, { rootDir, attachments }){
  const docId = entry.id;
  const info = await post('/documents.info', { id: docId });
  const title = info?.data?.title || entry.title || docId;
  let text = info?.data?.text || '';

  // Flat: per-page folder next to the page. Nested: one shared folder at the collection root,
  // reached from a page `depth` folders down via the matching number of "../".
  const attachmentsDir = entry.flat ? `${entry.dir}/_attachments/${safe(title)}` : `${rootDir}/_attachments`;
  const linkPrefix = entry.flat ? `./_attachments/${safe(title)}/` : `${'../'.repeat(entry.depth)}_attachments/`;

  const rx = /\/api\/attachments\.redirect\?id=([0-9a-f-]{36})/gi;
  const seen = new Set();
  let match;
  while ((match = rx.exec(text)) !== null) {
    const attId = match[1];
    if (seen.has(attId)) continue;
    seen.add(attId);
    const sharedKey = entry.flat ? null : attId.toLowerCase();
    if (sharedKey && attachments.has(sharedKey)) {
      const fileName = attachments.get(sharedKey);
      if (fileName) text = text.replaceAll(`/api/attachments.redirect?id=${attId}`, `${linkPrefix}${fileName}`);
      continue;
    }
    try {
      const { url, filename } = await resolveAttachment(attId);
      const resp = await fetch(url);
      if (!resp.ok) {
        const stub = Buffer.from(`Attachment ${attId} fetch failed: ${resp.status} ${resp.statusText}\n`);
        archive.append(stub, { name: `${attachmentsDir}/${attId}.txt` });
        if (sharedKey) attachments.set(sharedKey, null);
        continue;
      }
      const stream = resp.body ? Readable.fromWeb(resp.body) : Readable.from(Buffer.from(await resp.arrayBuffer()));
      const ext = guessExt(resp.headers.get('content-type'), filename);
      const fileName = `${attId}${ext}`;
      archive.append(stream, { name: `${attachmentsDir}/${fileName}` });
      if (sharedKey) attachments.set(sharedKey, fileName);
      text = text.replaceAll(`/api/attachments.redirect?id=${attId}`, `${linkPrefix}${fileName}`);
    } catch (err) {
      const stub = Buffer.from(`Attachment ${attId} error: ${err.message}\n`);
      archive.append(stub, { name: `${attachmentsDir}/${attId}.txt` });
      if (sharedKey) attachments.set(sharedKey, null);
    }
  }

  const fileBase = entry.flat ? safe(title) : entry.base;
  if (format === 'html') {
    // Outline documents store the title as the body's own first heading, which
    // would otherwise render as a duplicate of the <h1> renderHtmlPage adds.
    const body = text.replace(/^\s*#[ \t]+.*\r?\n+/, '');
    const page = renderHtmlPage(title, marked.parse(body));
    const path = `${entry.dir}/${fileBase}.html`;
    archive.append(page, { name: path });
    return { title, path };
  }
  const front = `---\ntitle: "${title.replace(/"/g,'\\"')}"\nid: ${docId}\n---\n\n`;
  const path = `${entry.dir}/${fileBase}.md`;
  archive.append(front + text, { name: path });
  return { title, path };
}
async function resolveAttachment(id){
  const r = await fetch(`${BASE}/attachments.redirect`, {
    method: 'POST', headers: h({ accept: 'application/octet-stream' }),
    body: JSON.stringify({ id }), redirect: 'manual'
  });
  const loc = r.headers.get('location');
  if (loc) return { url: loc, filename: fileNameFromDisposition(r.headers.get('content-disposition')) };
  const txt = await r.text().catch(()=>'');
  try {
    const j = JSON.parse(txt);
    const u = j.url || j.redirect || j.data?.url || j.data?.redirect;
    if (u) return { url: u };
  } catch {}
  return { url: `${BASE}/attachments.redirect?id=${id}` };
}
function guessExt(ct, filename){
  if (filename && /\.[a-z0-9]{1,6}$/i.test(filename)) return filename.match(/\.[a-z0-9]{1,6}$/i)[0];
  if (!ct) return '.bin';
  const m = ct.toLowerCase();
  if (m.includes('png')) return '.png';
  if (m.includes('jpeg')) return '.jpg';
  if (m.includes('gif')) return '.gif';
  if (m.includes('pdf')) return '.pdf';
  if (m.includes('markdown') || m.includes('md')) return '.md';
  if (m.includes('html')) return '.html';
  return '.bin';
}
function fileNameFromDisposition(h){
  if (!h) return null;
  const m = /filename\*?=(?:UTF-8''|\"?)([^\";]+)/i.exec(h);
  if (m) return decodeURIComponent(m[1].replace(/\"/g,''));
  return null;
}
async function listZipFiles(root){
  const results = [];
  async function walk(dir){
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.zip')) {
        const st = await fsp.stat(p);
        results.push({ path: p, fileName: e.name, size: st.size, mtime: st.mtimeMs });
      }
    }
  }
  await walk(root);
  results.sort((a,b)=> b.mtime - a.mtime);
  return results;
}
// The stack goes to the server log only; the browser gets the message.
function replyErr(res, e){
  const code = (e && Number.isInteger(e.status) && e.status >= 400 && e.status < 600) ? e.status : 500;
  console.error(e && e.stack || e);
  return res.status(code).type('text/plain').send((e && e.message) || String(e));
}
function streamToFile(rs, ws){
  return new Promise((resolve, reject) => {
    rs.on('error', reject);
    ws.on('error', reject);
    ws.on('finish', resolve);
    rs.pipe(ws);
  });
}

const server = app.listen(PORT, HOST, () => console.log(`server.v6.1.2 listening on http://${HOST.includes(':') ? `[${HOST}]` : HOST}:${PORT} (UI dir ${UI_DIR}, strict=${EXPORT_STRICT}, base=${EXPORT_BASE||'(none)'})`));
server.on('error', (e) => { console.error(`Failed to listen on ${HOST}:${PORT}: ${e.message}`); process.exit(1); });

// === BEGIN NAME-BASED SAVE EXTENSIONS (v6.2.5) ===
try {
  const fs = require('node:fs');
  const path = require('node:path');

  function safeName(name){
    const raw = String(name || "").trim();
    const replaced = raw.replace(/[\\\/:*?"<>|]/g, "_");
    const cleaned = replaced.replace(/\s+/g, " ").replace(/\.+$/,"").slice(0,140);
    return cleaned || "Collection";
  }

  function computeOutPaths(outDir, timestamped, runLabel, collectionName){
    const outRoot = resolveOutDir ? resolveOutDir(outDir) : (outDir || process.env.EXPORT_BASE);
    const stamp = new Date().toISOString().replace(/[-:T]/g,'').slice(0,13) + '00';
    const runBase = timestamped ? (stamp + (runLabel ? '_' + safeName(runLabel) : '')) : null;
    const col = safeName(collectionName || 'Collection');
    const targetDir = runBase ? path.join(outRoot, runBase, col) : path.join(outRoot, col);
    const fileName = col + '.zip';
    const outPath = path.join(targetDir, fileName);
    return { targetDir, outPath, fileName };
  }

  async function moveFile(src, dstDir, dstPath){
    await fs.promises.mkdir(dstDir, { recursive: true });
    try { await fs.promises.rename(src, dstPath); }
    catch (e) {
      // cross-device or locking: copy+unlink
      await fs.promises.copyFile(src, dstPath);
      await fs.promises.unlink(src);
    }
    const st = await fs.promises.stat(dstPath);
    return { size: st.size };
  }

  app.post('/export.native.save2', async (req, res) => {
    try {
      const { id, format, outDir, timestamped, runLabel, collectionName } = req.body || {};
      const { targetDir, outPath, fileName } = computeOutPaths(outDir, timestamped, runLabel, collectionName);

      // call original endpoint
      const r = await fetch(`${SELF_BASE}/api/export.native.save`, {
        method: 'POST',
        headers: { 'content-type':'application/json', 'accept':'application/json' },
        body: JSON.stringify({ id, format, outDir, timestamped, runLabel })
      });
      const txt = await r.text();
      if (!r.ok) return res.status(500).send(txt);
      const j = JSON.parse(txt);
      if (!j || !j.path) return res.status(500).send('native.save returned no path');

      const src = j.path;
      const { size } = await moveFile(src, targetDir, outPath);
      return res.json({ ok:true, path: outPath, fileName, size });
    } catch (e) {
      console.error(e && e.stack || e); return res.status(500).type('text/plain').send(String(e && e.message || e));
    }
  });

  app.post('/export.fallback.save2', async (req, res) => {
    try {
      const { id, outDir, timestamped, runLabel, collectionName } = req.body || {};
      const { targetDir, outPath, fileName } = computeOutPaths(outDir, timestamped, runLabel, collectionName);

      // call original endpoint
      const r = await fetch(`${SELF_BASE}/api/export.fallback.save`, {
        method: 'POST',
        headers: { 'content-type':'application/json', 'accept':'application/json' },
        body: JSON.stringify({ id, outDir, timestamped, runLabel })
      });
      const txt = await r.text();
      if (!r.ok) return res.status(500).send(txt);
      const j = JSON.parse(txt);
      if (!j || !j.path) return res.status(500).send('fallback.save returned no path');

      const src = j.path;
      const { size } = await moveFile(src, targetDir, outPath);
      return res.json({ ok:true, path: outPath, fileName, size });
    } catch (e) {
      console.error(e && e.stack || e); return res.status(500).type('text/plain').send(String(e && e.message || e));
    }
  });

  console.log('[names2] name-based endpoints enabled: /export.native.save2, /export.fallback.save2');
} catch (e) {
  console.warn('[names2] failed to install name-based endpoints', e && e.stack || e);
}
// === END NAME-BASED SAVE EXTENSIONS ===
// === BEGIN NAME-BASED SAVE EXTENSIONS (v6.2.6 / names2.1) ===
try {
  const fs = require('node:fs');
  const path = require('node:path');
  const _fetch = (typeof fetch === 'function') ? fetch : (...args)=> import('node-fetch').then(m=>m.default(...args));

  function safeName(name){
    const raw = String(name || "").trim();
    const replaced = raw.replace(/[\\\/:*?"<>|]/g, "_");
    const cleaned = replaced.replace(/\s+/g, " ").replace(/\.+$/,"").slice(0,140);
    return cleaned || "Collection";
  }

  function computeOutPaths(outDir, timestamped, runLabel, collectionName){
    const outRoot = (typeof resolveOutDir === 'function') ? resolveOutDir(outDir) : (outDir || process.env.EXPORT_BASE);
    const stamp = new Date().toISOString().replace(/[-:T]/g,'').slice(0,13) + '00';
    const runBase = timestamped ? (stamp + (runLabel ? '_' + safeName(runLabel) : '')) : null;
    const col = safeName(collectionName || 'Collection');
    const targetDir = runBase ? path.join(outRoot, runBase, col) : path.join(outRoot, col);
    const fileName = col + '.zip';
    const outPath = path.join(targetDir, fileName);
    return { targetDir, outPath, fileName };
  }

  async function moveFile(src, dstDir, dstPath){
    await fs.promises.mkdir(dstDir, { recursive: true });
    try { await fs.promises.rename(src, dstPath); }
    catch (e) { await fs.promises.copyFile(src, dstPath); await fs.promises.unlink(src); }
    const st = await fs.promises.stat(dstPath);
    return { size: st.size };
  }

  function registerBoth(route, handler){
    try { app.post('/api' + route, handler); } catch(e){}
    try { app.post(route, handler); } catch(e){}
  }

  // Health probe
  registerBoth('/ping.names2', (req,res)=> res.json({ok:true, v:'names2.1'}));

  // Native save (name-based)
  registerBoth('/export.native.save2', async (req, res) => {
    try {
      const { id, format, outDir, timestamped, runLabel, collectionName } = req.body || {};
      const { targetDir, outPath, fileName } = computeOutPaths(outDir, timestamped, runLabel, collectionName);

      const r = await _fetch(`${SELF_BASE}/api/export.native.save`, {
        method: 'POST',
        headers: { 'content-type':'application/json', 'accept':'application/json' },
        body: JSON.stringify({ id, format, outDir, timestamped, runLabel })
      });
      const txt = await r.text(); if (!r.ok) return res.status(500).send(txt);
      const j = JSON.parse(txt); if (!j || !j.path) return res.status(500).send('native.save returned no path');

      const src = j.path;
      const { size } = await moveFile(src, targetDir, outPath);
      return res.json({ ok:true, path: outPath, fileName, size });
    } catch (e) { console.error(e && e.stack || e); return res.status(500).type('text/plain').send(String(e && e.message || e)); }
  });

  // Fallback save (name-based)
  registerBoth('/export.fallback.save2', async (req, res) => {
    try {
      const { id, outDir, timestamped, runLabel, collectionName } = req.body || {};
      const { targetDir, outPath, fileName } = computeOutPaths(outDir, timestamped, runLabel, collectionName);

      const r = await _fetch(`${SELF_BASE}/api/export.fallback.save`, {
        method: 'POST',
        headers: { 'content-type':'application/json', 'accept':'application/json' },
        body: JSON.stringify({ id, outDir, timestamped, runLabel })
      });
      const txt = await r.text(); if (!r.ok) return res.status(500).send(txt);
      const j = JSON.parse(txt); if (!j || !j.path) return res.status(500).send('fallback.save returned no path');

      const src = j.path;
      const { size } = await moveFile(src, targetDir, outPath);
      return res.json({ ok:true, path: outPath, fileName, size });
    } catch (e) { console.error(e && e.stack || e); return res.status(500).type('text/plain').send(String(e && e.message || e)); }
  });

  console.log('[names2.1] endpoints ready: /api/export.*.save2 and /export.*.save2');
} catch (e) {
  console.warn('[names2.1] failed to install endpoints', e && e.stack || e);
}
// === END NAME-BASED SAVE EXTENSIONS ===
// === BEGIN NAME-BASED SAVE EXTENSIONS (v6.2.6 / names2.1) ===
try {
  const fs = require('node:fs');
  const path = require('node:path');
  const _fetch = (typeof fetch === 'function') ? fetch : (...args)=> import('node-fetch').then(m=>m.default(...args));

  function safeName(name){
    const raw = String(name || "").trim();
    const replaced = raw.replace(/[\\\/:*?"<>|]/g, "_");
    const cleaned = replaced.replace(/\s+/g, " ").replace(/\.+$/,"").slice(0,140);
    return cleaned || "Collection";
  }

  function computeOutPaths(outDir, timestamped, runLabel, collectionName){
    const outRoot = (typeof resolveOutDir === 'function') ? resolveOutDir(outDir) : (outDir || process.env.EXPORT_BASE);
    const stamp = new Date().toISOString().replace(/[-:T]/g,'').slice(0,13) + '00';
    const runBase = timestamped ? (stamp + (runLabel ? '_' + safeName(runLabel) : '')) : null;
    const col = safeName(collectionName || 'Collection');
    const targetDir = runBase ? path.join(outRoot, runBase, col) : path.join(outRoot, col);
    const fileName = col + '.zip';
    const outPath = path.join(targetDir, fileName);
    return { targetDir, outPath, fileName };
  }

  async function moveFile(src, dstDir, dstPath){
    await fs.promises.mkdir(dstDir, { recursive: true });
    try { await fs.promises.rename(src, dstPath); }
    catch (e) { await fs.promises.copyFile(src, dstPath); await fs.promises.unlink(src); }
    const st = await fs.promises.stat(dstPath);
    return { size: st.size };
  }

  function registerBoth(route, handler){
    try { app.post('/api' + route, handler); } catch(e){}
    try { app.post(route, handler); } catch(e){}
  }

  // Health probe
  registerBoth('/ping.names2', (req,res)=> res.json({ok:true, v:'names2.1'}));

  // Native save (name-based)
  registerBoth('/export.native.save2', async (req, res) => {
    try {
      const { id, format, outDir, timestamped, runLabel, collectionName } = req.body || {};
      const { targetDir, outPath, fileName } = computeOutPaths(outDir, timestamped, runLabel, collectionName);

      const r = await _fetch(`${SELF_BASE}/api/export.native.save`, {
        method: 'POST',
        headers: { 'content-type':'application/json', 'accept':'application/json' },
        body: JSON.stringify({ id, format, outDir, timestamped, runLabel })
      });
      const txt = await r.text(); if (!r.ok) return res.status(500).send(txt);
      const j = JSON.parse(txt); if (!j || !j.path) return res.status(500).send('native.save returned no path');

      const src = j.path;
      const { size } = await moveFile(src, targetDir, outPath);
      return res.json({ ok:true, path: outPath, fileName, size });
    } catch (e) { console.error(e && e.stack || e); return res.status(500).type('text/plain').send(String(e && e.message || e)); }
  });

  // Fallback save (name-based)
  registerBoth('/export.fallback.save2', async (req, res) => {
    try {
      const { id, outDir, timestamped, runLabel, collectionName } = req.body || {};
      const { targetDir, outPath, fileName } = computeOutPaths(outDir, timestamped, runLabel, collectionName);

      const r = await _fetch(`${SELF_BASE}/api/export.fallback.save`, {
        method: 'POST',
        headers: { 'content-type':'application/json', 'accept':'application/json' },
        body: JSON.stringify({ id, outDir, timestamped, runLabel })
      });
      const txt = await r.text(); if (!r.ok) return res.status(500).send(txt);
      const j = JSON.parse(txt); if (!j || !j.path) return res.status(500).send('fallback.save returned no path');

      const src = j.path;
      const { size } = await moveFile(src, targetDir, outPath);
      return res.json({ ok:true, path: outPath, fileName, size });
    } catch (e) { console.error(e && e.stack || e); return res.status(500).type('text/plain').send(String(e && e.message || e)); }
  });

  console.log('[names2.1] endpoints ready: /api/export.*.save2 and /export.*.save2');
} catch (e) {
  console.warn('[names2.1] failed to install endpoints', e && e.stack || e);
}
// === END NAME-BASED SAVE EXTENSIONS ===
// === BEGIN NAME-BASED SAVE EXTENSIONS (v6.2.6 / names2.2) ===
try {
  const fs = require('node:fs');
  const path = require('node:path');
  const _fetch = (typeof fetch === 'function') ? fetch : (...args)=> import('node-fetch').then(m=>m.default(...args));

  function safeName(name){
    const raw = String(name || "").trim();
    const replaced = raw.replace(/[\\\/:*?"<>|]/g, "_");
    const cleaned = replaced.replace(/\s+/g, " ").replace(/\.+$/,"").slice(0,140);
    return cleaned || "Collection";
  }
  function computeOutPaths(outDir, timestamped, runLabel, collectionName){
    const outRoot = (typeof resolveOutDir === 'function') ? resolveOutDir(outDir) : (outDir || process.env.EXPORT_BASE);
    const stamp = new Date().toISOString().replace(/[-:T]/g,'').slice(0,13) + '00';
    const runBase = timestamped ? (stamp + (runLabel ? '_' + safeName(runLabel) : '')) : null;
    const col = safeName(collectionName || 'Collection');
    const targetDir = runBase ? path.join(outRoot, runBase, col) : path.join(outRoot, col);
    const fileName = col + '.zip';
    const outPath = path.join(targetDir, fileName);
    return { targetDir, outPath, fileName };
  }
  async function moveFile(src, dstDir, dstPath){
    await fs.promises.mkdir(dstDir, { recursive: true });
    try { await fs.promises.rename(src, dstPath); }
    catch (e) { await fs.promises.copyFile(src, dstPath); await fs.promises.unlink(src); }
    const st = await fs.promises.stat(dstPath);
    return { size: st.size };
  }
  function registerBoth(route, handlerPost, handlerAny){
    try { app.post('/api' + route, handlerPost); } catch(e){}
    try { app.post(route, handlerPost); } catch(e){}
    try { app.use('/api' + route, handlerAny); } catch(e){}
    try { app.use(route, handlerAny); } catch(e){}
    try {
      if (typeof api === 'object' && api && typeof api.post === 'function') {
        api.post(route, handlerPost);
        if (route === '/ping.names2' && typeof api.get === 'function') api.get(route, handlerAny);
      }
    } catch(e){}
  }

  const pingHandlerPost = (req,res)=> res.json({ok:true, v:'names2.2'});
  const pingHandlerAny  = (req,res)=> res.json({ok:true, v:'names2.2'});

  const nativePost = async (req, res) => {
    try {
      const { id, format, outDir, timestamped, runLabel, collectionName } = req.body || {};
      const { targetDir, outPath, fileName } = computeOutPaths(outDir, timestamped, runLabel, collectionName);
      const r = await _fetch(`${SELF_BASE}/api/export.native.save`, {
        method: 'POST', headers: { 'content-type':'application/json', 'accept':'application/json' },
        body: JSON.stringify({ id, format, outDir, timestamped, runLabel })
      });
      const txt = await r.text(); if (!r.ok) return res.status(500).send(txt);
      const j = JSON.parse(txt); if (!j || !j.path) return res.status(500).send('native.save returned no path');
      const src = j.path; const { size } = await moveFile(src, targetDir, outPath);
      return res.json({ ok:true, path: outPath, fileName, size });
    } catch (e){ console.error(e && e.stack || e); return res.status(500).type('text/plain').send(String(e && e.message || e)); }
  };
  const nativeAny = (req,res)=> nativePost(req,res);

  const fallbackPost = async (req, res) => {
    try {
      const { id, outDir, timestamped, runLabel, collectionName } = req.body || {};
      const { targetDir, outPath, fileName } = computeOutPaths(outDir, timestamped, runLabel, collectionName);
      const r = await _fetch(`${SELF_BASE}/api/export.fallback.save`, {
        method: 'POST', headers: { 'content-type':'application/json', 'accept':'application/json' },
        body: JSON.stringify({ id, outDir, timestamped, runLabel })
      });
      const txt = await r.text(); if (!r.ok) return res.status(500).send(txt);
      const j = JSON.parse(txt); if (!j || !j.path) return res.status(500).send('fallback.save returned no path');
      const src = j.path; const { size } = await moveFile(src, targetDir, outPath);
      return res.json({ ok:true, path: outPath, fileName, size });
    } catch (e){ console.error(e && e.stack || e); return res.status(500).type('text/plain').send(String(e && e.message || e)); }
  };
  const fallbackAny = (req,res)=> fallbackPost(req,res);

  registerBoth('/ping.names2',        pingHandlerPost, pingHandlerAny);
  registerBoth('/export.native.save2',    nativePost,      nativeAny);
  registerBoth('/export.fallback.save2',  fallbackPost,    fallbackAny);

  console.log('[names2.2] endpoints ready on app/app.use and api router');
} catch (e) {
  console.warn('[names2.2] failed to install endpoints', e && e.stack || e);
}
// === END NAME-BASED SAVE EXTENSIONS ===
// === BEGIN names2.3 sync computeOutPaths override ===
try {
  const path = require('node:path');
  function _isUnder(base, p){
    try {
      const b = path.resolve(String(base || ''));
      const r = path.resolve(String(p || ''));
      return r.toLowerCase().startsWith(b.toLowerCase());
    } catch (e) { return false; }
  }
  function _pickOutRoot(outDir){
    const base = process.env.EXPORT_BASE || path.resolve(process.cwd(), 'OutlineBackups');
    if (outDir && _isUnder(base, outDir)) return path.resolve(outDir);
    return path.resolve(base);
  }
  computeOutPaths = function(outDir, timestamped, runLabel, collectionName){
    const outRoot = _pickOutRoot(outDir);
    function safeName(name){
      const raw = String(name || "").trim();
      const replaced = raw.replace(/[\\\/:*?"<>|]/g, "_");
      const cleaned = replaced.replace(/\s+/g, " ").replace(/\.+$/,"").slice(0,140);
      return cleaned || "Collection";
    }
    const stamp = new Date().toISOString().replace(/[-:T]/g,'').slice(0,13) + '00';
    const runBase = timestamped ? (stamp + (runLabel ? '_' + safeName(runLabel) : '')) : null;
    const col = safeName(collectionName || 'Collection');
    const targetDir = runBase ? path.join(outRoot, runBase, col) : path.join(outRoot, col);
    const fileName = col + '.zip';
    const outPath = path.join(targetDir, fileName);
    return { targetDir, outPath, fileName };
  };
  console.log('[names2.3] computeOutPaths patched (sync, no Promise)');
} catch (e) {
  console.warn('[names2.3] failed to override computeOutPaths', e && e.stack || e);
}
// === END names2.3 sync computeOutPaths override ===
// === BEGIN NAME-BASED SAVE v6.2.7 (save3 endpoints, fully sync) ===
try {
  const fs = require('node:fs');
  const path = require('node:path');
  const _fetch = (typeof fetch === 'function') ? fetch : (...args)=> import('node-fetch').then(m=>m.default(...args));

  function safeName(name){
    const raw = String(name || "").trim();
    const replaced = raw.replace(/[\\\/:*?"<>|]/g, "_");
    const cleaned = replaced.replace(/\s+/g, " ").replace(/\.+$/,"").slice(0,140);
    return cleaned || "Collection";
  }
  function isUnder(base, p){
    try {
      const b = path.resolve(String(base || ''));
      const r = path.resolve(String(p || ''));
      return r.toLowerCase().startsWith(b.toLowerCase());
    } catch (e) { return false; }
  }
  function pickOutRoot(outDir){
    const base = process.env.EXPORT_BASE || path.resolve(process.cwd(), 'OutlineBackups');
    if (outDir && isUnder(base, outDir)) return path.resolve(outDir);
    return path.resolve(base);
  }
  function buildPathsSync(outDir, timestamped, runLabel, collectionName){
    const outRoot = pickOutRoot(outDir);
    const stamp = new Date().toISOString().replace(/[-:T]/g,'').slice(0,13) + '00';
    const runBase = timestamped ? (stamp + (runLabel ? '_' + safeName(runLabel) : '')) : null;
    const col = safeName(collectionName || 'Collection');
    const targetDir = runBase ? path.join(outRoot, runBase, col) : path.join(outRoot, col);
    const fileName = col + '.zip';
    const outPath = path.join(targetDir, fileName);
    return { targetDir, outPath, fileName };
  }
  async function moveFile(src, dstDir, dstPath){
    await fs.promises.mkdir(dstDir, { recursive: true });
    try { await fs.promises.rename(src, dstPath); }
    catch (e) { await fs.promises.copyFile(src, dstPath); await fs.promises.unlink(src); }
    const st = await fs.promises.stat(dstPath);
    return { size: st.size };
  }

  // health
  try { app.get('/api/ping.save3', (req,res)=>res.json({ok:true,v:'save3'})); } catch(e){}

  // native save3
  try {
    app.post('/api/export.native.save3', async (req,res)=>{
      try {
        const { id, format, outDir, timestamped, runLabel, collectionName } = req.body || {};
        const { targetDir, outPath, fileName } = buildPathsSync(outDir, timestamped, runLabel, collectionName);
        const r = await _fetch(`${SELF_BASE}/api/export.native.save`, {
          method: 'POST', headers: { 'content-type':'application/json', 'accept':'application/json' },
          body: JSON.stringify({ id, format, outDir, timestamped, runLabel })
        });
        const txt = await r.text(); if (!r.ok) return res.status(500).send(txt);
        let j; try { j = JSON.parse(txt); } catch(e){ return res.status(500).send('native.save returned non-JSON'); }
        if (!j || !j.path) return res.status(500).send('native.save returned no path');
        const src = j.path;
        const { size } = await moveFile(src, targetDir, outPath);
        return res.json({ ok:true, path: outPath, fileName, size });
      } catch (e) { console.error(e && e.stack || e); return res.status(500).type('text/plain').send(String(e && e.message || e)); }
    });
  } catch (e) {}

  // fallback save3
  try {
    app.post('/api/export.fallback.save3', async (req,res)=>{
      try {
        const { id, outDir, timestamped, runLabel, collectionName, format, layout } = req.body || {};
        const { targetDir, outPath, fileName } = buildPathsSync(outDir, timestamped, runLabel, collectionName);
        const r = await _fetch(`${SELF_BASE}/api/export.fallback.save`, {
          method: 'POST', headers: { 'content-type':'application/json', 'accept':'application/json' },
          body: JSON.stringify({ id, outDir, timestamped, runLabel, format, layout })
        });
        const txt = await r.text(); if (!r.ok) return res.status(500).send(txt);
        let j; try { j = JSON.parse(txt); } catch(e){ return res.status(500).send('fallback.save returned non-JSON'); }
        if (!j || !j.path) return res.status(500).send('fallback.save returned no path');
        const src = j.path;
        const { size } = await moveFile(src, targetDir, outPath);
        return res.json({ ok:true, path: outPath, fileName, size });
      } catch (e) { console.error(e && e.stack || e); return res.status(500).type('text/plain').send(String(e && e.message || e)); }
    });
  } catch (e) {}

  console.log('[save3] endpoints registered: /api/export.*.save3');
} catch (e) {
  console.warn('[save3] failed to install endpoints', e && e.stack || e);
}
// === END NAME-BASED SAVE v6.2.7 (save3) ===
// === BEGIN files.list2 (timestamps) v6.2.7c ===
try {
  const fs = require('node:fs');
  const path = require('node:path');

  function isUnder(base, p){
    try {
      const b = path.resolve(String(base || ''));
      const r = path.resolve(String(p || ''));
      return r.toLowerCase().startsWith(b.toLowerCase());
    } catch (e) { return false; }
  }

  async function walkZipFiles(dir, acc){
    const ents = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const ent of ents) {
      const fp = path.join(dir, ent.name);
      if (ent.isDirectory()) { await walkZipFiles(fp, acc); continue; }
      if (!/\.zip$/i.test(ent.name)) continue;
      try {
        const st = await fs.promises.stat(fp);
        acc.push({
          fileName: ent.name,
          path: fp,
          size: st.size,
          mtime: st.mtimeMs || (st.mtime ? +st.mtime : undefined),
          birthtime: st.birthtimeMs || (st.birthtime ? +st.birthtime : undefined),
          created: (st.birthtimeMs || (st.birthtime ? +st.birthtime : undefined)) || (st.ctimeMs || (st.ctime ? +st.ctime : undefined)) || (st.mtimeMs || (st.mtime ? +st.mtime : undefined))
        });
      } catch (e) { /* ignore individual file errors */ }
    }
  }

  app.post('/api/files.list2', async (req, res) => {
    try {
      const root = (req && req.body && req.body.dir) ? String(req.body.dir) : null;
      const base = process.env.EXPORT_BASE || path.resolve(process.cwd(), 'OutlineBackups');
      const dir = root ? path.resolve(root) : path.resolve(base);
      if (process.env.EXPORT_STRICT !== '0' && !isUnder(base, dir)){
        return res.status(400).json({ ok:false, error:'outDir must be under EXPORT_BASE', exportBase: base });
      }
      const files = [];
      await walkZipFiles(dir, files);
      files.sort((a,b)=> ((b.created||b.mtime||0) - (a.created||a.mtime||0)) );
      return res.json({ ok:true, files });
    } catch (e) {
      console.error(e && e.stack || e); return res.status(500).type('text/plain').send(String(e && e.message || e));
    }
  });

  console.log('[files.list2] ready (with birthtime/mtime)');
} catch (e) {
  console.warn('[files.list2] failed to install', e && e.stack || e);
}
// === END files.list2 (timestamps) v6.2.7c ===
