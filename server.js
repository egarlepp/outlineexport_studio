// Outline Export Studio: single-process server for the exporter UI and its /api endpoints.
// Run: npm install && npm start (see README; archiver must stay on 7.x).
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const archiver = require('archiver');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { marked } = require('marked');
const { planFromZip, createRestoreManager } = require('./lib/restore');

const app = express();
app.disable('x-powered-by');

// ---- Network exposure ----
// The server holds the Outline API key and can write files, so by default it only listens on
// the loopback interface and only answers requests addressed to this machine from its own UI.
// HOST=0.0.0.0 (e.g. inside Docker) widens the listener; ALLOWED_HOSTS adds extra host names
// (comma-separated, without port) that the Host/Origin check accepts.
const HOST = process.env.HOST || '127.0.0.1';
// Requests per minute the server accepts.
const API_RATE_LIMIT = Math.max(60, parseInt(process.env.API_RATE_LIMIT || '600', 10) || 600);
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

// Every route, including the page and its scripts. The UI makes a few requests per export; this only stops runaway loops.
app.use(rateLimit({ windowMs: 60 * 1000, limit: API_RATE_LIMIT, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { error: 'Too many requests to the exporter; wait a minute and try again.' } }));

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
const OUTLINE_ORIGIN = (() => { try { return new URL(BASE).origin; } catch { return ''; } })();
const TOKEN = process.env.OUTLINE_API_KEY || '';
// Every file the server reads or writes on the browser's behalf stays inside this folder.
const EXPORT_ROOT = path.resolve(process.env.EXPORT_BASE || path.join(process.cwd(), 'OutlineBackups'));
const RL_DELAY_MS = parseInt(process.env.RATE_LIMIT_DELAY_MS || "600", 10);
const RL_MAX_RETRIES = parseInt(process.env.RATE_LIMIT_MAX_RETRIES || "6", 10);
const RL_JITTER_MS = parseInt(process.env.RATE_LIMIT_JITTER_MS || "250", 10);
const FALLBACK_SUFFIX = safeSegment(process.env.FALLBACK_SUFFIX || '', '');
const UI_DIR = process.env.UI_DIR || path.join(__dirname, 'public');
const APP_VERSION = (() => { try { return require('./package.json').version || 'dev'; } catch { return 'dev'; } })();
const PROFILE_PATH = process.env.PROFILE_PATH || path.join(process.cwd(), 'profile.json');

if (!TOKEN) console.warn('[WARN] OUTLINE_API_KEY is empty — Outline API calls will fail until it is set in the environment before starting the server.');
if (process.env.EXPORT_STRICT === '0') {
  console.warn(`[WARN] EXPORT_STRICT=0 is no longer supported. Exports always stay inside EXPORT_BASE (${EXPORT_ROOT}); set EXPORT_BASE to the folder you want instead.`);
}

// ---- Helpers ----
function h(extra = {}){
  const hdrs = { 'content-type': 'application/json', accept: 'application/json', ...extra };
  if (TOKEN) hdrs['authorization'] = `Bearer ${TOKEN}`;
  return hdrs;
}
function sleep(ms){ return new Promise(r => setTimeout(r, ms)); }
function jitter(ms){ return Math.floor(Math.random() * ms); }
// Names inside zips: letters, digits, spaces, dots and dashes only.
function safe(s){ return (s||'untitled').normalize('NFKD').replace(/[^\w\s.-]/g,'').trim().replace(/\s+/g,'-').slice(0,160); }
// One folder or file name on disk: no separators, control or reserved characters, and never "." or "..".
function safeSegment(s, fallback){
  let out = String(s ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/\s+/g, ' ').slice(0, 140).trim();
  while (out.startsWith('.')) out = out.slice(1);
  while (out.endsWith('.') || out.endsWith(' ')) out = out.slice(0, -1);
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(out)) out += '_';
  return out || fallback;
}
function httpError(status, message){
  const e = new Error(message);
  e.status = status;
  e.expose = true;
  return e;
}
// Resolves a folder or file the browser named, relative to EXPORT_ROOT. Absolute paths are accepted
// only when they are inside it; anything else is a 400. path.relative compares case-insensitively on Windows.
function resolveInRoot(userPath){
  if (userPath !== undefined && userPath !== null && typeof userPath !== 'string') throw httpError(400, 'Path must be a string');
  const abs = path.resolve(EXPORT_ROOT, userPath || '.');
  const rel = path.relative(EXPORT_ROOT, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw httpError(400, `Path must be inside the export folder (${EXPORT_ROOT})`);
  }
  return path.join(EXPORT_ROOT, rel);
}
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
async function post(pathname, body, opts={}){
  let attempt = 0;
  let lastErr;
  while (attempt <= RL_MAX_RETRIES) {
    const res = await fetch(`${BASE}${pathname}`, { method: 'POST', headers: h(opts.headers||{}), body: JSON.stringify(body||{}) });
    const txt = await res.text().catch(()=>'');
    if (res.ok) {
      try { return JSON.parse(txt || '{}'); } catch (e) { throw httpError(502, `${pathname}: Outline returned invalid JSON`); }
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
      lastErr = httpError(429, `${pathname} ${res.status} ${res.statusText}\n${txt.slice(0, 2000)}`);
      continue;
    }
    // Outline's own error text is useful to the user and contains no server internals.
    throw httpError(res.status, `${pathname} ${res.status} ${res.statusText}\n${txt.slice(0, 2000)}`);
  }
  throw lastErr || httpError(429, `${pathname} exceeded retry budget`);
}

