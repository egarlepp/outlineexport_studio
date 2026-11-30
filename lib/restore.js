// Restore: recreate the pages of a backup zip in Outline through its API.
//
// Works with any member's API key that can create documents in the chosen collection, so no admin
// import is needed. Reads Outline Export Studio zips (nested or flat, Markdown or HTML, with or without
// _structure.json) and Outline's own Markdown exports. Pages are created parents first; images and
// files are uploaded as Outline attachments; links between restored pages are pointed at the new pages.
'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const JSZip = require('jszip');

const MAX_ZIP_BYTES = 1024 * 1024 * 1024; // 1 GB: the whole zip is read into memory.
const DOC_RE = /\.(md|markdown|html?)$/i;
const ATTACHMENT_DIRS = new Set(['_attachments', 'attachments', 'uploads']);
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  bmp: 'image/bmp', ico: 'image/x-icon', pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', md: 'text/markdown',
  json: 'application/json', zip: 'application/zip', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const MAX_LOG_LINES = 300;

const isExternal = ref => /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(ref);
const decodeSafe = s => { try { return decodeURIComponent(s); } catch { return s; } };
function resolveZipRef(fromDir, ref) {
  const clean = decodeSafe(String(ref).split('#')[0].split('?')[0]).replace(/^<|>$/g, '');
  if (!clean) return null;
  const joined = path.posix.normalize(path.posix.join(fromDir, clean));
  return joined.startsWith('..') ? null : joined;
}
function mimeOf(name) {
  const ext = (path.posix.extname(name).slice(1) || '').toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}
