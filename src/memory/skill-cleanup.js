'use strict';

const { isPromotedProcedure } = require('./reusable-procedure');

function retireUnverifiedSkills(db, { apply = false } = {}) {
  const candidates = [];
  for (const [table, key] of [['voyager_skills', 'skill_name'], ['brain_thought_processes', 'thought_key']]) {
    for (const row of db.prepare(`SELECT * FROM ${table}`).all()) {
      let valid = false;
      try { valid = isPromotedProcedure(db, row.scope, JSON.parse(row.preconditions_json), JSON.parse(row.steps_json)); } catch { /* invalid evidence is not executable */ }
      if (!valid) candidates.push({ table, key, row });
    }
  }
  if (apply) db.transaction(() => {
    const archive = db.prepare(`INSERT INTO retired_skill_records(source_table,scope,record_key,record_json,reason,retired_at) VALUES (?,?,?,?,?,?)`);
    for (const { table, key, row } of candidates) {
      archive.run(table, row.scope, row[key], JSON.stringify(row), 'No complete reusable procedure with two distinct verified episodes.', new Date().toISOString());
      const tokenTable = table === 'voyager_skills' ? 'voyager_skill_tokens' : 'brain_thought_tokens';
      db.prepare(`DELETE FROM ${tokenTable} WHERE scope=? AND ${key}=?`).run(row.scope, row[key]);
      db.prepare(`DELETE FROM ${table} WHERE scope=? AND ${key}=?`).run(row.scope, row[key]);
    }
  })();
  return { retired: candidates.length, applied: apply, records: candidates.map(({ table, key, row }) => ({ source: table, name: row[key], skillPath: row.skill_path || null })) };
}

module.exports = { retireUnverifiedSkills };