// ---- Export targets ----
// Outline ids are UUIDs or short url ids.
function requireId(id){
  if (typeof id !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(id)) throw httpError(400, 'Missing or invalid collection id');
  return id;
}
async function collectionName(id){
  try {
    const info = await post('/collections.info', { id });
    if (info?.data?.name) return info.data.name;
  } catch {}
  try {
    const list = await post('/collections.list', { limit: 100 });
    const hit = (list.data||[]).find(c => c.id === id);
    if (hit?.name) return hit.name;
  } catch {}
  return `collection-${id}`;
}
// <outDir>/[<run stamp>_<label>/]<Collection>/<Collection><suffix>.zip, all inside EXPORT_ROOT.
async function exportTarget(body, name, suffix){
  const { outDir = '', timestamped = false, runLabel = '' } = body || {};
  let dir = resolveInRoot(outDir);
  if (timestamped) {
    const label = safeSegment(typeof runLabel === 'string' ? runLabel : '', '');
    dir = path.join(dir, label ? `${runStamp()}_${label}` : runStamp());
  }
  const folder = safeSegment(name, 'Collection');
  const targetDir = path.join(dir, folder);
  await fsp.mkdir(targetDir, { recursive: true });
  const filePath = path.join(targetDir, `${folder}${suffix}.zip`);
  return { dir, targetDir, filePath, fileName: path.basename(filePath) };
}

// ---- API routers ----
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
      redirect: 'manual', body: JSON.stringify({ id: req.body?.id })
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
  res.json({ ok:true, version: APP_VERSION, base: BASE, hasToken: Boolean(TOKEN), exportBase: EXPORT_ROOT, defaultLayout: DEFAULT_LAYOUT, layouts: [...LAYOUTS] });
});

// Run summary
api.post('/run.start', async (req, res) => {
  try {
    const { outDir = '', timestamped = true, runLabel = '' } = req.body || {};
    let dir = resolveInRoot(outDir);
    if (timestamped) {
      const label = safeSegment(typeof runLabel === 'string' ? runLabel : '', '');
      dir = path.join(dir, label ? `${runStamp()}_${label}` : runStamp());
    }
    await fsp.mkdir(dir, { recursive: true });
    res.json({ ok:true, dir, startedAt: new Date().toISOString() });
  } catch(e){ replyErr(res, e); }
});
api.post('/run.summary', async (req, res) => {
  try {
    const { dir, summary } = req.body || {};
    if (!dir || !summary) return res.status(400).json({ error: 'Missing dir or summary' });
    const absDir = resolveInRoot(dir);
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
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return res.status(400).json({ error: 'Missing profile' });
    await fsp.writeFile(PROFILE_PATH, JSON.stringify(profile, null, 2), 'utf-8');
    res.json({ ok:true, path: PROFILE_PATH });
  } catch(e){ replyErr(res, e); }
});

