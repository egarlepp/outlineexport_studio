#!/usr/bin/env node
// Copies the version from package.json (the single source of truth) to the places that show it:
// the README's "**Version:**" line and the Backup Viewer's VERSION constant (shown beside its name).
// The exporter page needs nothing: it reads the version from the server, which reads package.json.
// Runs automatically with `npm version patch|minor|major`; `npm run sync-version` runs it alone.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`package.json version "${version}" is not x.y.z`);
  process.exit(1);
}

const targets = [
  { file: 'README.md', pattern: /^\*\*Version:\*\* \d+\.\d+\.\d+/m, replacement: `**Version:** ${version}` },
  { file: 'tools/Outline-Backup-Viewer.html', pattern: /^const VERSION = '\d+\.\d+\.\d+';$/m, replacement: `const VERSION = '${version}';` },
];

let failed = false;
for (const t of targets) {
  const file = path.join(root, t.file);
  const text = fs.readFileSync(file, 'utf8');
  if (!t.pattern.test(text)) {
    console.error(`${t.file}: version marker not found (${t.pattern})`);
    failed = true;
    continue;
  }
  const next = text.replace(t.pattern, t.replacement);
  if (next !== text) fs.writeFileSync(file, next);
  console.log(`${t.file}: ${version}`);
}
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
if (!readme.includes(`### ${version}`)) console.warn(`Reminder: add a "### ${version}" entry to the README changelog.`);
process.exit(failed ? 1 : 0);
