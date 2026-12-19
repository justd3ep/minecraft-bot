'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { loadEnv, buildConfig } = require('../src/utils/config');
const { auditLearningHistory } = require('../src/memory/learning-audit');

async function main() {
  loadEnv();
  const config = buildConfig();
  const file = path.resolve(config.storage.sqliteDbPath);
  if (!fs.existsSync(file)) throw new Error('Configured memory database does not exist.');
  const apply = process.argv.includes('--apply');
  const db = new Database(file, { readonly: !apply });
  try {
    const preview = auditLearningHistory(db);
    if (!apply || !preview.candidates) { console.log(JSON.stringify(preview, null, 2)); return; }
    const backup = path.join(path.dirname(file), `learning-backup-${Date.now()}.db`);
    await db.backup(backup);
    const report = auditLearningHistory(db, { apply: true });
    console.log(JSON.stringify({ ...report, backup }, null, 2));
  } finally { db.close(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