// Fallback export, streamed to the browser
api.post('/export.fallback', async (req, res) => {
  let id, layout;
  let profile;
  try { id = requireId(req.body?.id); layout = resolveLayout(req.body?.layout); profile = exportProfile(req.body?.format, layout); }
  catch(e){ return replyErr(res, e); }
  const name = await collectionName(id);

  res.status(200);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${safe(name)}${profile.forImport ? '-outline-import' : ''}${FALLBACK_SUFFIX}.zip"`);

  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.on('warning', (err) => console.warn('archiver warning:', err.message));
  archive.on('error', (err) => { console.error('archiver error:', err); try{res.end();}catch{} });
  res.on('close', () => { try{archive.destroy();}catch{} });
  archive.pipe(res);

  try {
    const nodes = await getCollectionTree(id);
    const rootDir = zipRootDir(name, profile);
    const documents = await exportDocsThrottled(nodes, rootDir, archive, profile);
    appendStructure(archive, rootDir, { id, name }, documents, profile);
    await archive.finalize();
  } catch(e){
    console.error('fallback export error:', e);
    try{ archive.abort(); }catch{}; try{ res.end(); }catch{};
  }
});

// Save to the export folder. /save3 names are kept for the UI and earlier scripts.
async function saveNative(req, res){
  try {
    const id = requireId(req.body?.id);
    const requested = typeof req.body?.format === 'string' ? req.body.format : 'outline-markdown';
    // Outline's own Markdown export is the format its Markdown importer reads back.
    const format = requested === OUTLINE_IMPORT ? 'outline-markdown' : requested;
    const name = await collectionName(id);

    const ex = await post('/collections.export', { id, format });
    const opId = ex?.data?.fileOperation?.id;
    if (!opId) throw httpError(502, 'Outline did not return an export job');

    let state = 'creating';
    const start = Date.now();
    while (!['complete','error','expired'].includes(state)) {
      if ((Date.now() - start) > 10 * 60 * 1000) throw httpError(504, 'Timed out waiting for Outline to build the export');
      await sleep(1500);
      const info = await post('/fileOperations.info', { id: opId });
      state = info?.data?.state || 'creating';
    }
    if (state !== 'complete') throw httpError(502, `Native export ended in state ${state}`);

    const r = await fetch(`${BASE}/fileOperations.redirect`, {
      method: 'POST', headers: h({ accept: 'application/octet-stream' }),
      redirect: 'manual', body: JSON.stringify({ id: opId })
    });
    const url = r.headers.get('location');
    if (!url) throw httpError(502, 'No download link from Outline');
    const resp = await fetch(url);
    if (!resp.ok) throw httpError(502, `Download failed: ${resp.status} ${resp.statusText}`);

    const target = await exportTarget(req.body, name, requested === OUTLINE_IMPORT ? IMPORT_SUFFIX : '');
    const tmpPath = target.filePath + '.part';
    try {
      const rs = resp.body ? Readable.fromWeb(resp.body) : Readable.from(Buffer.from(await resp.arrayBuffer()));
      await streamToFile(rs, fs.createWriteStream(tmpPath));
      await fsp.rename(tmpPath, target.filePath);
    } catch (e) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw e;
    }
    const stat = await fsp.stat(target.filePath);
    res.json({ ok:true, path: target.filePath, fileName: target.fileName, size: stat.size, dir: target.targetDir, method: 'native', collectionId: id, collectionName: name, format });
  } catch(e){ replyErr(res, e); }
}
async function saveFallback(req, res){
  let tmpPath = null;
  let archive = null;
  try {
    const id = requireId(req.body?.id);
    const profile = exportProfile(req.body?.format, resolveLayout(req.body?.layout));
    const layout = profile.layout;
    const name = await collectionName(id);
    const target = await exportTarget(req.body, name, (profile.forImport ? IMPORT_SUFFIX : '') + FALLBACK_SUFFIX);
    tmpPath = target.filePath + '.part';

    const out = fs.createWriteStream(tmpPath);
    const finished = new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); });
    archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('warning', (err) => console.warn('archiver warning:', err.message));
    archive.on('error', (err) => { console.error('archiver error:', err); try{ out.destroy(err); }catch{} });
    archive.pipe(out);

    const nodes = await getCollectionTree(id);
    const rootDir = zipRootDir(name, profile);
    const documents = await exportDocsThrottled(nodes, rootDir, archive, profile);
    appendStructure(archive, rootDir, { id, name }, documents, profile);
    await archive.finalize();
    await finished;
    await fsp.rename(tmpPath, target.filePath);
    tmpPath = null;
    const stat = await fsp.stat(target.filePath);
    res.json({ ok:true, path: target.filePath, fileName: target.fileName, size: stat.size, dir: target.targetDir, method: 'fallback', layout, format: profile.requested, collectionId: id, collectionName: name });
  } catch(e){
    if (archive) { try { archive.abort(); } catch {} }
    if (tmpPath) await fsp.unlink(tmpPath).catch(() => {});
    replyErr(res, e);
  }
}
api.post('/export.native.save', saveNative);
api.post('/export.native.save3', saveNative);
api.post('/export.fallback.save', saveFallback);
api.post('/export.fallback.save3', saveFallback);