function inAttachmentFolder(p) {
  return p.split('/').some(seg => ATTACHMENT_DIRS.has(seg.toLowerCase())) || p.includes('__MACOSX/');
}
function stripFrontMatter(md) {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(md);
  if (!m) return { body: md, title: null };
  const t = /^title:\s*(.+)$/m.exec(m[1]);
  let title = null;
  if (t) {
    const raw = t[1].trim();
    try { title = raw.startsWith('"') ? JSON.parse(raw) : raw.replace(/^'(.*)'$/, '$1'); } catch { title = raw.replace(/^"|"$/g, ''); }
  }
  return { body: md.slice(m[0].length), title };
}
function htmlTitle(html) {
  const t = /<title[^>]*>([^<]*)<\/title>/i.exec(html) || /<h1[^>]*>([^<]*)<\/h1>/i.exec(html);
  return t ? t[1].trim().replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&') : null;
}
function titleFromPath(p) {
  return decodeSafe(path.posix.basename(p).replace(DOC_RE, '')).replace(/[-_]+/g, ' ').trim() || 'Untitled';
}
// Outline page URLs end in a 10-character url id.
function urlIdOf(url) {
  const m = /-([A-Za-z0-9]{10})$/.exec(String(url || '').split(/[?#]/)[0]) || /\/doc\/([A-Za-z0-9]{10})$/.exec(String(url || ''));
  return m ? m[1] : null;
}

// A link to an Outline page this restore can map: relative (/doc/…) or on the Outline being restored to.
// Links to other hosts are never treated as page links, even if their url id happens to match.
function outlinePageUrlId(ref, outlineOrigin) {
  const bare = String(ref).split('#')[0];
  let pathname = null;
  if (bare.startsWith('/doc/')) pathname = bare;
  else if (outlineOrigin && /^https?:\/\//i.test(bare)) {
    try { const u = new URL(bare); if (u.origin === outlineOrigin && u.pathname.startsWith('/doc/')) pathname = u.pathname; } catch { /* not a URL */ }
  }
  return pathname ? urlIdOf(pathname) : null;
}

// Every link-like reference in a page: Markdown links/images and HTML src/href attributes.
const MD_REF = /(!?\[[^\]\n]*\]\()(<[^>\n]+>|[^)\s]+)((?:\s+"[^"\n]*")?\))/g;
const HTML_REF = /(\s(?:src|href)\s*=\s*)(["'])([^"']*)\2/gi;
function forEachRef(doc, fn) {
  const re = doc.format === 'html' ? HTML_REF : MD_REF;
  re.lastIndex = 0;
  return doc.source.replace(re, (whole, a, b, c) => {
    const ref = doc.format === 'html' ? c : b;
    const next = fn(ref);
    if (next === null || next === undefined || next === ref) return whole;
    return doc.format === 'html' ? `${a}${b}${next}${b}` : `${a}${next}${c}`;
  });
}

/**
 * Reads a backup zip and works out the pages, their parents and the files they use.
 * Nothing is sent to Outline.
 */
async function planFromZip(buffer, { outlineOrigin = '' } = {}) {
  if (buffer.length > MAX_ZIP_BYTES) throw Object.assign(new Error('This zip is larger than 1 GB, which restore does not support.'), { status: 400, expose: true });
  let zip;
  try { zip = await JSZip.loadAsync(buffer); }
  catch { throw Object.assign(new Error('This file is not a readable zip.'), { status: 400, expose: true }); }
  const files = new Map();
  zip.forEach((p, f) => { if (!f.dir) files.set(p, f); });
  const docPaths = [...files.keys()].filter(p => DOC_RE.test(p) && !inAttachmentFolder(p));
  const docSet = new Set(docPaths);
  const warnings = [];

  // Structure: the exporter's _structure.json when present, otherwise the folder tree.
  let structure = null;
  const structurePath = [...files.keys()].find(p => /^[^/]+\/_structure\.json$/.test(p) || p === '_structure.json');
  if (structurePath) {
    try {
      const j = JSON.parse(await files.get(structurePath).async('string'));
      if (j && Array.isArray(j.documents)) structure = j;
    } catch { warnings.push('_structure.json could not be read; using the folder layout instead.'); }
  }

  const pages = [];
  const byKey = new Map();
  if (structure) {
    for (const d of structure.documents) {
      if (!d || typeof d.path !== 'string' || !docSet.has(d.path) || d.hidden) continue;
      const key = String(d.id || d.path);
      if (byKey.has(key)) continue;
      const page = { key, path: d.path, title: d.edit?.title || d.title || null, parentKey: d.parentId ? String(d.parentId) : null, url: d.url || null };
      pages.push(page); byKey.set(key, page);
    }
    for (const p of docPaths) {
      if (!pages.some(x => x.path === p) && !structure.documents.some(d => d && d.path === p && d.hidden)) {
        const page = { key: p, path: p, title: null, parentKey: null, url: null };
        pages.push(page); byKey.set(p, page);
        warnings.push(`${p} is not in _structure.json; it will be restored at the top level.`);
      }
    }
  } else {
    // Page.md beside a Page/ folder is the parent of the pages inside that folder.
    const byStem = new Map(docPaths.map(p => [p.replace(DOC_RE, ''), p]));
    for (const p of docPaths) {
      const dir = path.posix.dirname(p);
      const parentPath = byStem.get(dir) || null;
      const page = { key: p, path: p, title: null, parentKey: parentPath, url: null };
      pages.push(page); byKey.set(p, page);
    }
  }
  for (const page of pages) if (page.parentKey && !byKey.has(page.parentKey)) page.parentKey = null;

  // Parents before children, otherwise keeping the zip / structure order.
  const ordered = [];
  const placed = new Set();
  const visit = (page, trail = new Set()) => {
    if (placed.has(page.key) || trail.has(page.key)) return;
    trail.add(page.key);
    if (page.parentKey) visit(byKey.get(page.parentKey), trail);
    placed.add(page.key); ordered.push(page);
  };
  pages.forEach(p => visit(p));

  // Content, titles and the files each page uses.
  const pathToKey = new Map(ordered.map(p => [p.path, p.key]));
  const urlIdToKey = new Map(ordered.filter(p => urlIdOf(p.url)).map(p => [urlIdOf(p.url), p.key]));
  const attachments = new Map(); // zip path -> { path, size }
  const missing = new Set();
  let linkCount = 0;
  for (const page of ordered) {
    const raw = await files.get(page.path).async('string');
    page.format = /\.html?$/i.test(page.path) ? 'html' : 'md';
    if (page.format === 'md') {
      const fm = stripFrontMatter(raw);
      page.title = page.title || fm.title || (/^\s*#[ \t]+(.+)$/m.exec(fm.body)?.[1].trim()) || titleFromPath(page.path);
      // Outline adds the title itself; a leading heading that repeats it would show twice.
      const lead = /^\s*#[ \t]+(.+)\r?\n+/.exec(fm.body);
      page.source = lead && lead[1].trim().toLowerCase() === page.title.trim().toLowerCase() ? fm.body.slice(lead[0].length) : fm.body;
    } else {
      page.title = page.title || htmlTitle(raw) || titleFromPath(page.path);
      page.source = raw;
    }
    page.title = page.title.slice(0, 255);
    const dir = path.posix.dirname(page.path);
    page.files = new Set();
    page.links = false;
    forEachRef(page, ref => {
      if (!isExternal(ref)) {
        const target = resolveZipRef(dir, ref);
        if (!target) return null;
        if (pathToKey.has(target)) { page.links = true; linkCount++; return null; }
        if (files.has(target) && !DOC_RE.test(target)) { page.files.add(target); return null; }
        if (inAttachmentFolder(target) || /\.(png|jpe?g|gif|webp|svg|pdf)$/i.test(target)) missing.add(target);
        return null;
      }
      const u = outlinePageUrlId(ref, outlineOrigin);
      if (u && urlIdToKey.has(u)) { page.links = true; linkCount++; }
      return null;
    });
    for (const f of page.files) if (!attachments.has(f)) attachments.set(f, { path: f, size: files.get(f)._data?.uncompressedSize || 0 });
  }

  const depthOf = page => { let d = 0; let k = page.parentKey; while (k && d < 50) { d++; k = byKey.get(k)?.parentKey; } return d; };
  return {
    files,
    pages: ordered,
    pathToKey,
    urlIdToKey,
    attachments,
    summary: {
      collectionName: structure?.collection?.name || docPaths[0]?.split('/')[0] || 'Backup',
      source: structure ? 'Outline Export Studio (_structure.json)' : 'folder layout',
      pageCount: ordered.length,
      markdownPages: ordered.filter(p => p.format === 'md').length,
      htmlPages: ordered.filter(p => p.format === 'html').length,
      attachmentCount: attachments.size,
      missingAttachments: [...missing].slice(0, 50),
      missingCount: missing.size,
      linkCount,
      warnings,
      outline: ordered.slice(0, 200).map(p => ({ title: p.title, depth: depthOf(p) })),
    },
  };
}

/**
 * Runs restore jobs, one at a time.
 * deps: post(pathname, body) -> json, uploadAttachment({ name, contentType, buffer }) -> url,
 *       importFile({ name, contentType, text, collectionId, parentDocumentId, publish }) -> document,
 *       sleep(ms), delayMs.
 */
function createRestoreManager(deps) {
  const jobs = new Map();
  let running = null;

  function logLine(job, line) {
    const entry = `[${new Date().toLocaleTimeString()}] ${line}`;
    job.log.push(entry);
    if (job.log.length > MAX_LOG_LINES) job.log.splice(0, job.log.length - MAX_LOG_LINES);
  }
  function publicJob(job) {
    return {
      id: job.id, state: job.state, zipName: job.zipName, collectionId: job.collectionId,
      total: job.plan.pages.length, done: job.created.size, failed: job.failures.length,
      attachmentsUploaded: job.uploaded.size, attachmentsTotal: job.plan.attachments.size,
      linksUpdated: job.linksUpdated, rootUrl: job.rootUrl, logPath: job.logPath,
      failures: job.failures.slice(0, 100), log: job.log.slice(-80), startedAt: job.startedAt, finishedAt: job.finishedAt,
    };
  }
  async function writeLog(job) {
    if (!job.logPath) return;
    const data = {
      type: 'outline-export-studio-restore', zip: job.zipName, collectionId: job.collectionId, mode: job.mode,
      startedAt: job.startedAt, finishedAt: job.finishedAt, state: job.state, rootUrl: job.rootUrl,
      pages: job.plan.pages.map(p => ({ title: p.title, path: p.path, created: job.created.get(p.key) || null })),
      failures: job.failures,
    };
    try { await fsp.writeFile(job.logPath, JSON.stringify(data, null, 2), 'utf-8'); }
    catch (e) { logLine(job, `Could not write the log file: ${e.message}`); }
  }

  async function uploadFor(job, page) {
    for (const f of page.files) {
      if (job.uploaded.has(f) || job.failedUploads.has(f)) continue;
      const file = job.plan.files.get(f);
      try {
        const buffer = await file.async('nodebuffer');
        const url = await deps.uploadAttachment({ name: path.posix.basename(f), contentType: mimeOf(f), buffer });
        job.uploaded.set(f, url);
      } catch (e) {
        job.failedUploads.add(f);
        logLine(job, `Couldn't upload ${f}: ${e.message}`);
      }
    }
  }
  function rewriteFiles(job, page) {
    const dir = path.posix.dirname(page.path);
    return forEachRef(page, ref => {
      if (isExternal(ref)) return null;
      const target = resolveZipRef(dir, ref);
      return target && job.uploaded.has(target) ? job.uploaded.get(target) : null;
    });
  }
  async function createPage(job, page, parentDocumentId) {
    const content = rewriteFiles(job, page);
    if (page.format === 'md') {
      const res = await deps.post('/documents.create', {
        title: page.title, text: content, collectionId: job.collectionId,
        ...(parentDocumentId ? { parentDocumentId } : {}), publish: job.publish,
      });
      return res?.data;
    }
    return deps.importFile({
      name: path.posix.basename(page.path), contentType: 'text/html', text: content,
      collectionId: job.collectionId, parentDocumentId, publish: job.publish,
    });
  }
  // Points links between restored pages at the new pages, using the Markdown Outline now holds.
  async function relink(job) {
    const newUrlByKey = new Map([...job.created].map(([k, v]) => [k, v.url]));
    for (const page of job.plan.pages) {
      if (job.cancelled) return;
      const made = job.created.get(page.key);
      if (!page.links || !made || job.relinked.has(page.key)) continue;
      try {
        const info = await deps.post('/documents.info', { id: made.id });
        const text = info?.data?.text || '';
        const dir = path.posix.dirname(page.path);
        const next = text.replace(MD_REF, (whole, a, ref, c) => {
          let target = null;
          const bare = ref.replace(/^<|>$/g, '');
          const anchor = bare.includes('#') ? bare.slice(bare.indexOf('#')) : '';
          if (!isExternal(bare)) {
            const p = resolveZipRef(dir, bare);
            if (p && job.plan.pathToKey.has(p)) target = newUrlByKey.get(job.plan.pathToKey.get(p));
          } else {
            const u = outlinePageUrlId(bare, deps.outlineOrigin || '');
            if (u && job.plan.urlIdToKey.has(u)) target = newUrlByKey.get(job.plan.urlIdToKey.get(u));
          }
          return target ? `${a}${target}${anchor}${c}` : whole;
        });
        if (next !== text) {
          await deps.post('/documents.update', { id: made.id, text: next });
          job.linksUpdated++;
        }
        job.relinked.add(page.key);
        await deps.sleep(deps.delayMs);
      } catch (e) {
        logLine(job, `Couldn't update links in "${page.title}": ${e.message}`);
      }
    }
  }

  async function run(job) {
    running = job;
    job.state = 'running';
    job.failures = [];
    try {
      if (job.mode === 'page' && !job.rootId) {
        const res = await deps.post('/documents.create', {
          title: job.pageTitle,
          text: `Restored by Outline Export Studio from \`${job.zipName}\` on ${new Date().toLocaleString()}.\n`,
          collectionId: job.collectionId, publish: job.publish,
        });
        if (!res?.data?.id) throw new Error('Outline did not return the new page');
        job.rootId = res.data.id; job.rootUrl = res.data.url || null;
        logLine(job, `Created "${job.pageTitle}" to hold the restored pages.`);
      }
      for (const page of job.plan.pages) {
        if (job.cancelled) break;
        if (job.created.has(page.key)) continue;
        const parent = page.parentKey ? job.created.get(page.parentKey) : null;
        if (page.parentKey && !parent) {
          job.failures.push({ title: page.title, path: page.path, error: 'Its parent page was not restored' });
          continue;
        }
        try {
          await uploadFor(job, page);
          const doc = await createPage(job, page, parent ? parent.id : job.rootId);
          if (!doc?.id) throw new Error('Outline did not return the new page');
          job.created.set(page.key, { id: doc.id, url: doc.url || null });
          logLine(job, `Restored "${page.title}"`);
        } catch (e) {
          job.failures.push({ title: page.title, path: page.path, error: e.message });
          logLine(job, `Failed "${page.title}": ${e.message}`);
        }
        await writeLogThrottled(job);
        await deps.sleep(deps.delayMs);
      }
      if (!job.cancelled) await relink(job);
      job.state = job.cancelled ? 'cancelled' : (job.failures.length ? 'finished-with-errors' : 'finished');
      logLine(job, job.cancelled ? 'Cancelled.' : `Done: ${job.created.size} of ${job.plan.pages.length} pages restored.`);
    } catch (e) {
      job.state = 'failed';
      job.error = e.message;
      logLine(job, `Restore stopped: ${e.message}`);
    } finally {
      job.finishedAt = new Date().toISOString();
      await writeLog(job);
      running = null;
    }
  }
  let lastLogWrite = 0;
  async function writeLogThrottled(job) {
    if (Date.now() - lastLogWrite < 3000) return;
    lastLogWrite = Date.now();
    await writeLog(job);
  }

  return {
    async start({ plan, zipName, zipPath, collectionId, mode, pageTitle, publish }) {
      if (running) throw Object.assign(new Error('A restore is already running. Wait for it to finish or cancel it.'), { status: 409, expose: true });
      if (!plan.pages.length) throw Object.assign(new Error('This zip has no pages to restore.'), { status: 400, expose: true });
      const id = crypto.randomUUID();
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
      const job = {
        id, plan, zipName, collectionId, mode, pageTitle, publish, state: 'queued', cancelled: false,
        created: new Map(), uploaded: new Map(), failedUploads: new Set(), relinked: new Set(), failures: [],
        linksUpdated: 0, rootId: null, rootUrl: null, log: [], startedAt: new Date().toISOString(), finishedAt: null,
        logPath: zipPath ? `${zipPath}.restore-${stamp}.json` : null,
      };
      jobs.set(id, job);
      logLine(job, `Restoring ${plan.pages.length} pages from ${zipName}.`);
      run(job);
      return publicJob(job);
    },
    status(id) { const job = jobs.get(id); return job ? publicJob(job) : null; },
    latest() { const all = [...jobs.values()]; return all.length ? publicJob(all[all.length - 1]) : null; },
    cancel(id) {
      const job = jobs.get(id);
      if (!job) return null;
      job.cancelled = true;
      logLine(job, 'Cancelling after the current page…');
      return publicJob(job);
    },
    // Tries the pages that failed again; pages already restored are skipped.
    retry(id) {
      const job = jobs.get(id);
      if (!job) return null;
      if (running) throw Object.assign(new Error('A restore is already running.'), { status: 409, expose: true });
      if (!['finished-with-errors', 'cancelled', 'failed'].includes(job.state)) throw Object.assign(new Error('Nothing to retry.'), { status: 400, expose: true });
      job.cancelled = false; job.failedUploads.clear(); job.finishedAt = null;
      logLine(job, 'Retrying the pages that were not restored.');
      run(job);
      return publicJob(job);
    },
  };
}

module.exports = { planFromZip, createRestoreManager, urlIdOf };
