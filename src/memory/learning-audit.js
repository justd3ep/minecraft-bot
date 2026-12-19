'use strict';

const { assessAction } = require('./action-evidence');
const { parseGoalSpec, normalizeSkillName } = require('./voyager-learner');
const { parseThoughtIntent } = require('../brain/local-thought-cache');

// Preserve the original claim in an audit annotation. Never delete experience
// rows or player tasks; rebuild only learning aggregates touched by corrections.
function auditLearningHistory(db, { apply = false } = {}) {
  const rows = db.prepare(`SELECT * FROM brain_experiences WHERE kind='action'
    AND tool_name IN ('craft_item','smelt_item') AND json_extract(outcome_json,'$.ok')=1`).all();
  const corrections = [];
  for (const row of rows) {
    const before = JSON.parse(row.before_json || '{}'), after = JSON.parse(row.after_json || '{}');
    if (!before.inventory || !after.inventory) continue;
    const result = JSON.parse(row.outcome_json || '{}');
    const assessed = assessAction(row.tool_name, JSON.parse(row.args_json || '{}'), before, after, result);
    if (assessed.corrected) corrections.push({ row, result: assessed.result });
  }
  const report = { candidates: corrections.length, positiveRewardsRemoved: corrections.reduce((sum, c) => sum + Math.max(0, c.row.reward), 0), recipesQuarantined: 0,
    scopes: new Set(corrections.map(c => c.row.scope)).size, applied: false, correctedIds: corrections.map(c => c.row.id) };
  if (!apply || !corrections.length) return report;
  db.transaction(() => {
    const keys = new Map(); const scopes = new Set();
    for (const { row, result } of corrections) {
      result.learningAudit = { version: 1, reason: 'Output inventory gain was not observed.',
        originalOutcome: JSON.parse(row.outcome_json), originalReward: row.reward, originalSafeSuccess: row.safe_success };
      db.prepare('UPDATE brain_experiences SET outcome_json=?,safe_success=0,reward=? WHERE id=?')
        .run(JSON.stringify(result), Math.min(0, row.reward), row.id);
      keys.set(JSON.stringify([row.scope, row.context_key, row.action_key]), row);
      scopes.add(row.scope);
      if (row.task_id) {
        const name = normalizeSkillName(row.instruction, parseGoalSpec(row.instruction));
        report.recipesQuarantined += db.prepare(`UPDATE voyager_skills SET preconditions_json=json_set(preconditions_json,'$.retiredByAudit',1)
          WHERE scope=? AND skill_name=? AND COALESCE(json_extract(preconditions_json,'$.retiredByAudit'),0)=0`).run(row.scope, name).changes;
        const thought = parseThoughtIntent(row.instruction);
        if (thought.thoughtKey) report.recipesQuarantined += db.prepare(`UPDATE brain_thought_processes SET preconditions_json=json_set(preconditions_json,'$.retiredByAudit',1)
          WHERE scope=? AND thought_key=? AND COALESCE(json_extract(preconditions_json,'$.retiredByAudit'),0)=0`).run(row.scope, thought.thoughtKey).changes;
      }
    }
    for (const row of keys.values()) {
      const events = db.prepare(`SELECT * FROM brain_experiences WHERE scope=? AND context_key=? AND action_key=?
        AND kind IN ('action','health_loss','death') ORDER BY id`).all(row.scope, row.context_key, row.action_key)
        .filter(e => !['CANCELLED', 'BOT_NOT_SPAWNED'].includes(JSON.parse(e.outcome_json || '{}').errorCode));
      const sum = key => events.reduce((n, e) => n + (e[key] || 0), 0);
      const failures = events.filter(e => JSON.parse(e.outcome_json || '{}').ok === false).length;
      const reward = sum('reward'), harm = sum('health_loss') + sum('deaths');
      const q = harm ? Math.min(0, reward / Math.max(1, events.length)) : reward / Math.max(1, events.length);
      const last = [...events].reverse().find(e => JSON.parse(e.outcome_json || '{}').ok === false);
      const error = last ? JSON.parse(last.outcome_json) : {};
      db.prepare(`UPDATE brain_action_values SET visits=?,safe_successes=?,failures=?,diamonds=?,health_lost=?,deaths=?,total_reward=?,q_value=?,last_error=?,skill_path=NULL
        WHERE scope=? AND context_key=? AND action_key=?`).run(events.length, sum('safe_success'), failures, sum('diamonds'),
        sum('health_loss'), sum('deaths'), reward, q, [error.errorCode, error.error].filter(Boolean).join(': ').slice(0, 220),
        row.scope, row.context_key, row.action_key);
    }
    for (const scope of scopes) {
      const totals = db.prepare(`SELECT COUNT(*) AS events,COALESCE(SUM(is_action),0) AS actions,
        COALESCE(SUM(safe_success*is_action),0) AS safe_actions,COALESCE(SUM(diamonds),0) AS diamonds,
        COALESCE(SUM(health_loss),0) AS health_lost,COALESCE(SUM(deaths),0) AS deaths,COALESCE(SUM(reward),0) AS total_reward
        FROM brain_experiences WHERE scope=?`).get(scope);
      db.prepare(`UPDATE brain_metrics SET events=@events,actions=@actions,safe_actions=@safe_actions,diamonds=@diamonds,
        health_lost=@health_lost,deaths=@deaths,total_reward=@total_reward WHERE scope=@scope`).run({ ...totals, scope });
    }
  })();
  return { ...report, applied: true };
}

module.exports = { auditLearningHistory };