// Saved zips: list and download. /files.list2 is the name the UI uses.
async function listZips(req, res){
  try {
    const dir = resolveInRoot(req.body?.dir);
    const files = await listZipFiles(dir);
    res.json({ ok:true, root: dir, files });
  } catch(e){ replyErr(res, e); }
}
api.post('/files.list', listZips);
api.post('/files.list2', listZips);
api.get('/files.serve', async (req, res) => {
  try {
    const p = req.query.p;
    if (!p || typeof p !== 'string') return res.status(400).type('text/plain').send('Missing p');
    const abs = resolveInRoot(p);
    if (path.extname(abs).toLowerCase() !== '.zip') return res.status(403).type('text/plain').send('Only .zip files can be served');
    const stat = await fsp.stat(abs);
    if (!stat.isFile()) return res.status(404).type('text/plain').send('Not a file');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', String(stat.size));
    fs.createReadStream(abs).pipe(res);
  } catch(e){ replyErr(res, e); }
});

// Checks the export folder can be written
api.post('/fs.test', async (req, res) => {
  try {
    const testDir = resolveInRoot(req.body?.outDir);
    await fsp.mkdir(testDir, { recursive: true });
    const testPath = path.join(testDir, `.__outline_test_${Date.now()}.tmp`);
    await fsp.writeFile(testPath, 'ok');
    await fsp.unlink(testPath);
    res.json({ ok:true, outDir: testDir, exportBase: EXPORT_ROOT });
  } catch(e){ replyErr(res, e); }
});

