'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const ignored = new Set(['node_modules', 'dist', 'logs', 'data', '.git']);
const nestedGit = [];
const modArchives = [];
const packageFiles = [];

function scan(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    const relative = path.relative(root, absolute).replaceAll('\\', '/');
    if (entry.name === '.git') {
      if (directory !== root) nestedGit.push(relative);
      continue;
    }
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!ignored.has(entry.name)) scan(absolute);
      continue;
    }
    if (entry.name === 'package.json') packageFiles.push(relative);
    if (/\.(jar|zip)$/i.test(entry.name)) modArchives.push(relative);
  }
}

scan(root);
const report = { nestedGit, modArchives, packageFiles };
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (nestedGit.length) process.exitCode = 1;
