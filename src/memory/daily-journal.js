'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getTaskStructureObjective, isGameplayObjective } = require('../ai/objective');
const { verifyTaskCompletion } = require('../planning/completion-verifier');

const NON_WORK = new Set(['send_chat', 'remember_fact', 'save_location', 'recall_memory', 'get_inventory',
  'get_player_status', 'look_around', 'look_snapshot', 'get_nearby_players', 'get_task_status']);
const text = value => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 260);
const markdown = value => text(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\`*_\[\]#|]/g, '\\$&');
const scopeKey = scope => crypto.createHash('sha256').update(scope).digest('hex').slice(0, 20);
const dayFor = time => { const date = new Date(time); return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`; };
const validDay = day => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(`${day}T12:00:00Z`)) && new Date(`${day}T12:00:00Z`).toISOString().slice(0,10) === day;
const state = raw => raw ? { ...raw, inventoryCounts: raw.inventoryCounts || raw.inventory || {} } : null;

class DailyJournal {
  constructor({ db, config = {}, now = Date.now, logger, sanitize = value => value }) {
    this.db = db;
    this.now = now;
    this.logger = logger;
    this.sanitize = sanitize;
    this.enabled = config.learning?.dailyJournalEnabled !== false;
    this.writeFiles = config.learning?.writeSkills !== false;
    this.dir = path.resolve(config.storage?.dailyJournalDir || path.join(path.dirname(path.resolve(config.storage?.brainSkillsDir || './data/brain-skills')), 'journals'));
  }

  record({ scope, task, events = [], learning = null }) {
    if (!this.enabled || !this.db?.open || !task?.id || !['completed','failed','cancelled'].includes(task.status)) return null;
    const actions = events.filter(event => event.kind === 'action' && event.is_action);
    const history = actions.length ? actions.map(event => {
      const result = JSON.parse(event.outcome_json || '{}');
      return { name: event.tool_name, args: JSON.parse(event.args_json || '{}'), ok: result.ok,
        errorCode: result.errorCode, error: result.error, summary: { ...result, learning: { verified: Boolean(event.safe_success) } } };
    }) : task._toolHistory || [];
    if (!getTaskStructureObjective(task) && !isGameplayObjective(task.instruction) && !history.some(entry => !NON_WORK.has(entry.name))) return null;
    const existing = this.db.prepare('SELECT * FROM daily_journal_entries WHERE scope=? AND task_id=?').get(scope, task.id);
    const previous = existing ? JSON.parse(existing.payload_json) : null;
    const now = new Date(this.now()).toISOString();
    const before = state(task._startSnapshot || (actions[0] && JSON.parse(actions[0].before_json)));
    const after = state(task._endSnapshot || (actions.at(-1) && JSON.parse(actions.at(-1).after_json)));
    const verification = verifyTaskCompletion({ ...task, _startSnapshot: before, _endSnapshot: after, _toolHistory: history });
    const progress = actions.some(event => event.safe_success) || history.some(entry => entry.summary?.learning?.verified === true) ||
      task.progress?.buildVerification?.complete || task.progress?.additionVerification?.complete;
    const goal = verification.criticVerdict?.goalSpec || learning?.critic?.goalSpec;
    const outputGoal = ['gather','craft','smelt'].includes(goal?.kind);
    const targetGain = outputGoal && before && after ? [...new Set(goal.aliases || [])].reduce((sum,item) =>
      sum + Math.max(0, (after.inventoryCounts[item] || 0) - (before.inventoryCounts[item] || 0)), 0) : 0;
    const verified = task.status === 'completed' && verification.verified && Boolean(progress) &&
      (!outputGoal || targetGain >= (goal.count || 1));
    const inventoryDelta = before && after ? Object.fromEntries([...new Set([...Object.keys(before.inventoryCounts), ...Object.keys(after.inventoryCounts)])]
      .map(item => [item, (after.inventoryCounts[item] || 0) - (before.inventoryCounts[item] || 0)]).filter(([,delta]) => delta !== 0)) : null;
    const failures = [...new Map(history.filter(entry => entry.ok === false).map(entry => [`${entry.name}:${entry.errorCode || 'ERROR'}`,
      { tool: entry.name, code: entry.errorCode || 'ERROR', detail: text(entry.error) }])).values()];
    const healthLost = Math.max(events.reduce((n,event) => n + (event.health_loss || 0), 0), task._experienceHealthLoss || 0,
      before && after ? Math.max(0, before.health - after.health) || 0 : 0);
    const deaths = Math.max(events.reduce((n,event) => n + (event.deaths || 0), 0), task._deaths || 0);
    const candidate = learning?.candidate;
    const skill = learning?.refreshedSkill || learning?.skill;
    const skillUpdate = skill ? { status: skill.fail_count >= 2 ? 'paused' : learning?.skill ? 'verified' : 'reviewed',
      name: skill.skill_name, successes: skill.success_count, failures: skill.fail_count, version: skill.version }
      : candidate?.accepted ? { status: candidate.promoted ? 'verified' : 'candidate', successes: candidate.successCount, fingerprint: candidate.fingerprint }
      : { status: 'unchanged', reason: candidate?.reason || learning?.critic?.critique || 'No reusable procedure qualified for promotion.' };
    const lessons = [];
    if (healthLost || deaths) lessons.push('Harm was observed during this work. Review food, equipment and route safety; this observation does not establish its cause.');
    for (const failure of failures.slice(0, 4)) lessons.push(`${failure.tool}: ${failure.code}. Resolve this blocker before repeating the same action.`);
    if (task.status === 'completed' && !verified) lessons.push('Completion was reported, but the available evidence does not verify the objective.');
    if (skillUpdate.status === 'candidate') lessons.push('One successful episode is tentative. Another distinct verified episode is required before skill promotion.');
    const payload = this.sanitize({ taskId: task.id, instruction: text(task.instruction), status: task.status,
      outcome: verified ? 'verified' : task.status === 'completed' ? 'unverified' : task.status,
      finishedAt: previous?.status === task.status ? previous.finishedAt : now,
      mode: before?.gameMode ?? task.progress?.executionContext?.gameMode ?? 'unknown', dimension: before?.dimension || 'unknown',
      inventoryDelta, healthLost, deaths, failures, actions: history.filter(entry => !NON_WORK.has(entry.name)).length,
      check: verified ? 'Objective evidence passed verification.' : text(task.errorMessage || verification.critique || 'No verified state-changing result.'),
      skillUpdate, lessons });
    const day = existing?.day || dayFor(this.now());
    const encoded = JSON.stringify(payload);
    if (existing?.payload_json !== encoded) this.db.prepare(`INSERT INTO daily_journal_entries(scope,task_id,day,payload_json,updated_at)
      VALUES (?,?,?,?,?) ON CONFLICT(scope,task_id) DO UPDATE SET payload_json=excluded.payload_json,updated_at=excluded.updated_at`)
      .run(scope, task.id, day, encoded, now);
    if (this.writeFiles) {
      try { this.exportDay(scope, day); }
      catch (error) { this.logger?.warn(`Daily journal saved in SQLite; Markdown export failed: ${error.message}`); }
    }
    return { day, ...payload };
  }