// ---- Restore to Outline ----
// Outline answers 429/503 when busy; multipart requests get the same backoff as post().
async function withRetry(label, fn){
  for (let attempt = 0; ; attempt++) {
    const res = await fn();
    if ((res.status === 429 || res.status === 503) && attempt < RL_MAX_RETRIES) {
      const ra = parseInt(res.headers.get('retry-after') || '', 10);
      await sleep(Math.max(RL_DELAY_MS * Math.pow(2, attempt) + jitter(RL_JITTER_MS), Number.isNaN(ra) ? 0 : ra * 1000));
      continue;
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) throw httpError(res.status === 413 ? 413 : 502, `${label} ${res.status} ${res.statusText}\n${text.slice(0, 1000)}`);
    return text;
  }
}
// Uploads one file as an Outline attachment and returns the URL pages use to show it.
async function uploadAttachment({ name, contentType, buffer }){
  const res = await post('/attachments.create', { name, contentType, size: buffer.length, preset: 'documentAttachment' });
  const d = res?.data;
  if (!d || typeof d.uploadUrl !== 'string' || !d.attachment) throw httpError(502, 'Outline did not return an upload target');
  const target = new URL(d.uploadUrl, OUTLINE_ORIGIN || BASE);
  if (target.protocol !== 'https:' && target.protocol !== 'http:') throw httpError(502, 'Unexpected upload address from Outline');
  // The API key only goes to Outline itself, never to external storage (e.g. a signed S3 upload).
  const headers = target.origin === OUTLINE_ORIGIN && TOKEN ? { authorization: `Bearer ${TOKEN}` } : {};
  await withRetry(`Upload of ${name}:`, () => {
    const form = new FormData();
    for (const [k, v] of Object.entries(d.form || {})) form.append(k, String(v));
    form.append('file', new Blob([buffer], { type: contentType }), name);
    return fetch(target, { method: 'POST', headers, body: form });
  });
  return d.attachment.url || `/api/attachments.redirect?id=${d.attachment.id}`;
}
// Creates a page from an HTML file with Outline's documents.import, which converts it.
async function importFile({ name, contentType, text, collectionId, parentDocumentId, publish }){
  const body = await withRetry('/documents.import', () => {
    const form = new FormData();
    form.append('file', new Blob([text], { type: contentType }), name);
    form.append('collectionId', collectionId);
    if (parentDocumentId) form.append('parentDocumentId', parentDocumentId);
    form.append('publish', publish ? 'true' : 'false');
    return fetch(`${BASE}/documents.import`, { method: 'POST', headers: { accept: 'application/json', ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) }, body: form });
  });
  try { return JSON.parse(body).data; } catch { throw httpError(502, '/documents.import: Outline returned invalid JSON'); }
}
const restores = createRestoreManager({ post, uploadAttachment, importFile, sleep, delayMs: RL_DELAY_MS, outlineOrigin: OUTLINE_ORIGIN });
const MAX_RESTORE_BYTES = 1024 * 1024 * 1024;
async function readBackupZip(p){
  if (!p || typeof p !== 'string') throw httpError(400, 'Choose a zip to restore');
  const abs = resolveInRoot(p);
  if (path.extname(abs).toLowerCase() !== '.zip') throw httpError(400, 'Only .zip backups can be restored');
  const stat = await fsp.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) throw httpError(404, 'Backup zip not found');
  if (stat.size > MAX_RESTORE_BYTES) throw httpError(400, 'Backups larger than 1 GB cannot be restored');
  return { abs, buffer: await fsp.readFile(abs) };
}
// Dry run: what would be created. Nothing is sent to Outline.
api.post('/restore.plan', async (req, res) => {
  try {
    const { buffer } = await readBackupZip(req.body?.path);
    const plan = await planFromZip(buffer, { outlineOrigin: OUTLINE_ORIGIN });
    res.json({ ok: true, ...plan.summary });
  } catch(e){ replyErr(res, e); }
});
api.post('/restore.start', async (req, res) => {
  try {
    const collectionId = requireId(req.body?.collectionId);
    const mode = req.body?.mode === 'root' ? 'root' : 'page';
    const { abs, buffer } = await readBackupZip(req.body?.path);
    const zipName = path.basename(abs);
    const rawTitle = typeof req.body?.pageTitle === 'string' ? req.body.pageTitle.trim() : '';
    const pageTitle = (rawTitle || `Restored from ${zipName.replace(/\.zip$/i, '')} (${new Date().toLocaleDateString()})`).slice(0, 200);
    const plan = await planFromZip(buffer, { outlineOrigin: OUTLINE_ORIGIN });
    const job = await restores.start({ plan, zipName, zipPath: abs, collectionId, mode, pageTitle, publish: req.body?.publish !== false });
    res.json({ ok: true, job });
  } catch(e){ replyErr(res, e); }
});
api.get('/restore.status', (req, res) => {
  const id = typeof req.query.id === 'string' ? req.query.id : '';
  const job = id ? restores.status(id) : restores.latest();
  if (!job) return res.status(id ? 404 : 200).json({ ok: !id, job: null });
  res.json({ ok: true, job });
});
api.post('/restore.cancel', (req, res) => {
  const job = restores.cancel(String(req.body?.id || ''));
  if (!job) return res.status(404).json({ error: 'No such restore' });
  res.json({ ok: true, job });
});
api.post('/restore.retry', (req, res) => {
  try {
    const job = restores.retry(String(req.body?.id || ''));
    if (!job) return res.status(404).json({ error: 'No such restore' });
    res.json({ ok: true, job });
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
- Use **Load collections**, select collections, then **Export selected** (or **Export** on one row).
- **Save to server folder** writes zips under the export folder; **Download in browser** gives you a link.
- The **Downloads** tab lists saved zips; **Preview** shows their pages in Outline order.
- The **Profile** tab saves or loads your options and selected collections.

**Env vars**: \`OUTLINE_BASE\`, \`OUTLINE_API_KEY\`, \`EXPORT_BASE\`, \`EXPORT_LAYOUT\` (\`nested\` default, or \`flat\`), \`PORT\`, \`HOST\` (default 127.0.0.1), \`ALLOWED_HOSTS\`. See the README for the full list.
`;
    }
    const html = marked.parse(md);
    res.type('html').send(`<article class="doc">${html}</article>`);
  } catch(e){ replyErr(res, e); }
});

