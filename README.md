# Outline Export Studio

Back up [Outline](https://www.getoutline.com/) collections to zip files on your own machine, and
browse, reorganize and edit those backups offline.

It works with an ordinary Outline account and API key. Outline only lets admins and collection
managers use its own export, so for everyone else the exporter builds the zip itself, page by page,
and keeps your folders and sub-pages as they are in Outline.

> Independent project, not affiliated with or endorsed by Outline / General Outline, Inc.

**Version:** 1.1.0 (see [Versioning](#versioning) and the [changelog](#changelog))

## What's included

| Part | What it does |
|---|---|
| **Exporter** (`server.js`, `lib/`, `public/`) | A small local web app. Lists your collections, exports them as Markdown, HTML or JSON zips (or a zip Outline can import again), saves them to a folder or downloads them, and restores backups into Outline. |
| **Backup Viewer** (`tools/Outline-Backup-Viewer.html`) | A single HTML file you open in your browser. Reads the exported zips directly and shows them like Outline: sidebar, search, page tree. Lets you rearrange, hide and edit pages, and export a tidied copy. Nothing is uploaded. |
| **Zip fixer** (`tools/Fix-OutlineZips.ps1`) | A PowerShell script that shortens names inside zips so Windows can extract them without "path too long" errors. |
| **Launcher** (`Run-OutlineExporter.ps1`) | Installs dependencies, starts the exporter and opens it in your browser (Windows). |

## Requirements

- [Node.js](https://nodejs.org/) 20 or later (18 still works, but is out of support).
- An Outline API key: in Outline, open **Settings → API** and create one. The exporter can only
  see what your account can see.
- For the viewer: Microsoft Edge or Google Chrome. Other browsers can browse backups but can't save
  changes to disk (see [Browser support](#browser-support)).

## Quick start (Windows)

1. Download this repository (**Code → Download ZIP**) and extract it, e.g. to `C:\OutlineExportStudio`,
   or clone it:
   ```powershell
   git clone https://github.com/egarlepp/outlineexport_studio.git C:\OutlineExportStudio
   ```
2. Open PowerShell as your normal user (no admin needed) and run:
   ```powershell
   cd C:\OutlineExportStudio
   $env:OUTLINE_API_KEY = "<your Outline API key>"
   .\Run-OutlineExporter.ps1 -OutlineBase "https://your-team.getoutline.com/api" -ExportBase "C:\OutlineBackups" -OpenBrowser
   ```
   - Use your own Outline address for `-OutlineBase`, ending in `/api`
     (self-hosted: `https://<your-host>/api`).
   - If `OUTLINE_API_KEY` isn't set, the launcher asks for the key without showing it.
     Never put the key in the script or commit it anywhere.
   - If PowerShell blocks the script, run it with
     `powershell -ExecutionPolicy Bypass -File .\Run-OutlineExporter.ps1 …`.
3. The exporter opens at `http://localhost:8787/`. Logs go to `.\logs\`.

### macOS / Linux

```bash
npm install
OUTLINE_BASE="https://your-team.getoutline.com/api" \
OUTLINE_API_KEY="<your Outline API key>" \
EXPORT_BASE="$HOME/OutlineBackups" \
npm start
```

Then open `http://localhost:8787/`.

## Using the exporter

1. **Check the connection.** The top card shows the Outline address the server was started with,
   whether an API key is set, and who you're connected as. The page can't change these. To use a
   different address or key, restart the launcher with new values.
2. **Choose export options.**
   - **Export format:** Markdown, HTML, JSON, or **Outline re-import**. JSON is only available from
     native exports; fallback exports write Markdown instead, and the page warns you. See
     [Putting content back into Outline](#putting-content-back-into-outline) for re-import.
   - **Folder layout:** *Nested* (default) keeps Outline's page tree as folders; *Flat* puts each
     page in its own folder, as earlier exports did. See [Folder layout](#folder-layout).
   - **Save mode:** *Save to server folder* writes zips under `ExportBase`, optionally in a
     timestamped subfolder per run with a label such as `WeeklyBackup`. *Download in browser*
     gives you a download link instead.
3. **Load collections**, tick the ones you want, and click **Export selected**, or use **Export**
   on a single row. Each collection is marked:
   - **Native:** Outline builds the zip itself (needs export permission on that collection).
   - **Fallback:** the exporter fetches each page and its images and builds the zip. This is the
     usual case for non-admins.
4. **Downloads** lists the zips in your export folder, newest first. **Preview** opens one and
   shows its pages in Outline order. Use the Backup Viewer for full browsing.
5. **Profile** saves your options and selected collections to `profile.json` on the server, so a
   regular backup is: start the exporter → **Load and apply profile** → **Load collections** →
   **Export selected**.

## Putting content back into Outline

There are two ways, depending on who does it:

| | Outline re-import zip | Restore tab |
|---|---|---|
| Who | An Outline **admin** imports the zip | **Anyone** whose API key can add pages to the target collection |
| How | Export with format **Outline re-import (Markdown zip)**, then in Outline: **Settings → Import → Markdown** | **Restore** tab (or **Restore** on a Downloads row) → **Check backup** → **Restore** |
| Result | A new collection named after the original | Pages added to a collection you choose, under a new page or at the top |
| Works from | New exports in this format (Outline's own Markdown export also works) | Any backup zip in the export folder: this tool's zips (Markdown or HTML, nested or flat, old or new) and Outline's own Markdown exports |

Both keep the page tree, page order, titles, images and files, and links between pages. Neither keeps
authors, dates, comments, version history, page ids, icons or sharing settings: Outline creates new
pages owned by the person doing the import.

### Outline re-import zip
The **Outline re-import (Markdown zip)** format writes `<Collection> (Outline import).zip`, shaped for
Outline's Markdown importer:
- the top folder has the collection's real name, which becomes the new collection's name;
- pages nest as `Page.md` beside a `Page/` folder, in sidebar order (the importer keeps the zip's order);
- each page's title is in YAML front matter (`title: "…"`), and the body doesn't repeat it;
- images and files are in `attachments/`, linked relatively;
- links to other pages in the collection are relative `.md` paths, which the importer turns into links
  to the new pages.

It always uses the nested layout. Collections that use native export get Outline's own Markdown
export instead, which Outline imports as is. Importing is admin-only in Outline.

### Restore tab
Restore recreates a backup's pages through Outline's API with the key the exporter was started with.
1. Choose the zip and the collection to restore into.
2. **Check backup** reads the zip and shows the pages it found, in order, with the number of images and
   links. Nothing is sent to Outline.
3. Choose **Under a new page** (the default: everything goes under one new page, so a restore you
   don't want is removed by deleting that page) or **At the top of the collection**, and whether
   pages are published or created as drafts.
4. **Restore** creates the pages parents first, uploads each image or file once, and then points
   links between restored pages at the new pages. Progress and a log are shown as it runs; **Cancel**
   stops after the current page, and **Retry failed pages** tries again without recreating pages
   that worked.

A record of each restore (which pages were created, and any failures) is saved next to the zip as
`<zip>.restore-<date>.json`. Restoring the same backup twice creates the pages twice. Markdown pages
are created with `documents.create`; HTML pages with `documents.import`, which converts them.
Backups larger than 1 GB aren't supported, and one restore runs at a time.

## Folder layout

Fallback exports keep Outline's page tree as folders, the way Outline's own export does. A page's
sub-pages go in a folder named like the page:

```
Sales-Handbook/
  Onboarding-Guide.html
  Onboarding-Guide/
    Onboarding-Week-1.html
    Onboarding-Week-1/
      Day-1-Checklist.html
  Pricing.html
  _attachments/          images and files, stored once, linked relatively from each page
  _structure.json        page order, titles and Outline ids (below)
```

- Names are cleaned for Windows and capped at 80 characters. Pages with the same name under the
  same parent get `-2`, `-3`… suffixes instead of overwriting each other.
- Links from one page to another still point at Outline; images and attachments point at the copies
  in the zip.
- To get the earlier flat layout (`Collection/Page/Page.html`), choose **Flat** in the UI, set
  `EXPORT_LAYOUT=flat`, or send `"layout": "flat"` with an export request.

### `_structure.json`

Every fallback zip contains `<collection>/_structure.json`, which records Outline's page hierarchy
in sidebar order, so it survives even if the folders are renamed:

```json
{
  "type": "outline-exporter-structure",
  "version": 1,
  "layout": "nested",
  "collection": { "id": "…", "name": "Sales Handbook" },
  "documents": [
    { "id": "…", "title": "Onboarding Guide", "parentId": null, "path": "Sales-Handbook/Onboarding-Guide.html" },
    { "id": "…", "title": "Onboarding - Week 1", "parentId": "<Onboarding Guide's id>", "path": "…" }
  ]
}
```

Every page comes after its parent, and pages are shown in the order they're listed. Structure files
saved by the Backup Viewer use the same format and can also record:
- the zip they belong to: `"zip": { "name": "Sales-Handbook.zip", "size": 123456 }`;
- hidden pages: `"hidden": true`;
- edited pages: `"edit": { "title": "…", "html": "<!doctype html>…", "editedAt": "…" }`.

## Backup Viewer

`tools/Outline-Backup-Viewer.html` is a single, self-contained file. Copy it anywhere, for example
next to your backups, and double-click it to open it in Edge or Chrome. It doesn't need the exporter
running, an internet connection for HTML backups, or an Outline account. Your zips are read inside
the browser and are never uploaded or changed.

### Opening backups

- **Open folder** chooses a folder, such as `C:\OutlineBackups`. Every zip inside it, including
  timestamped run folders, becomes a collection in the sidebar.
- **Add zips** picks individual zip files. You can also drag zips onto the page.
- The viewer remembers the folder and the zips you added. On your next visit, click **Reopen**:
  browsers ask before a page reads your files again. Choose **Allow on every visit** to skip that.
- **Remove from viewer** on a collection's page, or the × on the Backups page, takes a collection
  out of the viewer. The zip itself isn't touched, and **Show it again** brings it back.
- Without backups loaded, it shows a short example collection that explains the features.

### Browsing

- The sidebar shows each collection's pages as a tree, in **Outline order** or **A–Z**.
- **Search** (press **/**) looks through every page's title and text across all loaded
  collections, and highlights matches in the page.
- **Previous** / **Next**, or **↑** / **↓** (also **j** / **k**), step through pages in order.
- Pages show their images and attachments from the zip. Breadcrumbs show where a page sits.
- It reads both HTML and Markdown backups, and both nested and flat layouts. Markdown pages need an
  internet connection the first time, to load the Markdown renderer. Offline, they show as plain text.

### Rebuilding or changing the page tree

New exports already carry their structure. For older zips without `_structure.json`, or to arrange
pages differently, open a collection and click **Organize pages**. Pages are listed in Outline's
sidebar order, and sub-pages always move with their page. Click a page, or Shift+click to select a
range, then:

| Action | How |
|---|---|
| Put it under the page above / move it back out | **Tab** / **Shift+Tab** |
| Put it under any page | **Move under…** (**M**), then type part of that page's name. Or drag it onto a page. |
| Put it above a page | Drop it on that page's top edge |
| Move it up or down among the pages at its level | **Alt+↑** / **Alt+↓** |
| Hide it (and its sub-pages) from the sidebar, search and Previous/Next | **Hide** (**H**). Hidden pages stay in the list, dimmed, and **Show** brings them back. |
| Nest runs like "Onboarding - Week 1" under "Onboarding Guide" | **Suggest from titles** |
| Collapse or expand a page's sub-pages in the list | The arrow beside it, or **←** / **→**; **Collapse all** for top-level pages only |
| Undo | **Ctrl+Z** or **Undo**; **Discard** returns to the last saved structure |

Changes are kept in the browser until you click **Save**, which writes
`<zip name>.structure.json` next to the zip (or asks where to save it). The zip itself is never
changed. Saved structures are found anywhere in the folder you open, including renamed copies such
as `<zip name>.structure (1).json`, and the newest one for each zip is used. If one isn't picked up,
click **Load structure file…** on the collection's page; the viewer remembers it, and Save writes
back to it.

### Editing pages

**Edit** above a page lets you change its title and text in place, with bold, italic, headings,
lists and links (**Ctrl+B**, **Ctrl+I**, **Ctrl+S** to save). Edits are stored in the collection's
structure file and in the browser, not in the zip. Edited pages show their new text in the sidebar,
search and breadcrumbs, marked "Edited". **Revert** brings back the original from the zip.

### Exporting a tidied copy

**Export zip…** on a collection's page saves a new zip, `<zip name> (organized).zip`, with:
- pages in folders as you organized them (`Page.html` beside a `Page/` folder for its sub-pages);
- your edits applied, and hidden pages left out;
- images and files in one `_attachments` folder, with links between pages and to attachments
  rewritten to match;
- a `_structure.json`, so the new zip opens in the viewer with its structure in place.

The original zip is only read. Exports larger than 4 GB aren't supported.

### Browser support

| Browser | Browse and search | Remembers folders | Saves structure files and exported zips |
|---|---|---|---|
| Edge, Chrome (desktop) | Yes | Yes | Yes, next to the zip or via a Save dialog |
| Firefox, Safari | Yes, via **Open folder** / **Add zips** | No | Downloads them instead |

Password-protected zips can't be opened.

## Fixing "path too long" on Windows

Extracting a zip with long titles or a deep page tree can go past Windows' 260-character path
limit. `tools/Fix-OutlineZips.ps1` writes fixed copies with shorter names and leaves the originals
alone:

```powershell
powershell -ExecutionPolicy Bypass -File .\tools\Fix-OutlineZips.ps1 -Source "C:\OutlineBackups" -Destination "C:\OutlineBackupsFixed"
```

- **Nested zips** keep their folder tree. Page and folder names are shortened to 40 characters,
  and a page keeps the same name as the folder holding its sub-pages.
- **Flat zips** get every page directly in the collection folder, names shortened to 60
  characters, and one shared `_attachments` folder with updated links.
- `_structure.json` is kept with its paths updated. The script warns if a fixed zip would still
  need a shorter extraction folder.

You often don't need this: the Backup Viewer reads zips without extracting them.

## Configuration

The launcher sets these for you; set them yourself when running `npm start`.

| Variable | Launcher parameter | Default | Purpose |
|---|---|---|---|
| `OUTLINE_BASE` | `-OutlineBase` | `https://app.getoutline.com/api` | Your Outline API address, ending in `/api` |
| `OUTLINE_API_KEY` | `-ApiKey` (or prompt) | none | Outline API key. Required. |
| `EXPORT_BASE` | `-ExportBase` | `./OutlineBackups` | The export folder. Every zip is saved inside it, and the page can only list, open or write files inside it. |
| `EXPORT_LAYOUT` | | `nested` | Default folder layout for fallback exports (`nested` or `flat`) |
| `PORT` | `-Port` | `8787` | Port for the web page |
| `HOST` | | `127.0.0.1` | Interface to listen on. Change only inside a container or on a trusted network. |
| `ALLOWED_HOSTS` | | | Extra host names (comma-separated) the server accepts requests for |
| `RATE_LIMIT_DELAY_MS` | `-RateDelayMs` | `600` | Pause between page requests to Outline |
| `RATE_LIMIT_MAX_RETRIES` | `-RateRetries` | `6` | Retries when Outline answers "too many requests" |
| `RATE_LIMIT_JITTER_MS` | `-RateJitterMs` | `250` | Random extra wait added to retries |
| `FALLBACK_SUFFIX` | `-FallbackSuffix` | | Text added to fallback zip names |
| `PROFILE_PATH` | | `./profile.json` | Where the saved profile is kept |
| `API_RATE_LIMIT` | | `600` | Requests per minute the local API accepts (minimum 60) |

`EXPORT_STRICT=0` and the launcher's `-AllowAnyOutDir` from earlier releases no longer have any
effect: point `EXPORT_BASE` at the folder you want instead.

## Security

The exporter holds your Outline API key and writes files, so it is locked to your machine:
- It listens on `127.0.0.1` only.
- It refuses requests addressed to any other host name, and requests from other websites, so a page
  open in your browser can't read your collections through it.
- The page loads no scripts from the internet, and the Preview tab shows exported pages in a
  sandbox where their scripts can't run.
- Every folder or file the page names (export folder, run folder, a zip to open) must be inside
  `EXPORT_BASE`; anything else is refused. `/api/files.serve` only returns `.zip` files.
- The local API is rate-limited (`API_RATE_LIMIT`), and errors show a message, never server internals.

Backups contain your Outline content. Store them like any other copy of company data.

See [SECURITY.md](SECURITY.md) to report a vulnerability.

## Docker (optional)

```dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js ./
COPY lib ./lib
COPY public ./public
ENV PORT=8787 HOST=0.0.0.0 OUTLINE_BASE=https://your-team.getoutline.com/api EXPORT_BASE=/data
EXPOSE 8787
CMD ["node","server.js"]
```

```bash
docker run -p 127.0.0.1:8787:8787 -e OUTLINE_API_KEY -v "$HOME/OutlineBackups:/data" outline-export-studio
```

`-e OUTLINE_API_KEY` without a value passes the key from your shell, so it isn't typed on the
command line. `127.0.0.1:` keeps the port off your network.

## Development

```bash
npm install
npm test
```

`npm test` starts the server against a mock Outline API and checks:
- the exported zips: nested and flat layouts, attachments, `_structure.json`, and where they're saved;
- that paths outside the export folder are refused, and errors carry no stack traces;
- the request guards and rate limiting;
- that the page's scripts are served locally;
- the Outline re-import zip and the Restore tab against a mock Outline API (page tree, uploads,
  links, Markdown and HTML backups, refused input);
- that this README's version matches `package.json`.

CI runs it on Node 20 and 22 for every pull request.

Dependencies are `express`, `express-rate-limit`, `archiver`, `marked` and `jszip`, pinned in
`package-lock.json`.
`archiver` must stay on 7.x: version 8 removed the `archiver('zip')` function the server uses, and
exports fail with `TypeError: archiver is not a function`. Dependabot is set to skip major
`archiver` updates, and the tests fail if exporting breaks. `package.json` overrides `glob` to a
patched release, because `archiver` 7 still asks for a vulnerable one.

## Versioning

`version` in `package.json` is the single source of truth. It is shown in three places:
- the **Version** line at the top of this README;
- beside the name at the top of the exporter page (read from the server at runtime);
- beside the name at the top of the Backup Viewer (its `VERSION` constant).

No file name carries a version. Every change pushed to `main` bumps the version, using
[semantic versioning](https://semver.org/):

- **patch** (1.0.**1**): fixes that change no behaviour you rely on;
- **minor** (1.**1**.0): new features or options, still compatible;
- **major** (**2**.0.0): changes that break existing exports, scripts or settings.

To release:
1. Run `npm version patch` (or `minor` / `major`). This updates `package.json`, the README line and
   the viewer, commits, and creates the `v<version>` tag. `npm run sync-version` does the copying
   alone if you change `package.json` by hand.
2. Add a `### <version>` entry to the changelog below.
3. Push the commit and the tag.

`npm test` fails if the README, the viewer and `package.json` disagree, or the changelog entry is
missing.

## Changelog

### 1.1.0
- New **Outline re-import (Markdown zip)** export format, for Outline's Settings → Import → Markdown:
  real collection name, nested pages in sidebar order, front-matter titles, `attachments/`, and links
  between pages as relative `.md` paths.
- New **Restore** tab: recreate a backup's pages in a collection through Outline's API, without admin
  rights. Check first, restore under a new page or at the top, uploads images once, relinks pages,
  cancel and retry, and a restore record next to the zip.
- `_structure.json` now records each page's Outline URL and the export format.

### 1.0.0
First public release.
- Exporter: native and fallback exports (Markdown, HTML, JSON); nested folder layout that follows
  Outline's page tree, with a flat option; save to the export folder or download; profiles.
- Backup Viewer: browse, search, organize, edit and re-export backups offline.
- Version shown beside the name in the exporter page and the viewer; kept in sync from `package.json`.
- Zip fixer for Windows path-length limits; Windows launcher.
- Security: local-only server, Host/Origin checks, every file path kept inside the export folder,
  rate-limited API, no stack traces in responses, sandboxed preview, no third-party scripts.

## License

[MIT](LICENSE)
