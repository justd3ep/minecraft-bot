'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { loadEnv, buildConfig } = require('../src/utils/config');
const { initializeSchema } = require('../src/memory/database');
const { retireUnverifiedSkills } = require('../src/memory/skill-cleanup');

async function main() {
  loadEnv();
  const config = buildConfig();
  const file = path.resolve(config.storage.sqliteDbPath);
  const apply = process.argv.includes('--apply');
  const db = new Database(file, { readonly: !apply, fileMustExist: true });
  try {
    const preview = retireUnverifiedSkills(db);
    if (!apply) { console.log(JSON.stringify(preview, null, 2)); return; }
    const backup = path.join(path.dirname(file), `skill-cleanup-backup-${Date.now()}.db`);
    await db.backup(backup);
    initializeSchema(db);
    const result = retireUnverifiedSkills(db, { apply: true });
    // Exports are only mirrors of SQLite. Move the retired exports out of the
    // active folder, but never trust an arbitrary path from a database row.
    const exportRoot = path.resolve(config.storage.voyagerSkillsDir || path.join(path.dirname(path.resolve(config.storage.brainSkillsDir || './data/brain-skills')), 'voyager-skills'));
    const archiveRoot = path.join(path.dirname(file), 'retired-skill-exports', String(Date.now()));
    let moved = 0;
    for (const row of result.records) {
      if (!row.skillPath) continue;
      const source = path.resolve(row.skillPath), relative = path.relative(exportRoot, source);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || path.extname(source) !== '.json' || !fs.existsSync(source)) continue;
      fs.mkdirSync(archiveRoot, { recursive: true });
      fs.renameSync(source, path.join(archiveRoot, path.basename(source)));
      moved++;
    }
    console.log(JSON.stringify({ ...result, backup, exportedFilesArchived: moved, archiveRoot: moved ? archiveRoot : null }, null, 2));
  } finally { db.close(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