// Browser libraries, served from node_modules so the UI works offline and runs no third-party CDN code.
const VENDOR_FILES = {
  'jszip.min.js': path.join(__dirname, 'node_modules', 'jszip', 'dist', 'jszip.min.js'),
  'marked.umd.js': path.join(__dirname, 'node_modules', 'marked', 'lib', 'marked.umd.js'),
};
app.get('/vendor/:file', (req, res) => {
  const file = Object.hasOwn(VENDOR_FILES, req.params.file) ? VENDOR_FILES[req.params.file] : null;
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

// ---- Export helpers ----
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
//  - 'flat': the earlier layout, every page one folder deep (Collection/Page/Page.html), with the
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

// "Outline re-import": a Markdown zip shaped for Outline's own Markdown importer (Settings → Import).
// The top folder is the collection's real name (it becomes the collection), pages nest as
// Page.md + Page/ folders in sidebar order, titles come from YAML front matter, attachments sit in
// attachments/, and links between pages are relative .md paths the importer turns into mentions.
const OUTLINE_IMPORT = 'outline-import';
const IMPORT_SUFFIX = ' (Outline import)';
function exportProfile(format, layout){
  const requested = typeof format === 'string' && format ? format : 'outline-markdown';
  if (requested === OUTLINE_IMPORT) return { requested, format: 'outline-markdown', layout: 'nested', forImport: true };
  return { requested, format: requested, layout, forImport: false };
}
function zipRootDir(name, profile){
  return profile.forImport ? safeSegment(name, 'Collection') : safe(name);
}
// Outline page URLs end in a 10-character url id: /doc/getting-started-AbCdEf1234
function urlIdOf(url){
  const m = /-([A-Za-z0-9]{10})$/.exec(String(url || '').split(/[?#]/)[0]) || /\/doc\/([A-Za-z0-9]{10})$/.exec(String(url || ''));
  return m ? m[1] : null;
}
const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Markdown links to Outline pages, relative (/doc/…) or on this Outline's own host.
const DOC_LINK = new RegExp(`\\]\\((?:${escapeRegExp(OUTLINE_ORIGIN)})?/doc/(?:[^\\s)#?]*-)?([A-Za-z0-9]{10})((?:#[^\\s)]*)?)\\)`, 'g');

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
      entry = { id: node.id, title, url: node.url || null, parentId, dir: `${rootDir}/${safe(title)}`, depth: 1, flat: true };
    } else {
      const base = uniqueSibling(nestedName(title), usedIn(folder));
      entry = { id: node.id, title, url: node.url || null, parentId, dir: folder, base, depth, childFolder: `${folder}/${base}` };
    }
    plan.push(entry);
    const children = node.children || [];
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ node: children[i], parentId: node.id, folder: entry.childFolder, depth: depth + 1 });
    }
  }
  return plan;
}