  getDay(scope, day = dayFor(this.now())) {
    if (!validDay(day)) throw new Error('Use a calendar date in YYYY-MM-DD format.');
    const entries = this.db.prepare('SELECT payload_json FROM daily_journal_entries WHERE scope=? AND day=? ORDER BY updated_at,rowid')
      .all(scope, day).map(row => JSON.parse(row.payload_json));
    const filePath = path.join(this.dir, scopeKey(scope), `${day}.md`);
    return { day, entries, filePath: this.writeFiles && fs.existsSync(filePath) ? filePath : null };
  }

  exportDay(scope, day) {
    const { entries } = this.getDay(scope, day);
    const filePath = path.join(this.dir, scopeKey(scope), `${day}.md`);
    const totals = { verified: 0, unverified: 0, failed: 0, cancelled: 0, healthLost: 0, deaths: 0 };
    for (const entry of entries) { totals[entry.outcome]++; totals.healthLost += entry.healthLost; totals.deaths += entry.deaths; }
    const lines = [`# Daily work journal — ${day}`, '',
      'Observed history, not queued instructions. Skill promotion still requires independent verification.',
      'Dates use the computer’s local calendar. SQLite is the source of truth; this file is regenerated after work.', '',
      `Tasks: ${entries.length}; verified: ${totals.verified}; unverified: ${totals.unverified}; failed: ${totals.failed}; cancelled: ${totals.cancelled}.`,
      `Health lost: ${totals.healthLost}; deaths: ${totals.deaths}.`, ''];
    for (const entry of entries) {
      lines.push(`## ${entry.finishedAt} — ${markdown(entry.instruction)}`, '',
        `Result: **${entry.outcome}** (${entry.status}); mode: ${markdown(entry.mode)}; dimension: ${markdown(entry.dimension)}.`,
        `Actions observed: ${entry.actions}; health lost: ${entry.healthLost}; deaths: ${entry.deaths}.`,
        `Check: ${markdown(entry.check)}`, '', 'Inventory changes:', '');
      const deltas = Object.entries(entry.inventoryDelta || {});
      lines.push(...(deltas.length ? deltas.map(([item,delta]) => `- ${markdown(item)}: ${delta > 0 ? '+' : ''}${delta}`)
        : [entry.inventoryDelta === null ? '- Unknown: before/after inventory evidence was unavailable.' : '- No inventory change observed.']), '');
      const skill = entry.skillUpdate;
      lines.push(`Skill update: ${skill.status}${skill.name ? ` — ${markdown(skill.name)} v${skill.version}` : ''}${skill.successes ? ` (${skill.successes} verified episodes)` : ''}.`);
      if (skill.reason) lines.push(`Reason: ${markdown(skill.reason)}`);
      if (entry.failures.length) lines.push('', 'Failures:', '', ...entry.failures.map(failure => `- ${markdown(failure.tool)} / ${markdown(failure.code)}: ${markdown(failure.detail)}`));
      if (entry.lessons.length) lines.push('', 'Lessons:', '', ...entry.lessons.map(lesson => `- ${markdown(lesson)}`));
      lines.push('');
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
    try { fs.writeFileSync(temporary, lines.join('\n')); fs.renameSync(temporary, filePath); }
    finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
    return filePath;
  }
}

module.exports = { DailyJournal, dayFor };
