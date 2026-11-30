// Outline Exporter UI. Talks only to this server's /api; the server holds the Outline API key.
(function () {
  'use strict';

  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));
  const API = location.origin + '/api';
  const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' };
  const BATCH_PAUSE_MS = 1200;

  const state = {
    policies: {},          // collection id -> abilities
    names: {},             // collection id -> name
    selected: new Set(),
    inFlight: new Set(),   // collection ids being exported right now
    downloads: [],
    profileIds: null,
    preview: { zip: null, files: {}, current: null },
    outlineOrigin: '',
    restore: { planFor: null, jobId: null, timer: null },
  };

  // ---------- small helpers ----------
  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  function log(s) {
    const el = $('#log');
    const line = '[' + new Date().toLocaleTimeString() + '] ' + s + '\n';
    if (el) { el.textContent += line; el.scrollTop = el.scrollHeight; }
  }
  function msg(s) { const el = $('#msg'); if (el) el.textContent = s; }
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // Reads a response as JSON, or throws with the server's text message.
  async function readJson(res) {
    const text = await res.text();
    if (!res.ok) throw new Error(text || (res.status + ' ' + res.statusText));
    try { return JSON.parse(text); } catch { throw new Error('Unexpected response from server: ' + text.slice(0, 200)); }
  }
  async function postJson(path, body) {
    return readJson(await fetch(API + path, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body || {}) }));
  }
  async function getJson(path) { return readJson(await fetch(API + path)); }

  const isNative = id => state.policies[id]?.export === true;

  // ---------- connection ----------
  async function loadConfig() {
    try {
      const c = await getJson('/config');
      const ver = c.version ? 'v' + c.version : '';
      $('#appVersion').textContent = ver;
      document.title = 'Outline Export Studio' + (ver ? ' ' + ver : '');
      $('#connBase').textContent = c.base || '(not set)';
      try { state.outlineOrigin = new URL(c.base).origin; } catch { state.outlineOrigin = ''; }
      $('#connKey').textContent = c.hasToken ? 'Set on the server' : 'Not set: exports will fail until OUTLINE_API_KEY is set';
      if (c.defaultLayout && $('#layout').querySelector(`option[value="${c.defaultLayout}"]`)) $('#layout').value = c.defaultLayout;
      if (c.exportBase) $('#outDir').placeholder = 'Leave blank to use ' + c.exportBase;
      log('UI loaded' + (ver ? ' (' + ver + ')' : '') + '.');
    } catch (e) {
      log('Could not read server settings: ' + e.message);
    }
  }
  async function checkConnection() {
    const dot = $('#connDot'), status = $('#connStatus');
    dot.className = 'dot wait'; status.textContent = 'Checking…';
    try {
      const j = await getJson('/health');
      dot.className = 'dot ok';
      status.textContent = 'Connected as ' + (j.user || 'unknown user');
      log('Connection OK: ' + (j.user || 'unknown user') + ' at ' + j.base);
    } catch (e) {
      dot.className = 'dot err';
      status.textContent = 'Failed: check the address and API key the server was started with';
      log('Connection failed: ' + e.message);
    }
  }
  async function testFolder() {
    try {
      const j = await postJson('/fs.test', { outDir: $('#outDir').value.trim() });
      log('Folder OK: ' + j.outDir);
    } catch (e) { log('Folder test failed: ' + e.message); }
  }

  // ---------- collections ----------
  function setStatus(id, s) {
    const el = document.querySelector(`[data-status="${CSS.escape(id)}"]`);
    if (el) { el.textContent = s; el.className = 'status s-' + s.split(' ')[0]; }
  }
  function updateExportButtons() {
    $('#btnExport').disabled = state.selected.size === 0;
    const all = $$('#rows .chk');
    const box = $('#checkAll');
    box.checked = all.length > 0 && all.every(c => c.checked);
    box.indeterminate = !box.checked && all.some(c => c.checked);
  }
  function rowHtml(c) {
    const native = isNative(c.id);
    const id = escapeHtml(c.id);
    const method = native
      ? '<span class="badge native" title="Outline builds the zip">Native</span>'
      : '<span class="badge fallback" title="The exporter builds the zip page by page">Fallback</span>';
    return '<tr>'
      + `<td><input type="checkbox" class="chk" data-id="${id}" aria-label="Select ${escapeHtml(c.name)}"></td>`
      + `<td>${escapeHtml(c.name)}</td>`
      + `<td>${method}</td>`
      + `<td><span class="status" data-status="${id}">ready</span></td>`
      + `<td><button type="button" data-act="export" data-id="${id}">Export</button> `
      + `<a id="dl-${id}" class="mono" hidden target="_blank" rel="noopener">Download</a></td>`
      + '</tr>';
  }
  async function loadCollections() {
    const btn = $('#btnLoad');
    btn.disabled = true;
    msg('Loading…');
    try {
      state.selected.clear(); state.policies = {}; state.names = {};
      const all = [];
      let offset = 0, more = true;
      const limit = 100;
      while (more) {
        const body = { limit, offset };
        const q = $('#query').value.trim();
        if (q) body.query = q;
        const j = await postJson('/collections.list', body);
        (j.policies || []).forEach(p => { state.policies[p.id] = p.abilities || {}; });
        (j.data || []).forEach(c => { state.names[c.id] = c.name; });
        all.push(...(j.data || []));
        more = Boolean(j.pagination?.more);
        offset += limit;
      }
      $('#rows').innerHTML = all.length ? all.map(rowHtml).join('') : '<tr><td colspan="5" class="hint">No collections found.</td></tr>';
      if (state.profileIds) {
        $$('#rows .chk').forEach(chk => { if (state.profileIds.has(chk.dataset.id)) { chk.checked = true; state.selected.add(chk.dataset.id); } });
      }
      updateExportButtons();
      updateJsonNote();
      fillRestoreCollections(all);
      msg('Loaded ' + all.length + ' collections.');
      log('Loaded ' + all.length + ' collections.');
    } catch (e) {
      msg('Error. See the log.');
      log('Loading collections failed: ' + e.message);
    } finally {
      btn.disabled = false;
    }
  }

  function exportOptions() {
    return {
      format: $('#format').value || 'outline-markdown',
      layout: $('#layout').value || 'nested',
      serverSave: $('#modeServer').checked,
      outDir: $('#outDir').value.trim(),
      timestamped: $('#timestamped').checked,
      runLabel: $('#runLabel').value.trim(),
    };
  }
  function revealDownload(id, url, revoke) {
    const a = document.getElementById('dl-' + id);
    if (!a) return;
    a.href = url; a.hidden = false;
    if (revoke) a.addEventListener('click', () => setTimeout(() => URL.revokeObjectURL(url), 30000), { once: true });
  }

  async function exportOne(id) {
    if (state.inFlight.has(id)) { log('Already exporting ' + (state.names[id] || id) + '; skipped.'); return; }
    state.inFlight.add(id);
    const rowBtn = document.querySelector(`button[data-act="export"][data-id="${CSS.escape(id)}"]`);
    if (rowBtn) rowBtn.disabled = true;
    const o = exportOptions();
    const name = state.names[id] || '';
    let native = isNative(id);
    // Fallback exports can't produce JSON; they write Markdown instead.
    const fallbackFormat = o.format === 'json' ? 'outline-markdown' : o.format;
    setStatus(id, native ? 'exporting' : 'building');
    try {
      if (o.serverSave) {
        const common = { id, outDir: o.outDir, timestamped: o.timestamped, runLabel: o.runLabel, collectionName: name };
        const j = native
          ? await postJson('/export.native.save3', { ...common, format: o.format })
          : await postJson('/export.fallback.save3', { ...common, format: fallbackFormat, layout: o.layout });
        setStatus(id, 'complete');
        log(`Saved ${name} (${native ? 'native' : 'fallback, ' + o.layout}) to ${j.path}`);
        await refreshDownloads();
        return;
      }

      if (native) {
        // Outline's own Markdown export is what its importer reads, so it stands in for "Outline re-import".
        const nativeFormat = o.format === 'outline-import' ? 'outline-markdown' : o.format;
        const ex = await fetch(API + '/collections.export', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ id, format: nativeFormat }) });
        if (ex.status === 403) {
          log(`Outline refused a native export of ${name}; using fallback.`);
          native = false;
        } else {
          const exJson = await readJson(ex);
          const op = exJson.data?.fileOperation?.id;
          if (!op) throw new Error('Outline did not return an export job');
          let jobState = 'creating';
          while (!['complete', 'error', 'expired'].includes(jobState)) {
            await sleep(1500);
            const info = await postJson('/fileOperations.info', { id: op });
            jobState = info.data?.state || 'creating';
            setStatus(id, jobState);
          }
          if (jobState !== 'complete') throw new Error('Native export ended in state ' + jobState);
          const red = await postJson('/file.redirect', { id: op });
          revealDownload(id, red.url, false);
          setStatus(id, 'complete');
          log(`Native export of ${name} ready: use the Download link.`);
          return;
        }
      }
      setStatus(id, 'building');
      const fb = await fetch(API + '/export.fallback', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ id, format: fallbackFormat, layout: o.layout }) });
      if (!fb.ok) throw new Error(await fb.text());
      const blob = await fb.blob();
      revealDownload(id, URL.createObjectURL(blob), true);
      setStatus(id, 'complete');
      log(`Fallback export of ${name} (${o.layout}) ready: use the Download link.`);
    } catch (e) {
      setStatus(id, 'error');
      log(`Export of ${name || id} failed: ${e.message}`);
    } finally {
      state.inFlight.delete(id);
      if (rowBtn) rowBtn.disabled = false;
    }
  }
  async function exportSelected() {
    const ids = Array.from(state.selected);
    const btn = $('#btnExport');
    btn.disabled = true;
    try {
      for (let i = 0; i < ids.length; i++) {
        await exportOne(ids[i]);
        if (i < ids.length - 1) await sleep(BATCH_PAUSE_MS);
      }
      msg('Finished ' + ids.length + ' export(s).');
    } finally {
      updateExportButtons();
    }
  }
  function updateJsonNote() {
    const anyFallback = Object.keys(state.names).some(id => !isNative(id));
    const fmt = $('#format').value;
    $('#jsonNote').hidden = !(fmt === 'json' && (anyFallback || Object.keys(state.names).length === 0));
    // Outline re-import zips always use the nested layout the importer reads.
    const forImport = fmt === 'outline-import';
    $('#importNote').hidden = !forImport;
    $('#layout').disabled = forImport;
    if (forImport) $('#layout').value = 'nested';
  }

  // ---------- downloads ----------
  async function refreshDownloads() {
    try {
      const root = $('#outDir').value.trim();
      const j = await postJson('/files.list2', root ? { dir: root } : {});
      const files = (j.files || []).slice().sort((a, b) => (b.created || b.mtime || 0) - (a.created || a.mtime || 0));
      state.downloads = files.map(f => ({
        name: f.fileName, path: f.path, size: f.size,
        url: API + '/files.serve?p=' + encodeURIComponent(f.path),
        when: f.created || f.birthtime || f.mtime,
      }));
      renderDownloads();
    } catch (e) {
      log('Listing saved zips failed: ' + e.message);
    }
  }
  function renderDownloads() {
    $('#dlCount').textContent = String(state.downloads.length);
    fillRestoreZips();
    const tbody = $('#dlRows');
    if (!state.downloads.length) { tbody.innerHTML = '<tr><td colspan="4" class="hint">No zips yet.</td></tr>'; return; }
    tbody.innerHTML = state.downloads.map((d, i) => `<tr>
        <td class="mono">${escapeHtml(d.name)}<div class="hint">${escapeHtml(d.path)}</div></td>
        <td>${(d.size / 1024 / 1024).toFixed(2)} MB</td>
        <td>${d.when ? escapeHtml(new Date(d.when).toLocaleString()) : ''}</td>
        <td><a href="${escapeHtml(d.url)}" target="_blank" rel="noopener">Download</a>
          <button type="button" data-act="preview" data-index="${i}">Preview</button>
          <button type="button" data-act="restore" data-index="${i}">Restore</button></td>
      </tr>`).join('');
  }

  // ---------- preview ----------
  const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon' };
  const isDocPath = p => /\.(md|html?)$/i.test(p) && !/(^|\/)_attachments\//.test(p) && !/(^|\/)__MACOSX\//.test(p);

  async function previewZip(index) {
    const d = state.downloads[index];
    if (!d) return;
    showPane('preview');
    $('#previewLabel').textContent = 'Loading ' + d.name + '…';
    $('#tree').innerHTML = '';
    $('#viewer').innerHTML = '<em class="hint">Choose a page on the left.</em>';
    try {
      if (typeof JSZip === 'undefined') throw new Error('The zip reader did not load (/vendor/jszip.min.js). Run npm install and restart the server.');
      const res = await fetch(d.url);
      if (!res.ok) throw new Error(await res.text());
      const zip = await JSZip.loadAsync(await res.blob());
      const files = {};
      zip.forEach((p, f) => { if (!f.dir) files[p] = f; });
      state.preview = { zip, files, current: null };
      const docs = Object.keys(files).filter(isDocPath);
      const structurePath = Object.keys(files).find(p => /(^|\/)_structure\.json$/.test(p) && p.split('/').length <= 2);
      let structure = null;
      if (structurePath) {
        try { structure = JSON.parse(await files[structurePath].async('string')); } catch { structure = null; }
      }
      $('#tree').innerHTML = structure && Array.isArray(structure.documents)
        ? treeFromStructure(structure.documents, docs)
        : treeFromPaths(docs);
      $('#previewLabel').textContent = d.name + ': ' + docs.length + ' page(s)' + (structure ? ', in Outline order' : '');
    } catch (e) {
      $('#previewLabel').textContent = 'Could not open ' + d.name;
      log('Preview failed: ' + e.message);
    }
  }
  function linkHtml(path, label) {
    return `<a href="#" data-doc="${escapeHtml(path)}" title="${escapeHtml(path)}">${escapeHtml(label)}</a>`;
  }
  // Nested list in Outline's sidebar order, from the exporter's _structure.json.
  function treeFromStructure(documents, docs) {
    const present = new Set(docs);
    const byParent = new Map();
    const listed = new Set();
    for (const doc of documents) {
      if (!doc || !present.has(doc.path)) continue;
      listed.add(doc.path);
      const key = doc.parentId || '';
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(doc);
    }
    const ids = new Set(documents.map(x => x && x.id));
    // Pages whose parent isn't in the zip are shown at the top level.
    for (const [key, list] of Array.from(byParent.entries())) {
      if (key && !ids.has(key)) { byParent.delete(key); byParent.set('', (byParent.get('') || []).concat(list)); }
    }
    const render = key => {
      const list = byParent.get(key);
      if (!list || !list.length) return '';
      return '<ul>' + list.map(doc => '<li>' + linkHtml(doc.path, doc.title || doc.path) + render(doc.id) + '</li>').join('') + '</ul>';
    };
    let html = render('');
    const extra = docs.filter(p => !listed.has(p)).sort();
    if (extra.length) html += '<span class="folder">Other pages</span><ul>' + extra.map(p => '<li>' + linkHtml(p, labelFromPath(p)) + '</li>').join('') + '</ul>';
    return html || '<p class="hint">No pages found in this zip.</p>';
  }
  // Folder tree from file paths, for zips without _structure.json (e.g. Outline's native export).
  function treeFromPaths(docs) {
    const root = { folders: new Map(), files: [] };
    for (const p of docs.sort()) {
      const parts = p.split('/');
      const file = parts.pop();
      let node = root;
      for (const part of parts) {
        if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), files: [] });
        node = node.folders.get(part);
      }
      node.files.push({ path: p, label: labelFromPath(file) });
    }
    // Skip a single top-level folder (the collection folder).
    let start = root;
    while (start.files.length === 0 && start.folders.size === 1) start = start.folders.values().next().value;
    const render = node => {
      const items = [];
      for (const f of node.files) {
        const sub = node.folders.get(f.label) || node.folders.get(f.path.split('/').pop().replace(/\.(md|html?)$/i, ''));
        items.push('<li>' + linkHtml(f.path, f.label) + (sub ? render(sub) : '') + '</li>');
      }
      const paired = new Set(node.files.map(f => f.path.split('/').pop().replace(/\.(md|html?)$/i, '')));
      for (const [name, sub] of node.folders) {
        if (paired.has(name)) continue;
        items.push('<li><span class="folder">' + escapeHtml(name) + '</span>' + render(sub) + '</li>');
      }
      return items.length ? '<ul>' + items.join('') + '</ul>' : '';
    };
    return render(start) || '<p class="hint">No pages found in this zip.</p>';
  }
  function labelFromPath(p) {
    return decodeURIComponentSafe(p.split('/').pop().replace(/\.(md|html?)$/i, '')).replace(/[-_]+/g, ' ');
  }
  function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }
  function resolveZipPath(src, baseDir) {
    const clean = decodeURIComponentSafe(src.split('#')[0].split('?')[0]).replace(/^\.\//, '');
    const joined = (baseDir ? baseDir + '/' : '') + clean;
    return joined.split('/').filter(seg => seg && seg !== '.').reduce((acc, seg) => { if (seg === '..') acc.pop(); else acc.push(seg); return acc; }, []).join('/');
  }
  // Images become data: URLs so they load inside the sandboxed (opaque-origin) frame.
  async function inlineImages(doc, baseDir) {
    for (const img of Array.from(doc.querySelectorAll('img[src]'))) {
      const src = img.getAttribute('src') || '';
      if (!src || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) continue;
      const f = state.preview.files[resolveZipPath(src, baseDir)];
      if (!f) continue;
      const ext = (f.name.split('.').pop() || '').toLowerCase();
      const mime = MIME[ext];
      if (!mime) continue;
      img.setAttribute('src', 'data:' + mime + ';base64,' + await f.async('base64'));
    }
  }
  const PREVIEW_CSS = 'body{font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;max-width:840px;margin:24px auto;padding:0 20px;color:#1a1a1a;background:#fff}'
    + 'img{max-width:100%}pre{background:#f4f4f5;padding:12px;border-radius:6px;overflow:auto}code{background:#f4f4f5;padding:2px 4px;border-radius:4px}'
    + 'table{border-collapse:collapse}th,td{border:1px solid #ddd;padding:6px 10px}blockquote{border-left:4px solid #ddd;margin:0;padding:0 16px;color:#555}';
  async function openDoc(p) {
    const f = state.preview.files[p];
    if (!f) return;
    $$('#tree a[aria-current]').forEach(a => a.removeAttribute('aria-current'));
    const link = document.querySelector(`#tree a[data-doc="${CSS.escape(p)}"]`);
    if (link) link.setAttribute('aria-current', 'page');
    const raw = await f.async('string');
    let doc;
    if (/\.html?$/i.test(p)) {
      doc = new DOMParser().parseFromString(raw, 'text/html');
    } else {
      const md = raw.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
      const body = (window.marked && typeof window.marked.parse === 'function')
        ? window.marked.parse(md)
        : '<pre>' + escapeHtml(md) + '</pre>';
      doc = new DOMParser().parseFromString('<!doctype html><html><head><meta charset="utf-8"><title></title></head><body>' + body + '</body></html>', 'text/html');
      doc.title = labelFromPath(p);
    }
    // Scripts can't run in the sandboxed frame anyway; removing them keeps the markup honest.
    doc.querySelectorAll('script').forEach(s => s.remove());
    await inlineImages(doc, p.split('/').slice(0, -1).join('/'));
    const style = doc.createElement('style');
    style.textContent = PREVIEW_CSS;
    doc.head.prepend(style);
    const base = doc.createElement('base');
    base.setAttribute('target', '_blank');
    doc.head.prepend(base);

    const frame = document.createElement('iframe');
    // No allow-scripts and no allow-same-origin: exported content can't run code or reach this server's API.
    frame.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = 'Preview of ' + labelFromPath(p);
    frame.srcdoc = '<!doctype html>' + doc.documentElement.outerHTML;
    const viewer = $('#viewer');
    viewer.innerHTML = '';
    viewer.appendChild(frame);
    state.preview.current = p;
  }

  // ---------- restore ----------
  function fillRestoreZips() {
    const sel = $('#restoreZip');
    const current = sel.value;
    sel.innerHTML = state.downloads.length
      ? state.downloads.map(d => `<option value="${escapeHtml(d.path)}">${escapeHtml(d.name)} (${escapeHtml(d.when ? new Date(d.when).toLocaleString() : '')})</option>`).join('')
      : '<option value="">No zips yet</option>';
    if (current && state.downloads.some(d => d.path === current)) sel.value = current;
  }
  function fillRestoreCollections(all) {
    const sel = $('#restoreCollection');
    const current = sel.value;
    if (!all.length) { sel.innerHTML = '<option value="">No collections</option>'; return; }
    sel.innerHTML = '<option value="">Choose a collection…</option>' + all.map(c => {
      const ro = state.policies[c.id] && state.policies[c.id].createDocument === false;
      return `<option value="${escapeHtml(c.id)}"${ro ? ' disabled' : ''}>${escapeHtml(c.name)}${ro ? ' (no permission to add pages)' : ''}</option>`;
    }).join('');
    if (current) sel.value = current;
  }
  function restoreOptionsChanged() {
    state.restore.planFor = null;
    $('#btnRestoreStart').disabled = true;
  }
  async function checkRestore() {
    const zipPath = $('#restoreZip').value;
    if (!zipPath) { $('#restoreStatus').textContent = 'Choose a zip first.'; return; }
    $('#restoreStatus').textContent = 'Reading the backup…';
    $('#btnRestoreCheck').disabled = true;
    try {
      const plan = await postJson('/restore.plan', { path: zipPath });
      state.restore.planFor = zipPath;
      renderPlan(plan);
      $('#restoreStatus').textContent = plan.pageCount ? 'Ready. Nothing has been changed in Outline yet.' : 'This zip has no pages to restore.';
      $('#btnRestoreStart').disabled = !plan.pageCount;
      if (!$('#restorePageTitle').value) $('#restorePageTitle').placeholder = 'Restored from ' + (zipPath.split(/[\\/]/).pop() || '').replace(/\.zip$/i, '') + ' (' + new Date().toLocaleDateString() + ')';
    } catch (e) {
      $('#restoreStatus').textContent = 'Could not read the backup.';
      $('#restoreSummary').innerHTML = `<p class="fail">${escapeHtml(e.message)}</p>`;
      log('Checking backup failed: ' + e.message);
    } finally {
      $('#btnRestoreCheck').disabled = false;
    }
  }
  function renderPlan(plan) {
    const outline = (plan.outline || []).map(p => `<li style="padding-left:${Math.min(p.depth, 8) * 16}px">${escapeHtml(p.title)}</li>`).join('');
    const more = plan.pageCount > (plan.outline || []).length ? `<li class="hint">…and ${plan.pageCount - plan.outline.length} more</li>` : '';
    const warnings = (plan.warnings || []).map(w => `<li class="warn">${escapeHtml(w)}</li>`).join('');
    const missing = plan.missingCount ? `<p class="warn">${plan.missingCount} image(s) or file(s) the pages refer to are not in the zip; those references stay as they are.</p>` : '';
    $('#restoreSummary').innerHTML = `
      <div class="counts">
        <div><b>${plan.pageCount}</b>pages</div>
        <div><b>${plan.attachmentCount}</b>images and files</div>
        <div><b>${plan.linkCount}</b>links between pages</div>
      </div>
      <p class="hint">Read from ${escapeHtml(plan.source)}: ${plan.markdownPages} Markdown, ${plan.htmlPages} HTML page(s).</p>
      ${missing}${warnings ? `<ul>${warnings}</ul>` : ''}
      <ul class="outline" aria-label="Pages to restore">${outline}${more}</ul>`;
  }
  async function startRestore() {
    const zipPath = $('#restoreZip').value;
    const collectionId = $('#restoreCollection').value;
    if (!zipPath || state.restore.planFor !== zipPath) { $('#restoreStatus').textContent = 'Check the backup first.'; return; }
    if (!collectionId) { $('#restoreStatus').textContent = 'Choose the collection to restore into.'; return; }
    const mode = $('#restoreModeRoot').checked ? 'root' : 'page';
    const collection = $('#restoreCollection').selectedOptions[0]?.textContent || 'the collection';
    const where = mode === 'page' ? 'under a new page in' : 'at the top of';
    if (!confirm(`Create the pages from this backup ${where} "${collection}"?\n\nRestoring the same backup twice creates the pages twice.`)) return;
    try {
      const j = await postJson('/restore.start', {
        path: zipPath, collectionId, mode,
        pageTitle: $('#restorePageTitle').value.trim(),
        publish: $('#restorePublish').checked,
      });
      log('Restore started: ' + (zipPath.split(/[\\/]/).pop() || zipPath));
      watchRestore(j.job);
    } catch (e) {
      $('#restoreStatus').textContent = 'Restore did not start.';
      log('Restore failed to start: ' + e.message);
      alert(e.message);
    }
  }
  function renderJob(job) {
    const busy = job.state === 'running' || job.state === 'queued';
    $('#restoreProgress').hidden = false;
    $('#restoreProgress').value = job.total ? Math.round(((job.done + job.failed) / job.total) * 100) : 0;
    $('#btnRestoreStart').disabled = busy || state.restore.planFor === null;
    $('#btnRestoreCheck').disabled = busy;
    $('#btnRestoreCancel').hidden = !busy;
    $('#btnRestoreRetry').hidden = busy || !(job.failed > 0 || job.state === 'cancelled' || job.state === 'failed');
    const words = { queued: 'Starting…', running: 'Restoring…', finished: 'Finished.', 'finished-with-errors': 'Finished with errors.', cancelled: 'Cancelled.', failed: 'Stopped.' };
    $('#restoreStatus').textContent = `${words[job.state] || job.state} ${job.done} of ${job.total} pages, ${job.attachmentsUploaded} of ${job.attachmentsTotal} files${job.failed ? `, ${job.failed} failed` : ''}.`;
    const logEl = $('#restoreLog');
    logEl.hidden = false;
    logEl.textContent = (job.log || []).join('\n');
    logEl.scrollTop = logEl.scrollHeight;
    if (!busy) {
      const link = job.rootUrl && state.outlineOrigin ? `<p><a href="${escapeHtml(state.outlineOrigin + job.rootUrl)}" target="_blank" rel="noopener">Open the restored pages in Outline</a></p>` : '';
      const fails = (job.failures || []).map(f => `<li class="fail">${escapeHtml(f.title)}: ${escapeHtml(f.error)}</li>`).join('');
      const logNote = job.logPath ? `<p class="hint">A record of this restore was saved to <span class="mono">${escapeHtml(job.logPath)}</span>.</p>` : '';
      $('#restoreSummary').innerHTML = `${link}${job.linksUpdated ? `<p class="hint">Links updated in ${job.linksUpdated} page(s).</p>` : ''}${fails ? `<ul>${fails}</ul>` : ''}${logNote}`;
    }
  }
  function watchRestore(job) {
    state.restore.jobId = job.id;
    clearTimeout(state.restore.timer);
    renderJob(job);
    if (job.state !== 'running' && job.state !== 'queued') return;
    state.restore.timer = setTimeout(async () => {
      try {
        const j = await getJson('/restore.status?id=' + encodeURIComponent(job.id));
        if (j.job) watchRestore(j.job);
      } catch (e) {
        log('Checking restore progress failed: ' + e.message);
        state.restore.timer = setTimeout(() => watchRestore(job), 5000);
      }
    }, 1500);
  }
  async function cancelRestore() {
    if (!state.restore.jobId) return;
    try { const j = await postJson('/restore.cancel', { id: state.restore.jobId }); renderJob(j.job); }
    catch (e) { log('Cancel failed: ' + e.message); }
  }
  async function retryRestore() {
    if (!state.restore.jobId) return;
    try { const j = await postJson('/restore.retry', { id: state.restore.jobId }); watchRestore(j.job); }
    catch (e) { log('Retry failed: ' + e.message); alert(e.message); }
  }
  async function resumeRestoreView() {
    try {
      const j = await getJson('/restore.status');
      if (j.job) watchRestore(j.job);
    } catch { /* no restore yet */ }
  }

  // ---------- tabs ----------
  const PANES = ['downloads', 'preview', 'restore', 'docs', 'profile'];
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  function showPane(name, focusTab) {
    for (const p of PANES) {
      const on = p === name;
      const tab = document.getElementById('tab' + cap(p));
      const pane = document.getElementById('pane' + cap(p));
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      pane.hidden = !on;
      if (on && focusTab) tab.focus();
    }
    if (name === 'docs') loadDocs();
    if (name === 'downloads') refreshDownloads();
  }
  function onTabKey(e) {
    const i = PANES.findIndex(p => document.getElementById('tab' + cap(p)) === e.currentTarget);
    let next = null;
    if (e.key === 'ArrowRight') next = (i + 1) % PANES.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + PANES.length) % PANES.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = PANES.length - 1;
    if (next === null) return;
    e.preventDefault();
    showPane(PANES[next], true);
  }

  // ---------- docs + profiles ----------
  async function loadDocs() {
    try {
      const r = await fetch('/home');
      $('#docsBox').innerHTML = await r.text();
    } catch (e) { log('Loading docs failed: ' + e.message); }
  }
  function profileBuild() {
    const o = exportOptions();
    const ids = $$('#rows .chk:checked').map(c => c.dataset.id);
    const profile = {
      createdAt: new Date().toISOString(),
      format: o.format, layout: o.layout, serverSave: o.serverSave,
      outDir: o.outDir, timestamped: o.timestamped, runLabel: o.runLabel,
      ids, names: ids.map(id => state.names[id] || ''),
    };
    $('#profileJson').value = JSON.stringify(profile, null, 2);
  }
  async function profileSave() {
    const text = $('#profileJson').value.trim();
    if (!text) { alert('Build or paste a profile first.'); return; }
    let profile;
    try { profile = JSON.parse(text); } catch (e) { alert('The profile is not valid JSON: ' + e.message); return; }
    try {
      const j = await postJson('/profile', { profile });
      log('Profile saved to ' + j.path);
    } catch (e) { log('Saving profile failed: ' + e.message); }
  }
  async function profileLoad() {
    let p;
    try {
      const j = await getJson('/profile');
      if (!j.profile) { alert('No saved profile found.'); return; }
      p = j.profile;
    } catch (e) { log('Loading profile failed: ' + e.message); return; }
    $('#profileJson').value = JSON.stringify(p, null, 2);
    if (typeof p.outDir === 'string') $('#outDir').value = p.outDir;
    if (typeof p.timestamped === 'boolean') $('#timestamped').checked = p.timestamped;
    $('#runLabel').value = typeof p.runLabel === 'string' ? p.runLabel : '';
    if (p.format && $('#format').querySelector(`option[value="${CSS.escape(p.format)}"]`)) $('#format').value = p.format;
    if (p.layout && $('#layout').querySelector(`option[value="${CSS.escape(p.layout)}"]`)) $('#layout').value = p.layout;
    $('#modeServer').checked = p.serverSave !== false;
    $('#modeBrowser').checked = p.serverSave === false;
    syncSaveMode();
    updateJsonNote();
    state.profileIds = new Set(Array.isArray(p.ids) ? p.ids : []);
    const rows = $$('#rows .chk');
    if (rows.length) {
      state.selected.clear();
      rows.forEach(chk => { chk.checked = state.profileIds.has(chk.dataset.id); if (chk.checked) state.selected.add(chk.dataset.id); });
      updateExportButtons();
      log('Profile applied.');
    } else {
      log('Profile applied. Click Load collections to select its collections.');
    }
  }
  function syncSaveMode() {
    $('#serverSavePanel').style.display = $('#modeServer').checked ? 'grid' : 'none';
  }

  // ---------- wiring (once) ----------
  window.addEventListener('error', e => log('Script error: ' + e.message));
  window.addEventListener('unhandledrejection', e => log('Unexpected error: ' + (e.reason && e.reason.message || e.reason)));

  document.addEventListener('DOMContentLoaded', () => {
    $('#btnHealth').addEventListener('click', checkConnection);
    $('#btnTestFs').addEventListener('click', testFolder);
    $('#btnLoad').addEventListener('click', loadCollections);
    $('#btnExport').addEventListener('click', exportSelected);
    $('#format').addEventListener('change', updateJsonNote);
    $('#modeServer').addEventListener('change', syncSaveMode);
    $('#modeBrowser').addEventListener('change', syncSaveMode);
    $('#query').addEventListener('keydown', e => { if (e.key === 'Enter') loadCollections(); });

    // Delegated on elements that stay on the page, so reloading collections never adds handlers.
    $('#rows').addEventListener('click', e => {
      const btn = e.target.closest('button[data-act="export"]');
      if (btn) exportOne(btn.dataset.id);
    });
    $('#rows').addEventListener('change', e => {
      const chk = e.target.closest('.chk');
      if (!chk) return;
      if (chk.checked) state.selected.add(chk.dataset.id); else state.selected.delete(chk.dataset.id);
      updateExportButtons();
    });
    $('#checkAll').addEventListener('change', e => {
      state.selected.clear();
      $$('#rows .chk').forEach(chk => { chk.checked = e.target.checked; if (chk.checked) state.selected.add(chk.dataset.id); });
      updateExportButtons();
    });

    for (const p of PANES) {
      const tab = document.getElementById('tab' + cap(p));
      tab.addEventListener('click', () => showPane(p));
      tab.addEventListener('keydown', onTabKey);
    }
    $('#btnRefreshDownloads').addEventListener('click', refreshDownloads);
    $('#dlRows').addEventListener('click', e => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const d = state.downloads[Number(btn.dataset.index)];
      if (btn.dataset.act === 'preview') previewZip(Number(btn.dataset.index));
      if (btn.dataset.act === 'restore' && d) {
        $('#restoreZip').value = d.path;
        restoreOptionsChanged();
        showPane('restore');
        checkRestore();
      }
    });
    $('#restoreZip').addEventListener('change', restoreOptionsChanged);
    $('#btnRestoreCheck').addEventListener('click', checkRestore);
    $('#btnRestoreStart').addEventListener('click', startRestore);
    $('#btnRestoreCancel').addEventListener('click', cancelRestore);
    $('#btnRestoreRetry').addEventListener('click', retryRestore);
    const syncMode = () => { $('#restorePageTitleRow').hidden = $('#restoreModeRoot').checked; };
    $('#restoreModePage').addEventListener('change', syncMode);
    $('#restoreModeRoot').addEventListener('change', syncMode);
    $('#tree').addEventListener('click', e => {
      const a = e.target.closest('a[data-doc]');
      if (!a) return;
      e.preventDefault();
      openDoc(a.dataset.doc).catch(err => log('Opening page failed: ' + err.message));
    });

    $('#btnLoadDocs').addEventListener('click', loadDocs);
    $('#btnProfileBuild').addEventListener('click', profileBuild);
    $('#btnProfileSave').addEventListener('click', profileSave);
    $('#btnProfileLoad').addEventListener('click', profileLoad);

    syncSaveMode();
    updateJsonNote();
    loadConfig().then(checkConnection);
    refreshDownloads();
    resumeRestoreView();
  });
})();