async function exportDocsThrottled(nodes, baseDir, archive, profile){
  const plan = planDocuments(nodes, baseDir, profile.layout);
  // Attachments already written in this export (nested layout shares one folder per collection).
  const attachments = new Map();
  // For re-import: url id of every page in this collection -> its path in the zip.
  const pagePaths = new Map();
  if (profile.forImport) {
    for (const entry of plan) { const u = urlIdOf(entry.url); if (u) pagePaths.set(u, `${entry.dir}/${entry.base}.md`); }
  }
  const documents = [];
  for (const entry of plan) {
    const written = await exportDoc(entry, archive, profile, { rootDir: baseDir, attachments, pagePaths });
    const doc = { id: entry.id, title: written.title, parentId: entry.parentId, path: written.path };
    if (entry.url) doc.url = entry.url;
    documents.push(doc);
    await sleep(RL_DELAY_MS);
  }
  return documents;
}
// Records Outline's page hierarchy and order. In the flat layout this is the only place the
// hierarchy survives; in the nested layout it also keeps the exact sidebar order and the ids.
function appendStructure(archive, rootDir, collection, documents, profile){
  const structure = { type: 'outline-exporter-structure', version: 1, layout: profile.layout, format: profile.requested, exportedAt: new Date().toISOString(), collection, documents };
  archive.append(JSON.stringify(structure, null, 2), { name: `${rootDir}/_structure.json` });
}
async function exportDoc(entry, archive, profile, { rootDir, attachments, pagePaths }){
  const { format, forImport } = profile;
  const docId = entry.id;
  const info = await post('/documents.info', { id: docId });
  const title = info?.data?.title || entry.title || docId;
  let text = info?.data?.text || '';

  // Flat: per-page folder next to the page. Nested: one shared folder at the collection root,
  // reached from a page `depth` folders down via the matching number of "../".
  // Outline's importer recognises a folder named "attachments"; our own exports use "_attachments".
  const sharedFolder = forImport ? 'attachments' : '_attachments';
  const attachmentsDir = entry.flat ? `${entry.dir}/_attachments/${safe(title)}` : `${rootDir}/${sharedFolder}`;
  const linkPrefix = entry.flat ? `./_attachments/${safe(title)}/` : `${'../'.repeat(entry.depth)}${sharedFolder}/`;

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
  const path = `${entry.dir}/${fileBase}.md`;
  if (forImport) {
    // Links to pages in this collection become relative .md paths, which the importer turns into mentions.
    text = text.replace(DOC_LINK, (m, urlId, anchor) => {
      const target = pagePaths.get(urlId);
      return target ? `](${posixRelative(entry.dir, target)}${anchor || ''})` : m;
    });
    // The importer takes the title from front matter; the body's own leading heading would repeat it.
    text = text.replace(/^\s*#[ \t]+.*\r?\n+/, '');
    archive.append(`---\ntitle: ${JSON.stringify(String(title))}\n---\n\n` + text, { name: path });
    return { title, path };
  }
  // A JSON string is a valid YAML double-quoted scalar, with quotes, backslashes and newlines escaped.
  const front = `---\ntitle: ${JSON.stringify(String(title))}\nid: ${JSON.stringify(String(docId))}\n---\n\n`;
  archive.append(front + text, { name: path });
  return { title, path };
}
function posixRelative(fromDir, toPath){
  return path.posix.relative(fromDir, toPath) || path.posix.basename(toPath);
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
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (e) { if (e.code === 'ENOENT') return; throw e; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.zip')) {
        const st = await fsp.stat(p);
        const birthtime = st.birthtimeMs || undefined;
        results.push({ path: p, fileName: e.name, size: st.size, mtime: st.mtimeMs, birthtime, created: birthtime || st.ctimeMs || st.mtimeMs });
      }
    }
  }
  await walk(root);
  results.sort((a,b)=> (b.created || b.mtime || 0) - (a.created || a.mtime || 0));
  return results;
}
// The stack goes to the server log only. The browser gets the message of errors created for it
// (httpError, Outline's replies, bad JSON bodies) and a generic message for anything else.
function replyErr(res, e){
  console.error(e && e.stack || e);
  if (res.headersSent) { try { res.end(); } catch {} return; }
  const status = (e && Number.isInteger(e.status) && e.status >= 400 && e.status < 600) ? e.status : 500;
  const message = (e instanceof Error && e.expose === true && typeof e.message === 'string')
    ? e.message
    : 'The exporter hit an unexpected error. Check the server log for details.';
  res.status(status).type('text/plain').send(message);
}
function streamToFile(rs, ws){
  return new Promise((resolve, reject) => {
    rs.on('error', reject);
    ws.on('error', reject);
    ws.on('finish', resolve);
    rs.pipe(ws);
  });
}

// Errors Express catches itself (bad JSON bodies, rejected promises) get the same treatment.
app.use((err, _req, res, _next) => replyErr(res, err));

const server = app.listen(PORT, HOST, () => console.log(`Outline Export Studio ${APP_VERSION} listening on http://${HOST.includes(':') ? `[${HOST}]` : HOST}:${PORT} (export folder ${EXPORT_ROOT})`));
server.on('error', (e) => { console.error(`Failed to listen on ${HOST}:${PORT}: ${e.message}`); process.exit(1); });
