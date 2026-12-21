'use strict';

const crypto = require('crypto');
const { isPortableWorkflow } = require('./portable-workflow');
const { normalizeMinecraftName } = require('../utils/validation');

const EVIDENCE_VERSION = 3;
const MIN_SUCCESSES = 2;
const IGNORED = new Set(['send_chat', 'remember_fact', 'get_player_status', 'get_inventory', 'look_around', 'look_snapshot',
  'inspect_block', 'inspect_blocks', 'scan_structure', 'find_nearest_block', 'find_nearest_entity',
  'get_nearby_players', 'recall_memory', 'get_task_status', 'list_build_generators', 'inspect_build_area',
  'plan_crafting_dependencies', 'list_schematics', 'inspect_schematic', 'find_flat_build_site', 'get_villager_trades']);
const normalizeMode = mode => typeof mode === 'number' ? ['survival', 'creative', 'adventure', 'spectator'][mode] : mode;
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value;
const serialize = value => JSON.stringify(canonical(value));
const stepsOnly = steps => steps.map(step => ({ tool: step.tool, args: step.args || {} }));
const proofSteps = (steps, parameterized) => stepsOnly(steps).map(step => parameterized
  ? { ...step, args: { ...step.args, count: '$goalCount' } } : step);
const BLOCK_DROPS = { iron_ore: 'raw_iron', gold_ore: 'raw_gold', copper_ore: 'raw_copper', stone: 'cobblestone', deepslate: 'cobbled_deepslate' };
function matchesGather(block, aliases) {
  const base = block.replace(/^deepslate_(?=\w+_ore$)/, '');
  return [block, base.replace(/_ore$/, ''), BLOCK_DROPS[base]].some(item => item && aliases.includes(item));
}

// This gate is separate from task completion: a valid episode need not be a
// reusable program. Never obtain portability by deleting required arguments.
function evaluateReusableProcedure(task, goal) {
  const reject = reason => ({ accepted: false, reason, steps: [] });
  if (task?.status !== 'completed' || !task.id) return reject('A completed, identifiable episode is required.');
  if (task._toolHistoryTruncated) return reject('The execution trace is incomplete.');
  const before = task._startSnapshot, after = task._endSnapshot;
  if (!before || !after || !Number.isFinite(before.health) || !Number.isFinite(after.health)) return reject('Missing state evidence.');
  if (task._deaths || task._experienceHealthLoss || after.health < before.health) return reject('Harmful episode.');
  const mode = normalizeMode(before.gameMode ?? task.progress?.executionContext?.gameMode);
  const dimension = before.dimension || task.progress?.executionContext?.dimension;
  if (!mode || !dimension || (after.gameMode != null && normalizeMode(after.gameMode) !== mode) ||
      (after.dimension && after.dimension !== dimension) || task._learningContextChanged) return reject('Unknown or changed world context.');
  if (!['gather', 'craft', 'smelt', 'equip', 'eat'].includes(goal?.kind)) return reject('No supported measurable reusable objective.');
  if (/\b(and|then|after|before|unless|except)\b/i.test(task.instruction)) return reject('Compound objective requires an explicit outcome contract.');
  if (['gather', 'craft', 'smelt'].includes(goal.kind) && mode !== 'survival') return reject('Creative provisioning is not a resource skill.');
  const history = task._toolHistory || [];
  const actions = history.filter(entry => !IGNORED.has(entry.name));
  if (!actions.length || actions.length > 12) return reject('A complete procedure must contain 1–12 actions; traces are never truncated into skills.');
  if (actions.some(entry => entry.ok !== true || entry.summary?.learning?.verified !== true ||
      entry.summary?.partial || entry.summary?.failedCount || entry.summary?.creativeProvisioned)) return reject('Every action needs verified safe progress, without failed retries or partial results.');
  const steps = actions.map(entry => {
    const args = { ...(entry.args || {}) };
    if (entry.name === 'craft_item' && typeof entry.summary?.craftedItem === 'string') {
      const requested = normalizeMinecraftName(args.itemName);
      const output = entry.summary.craftedItem;
      if (requested === output || requested === output + 's') args.itemName = output;
    }
    return { tool: entry.name, args };
  });
  if (!isPortableWorkflow(steps)) return reject('World-bound action or invalid reusable arguments.');
  if (new Set(steps.map(serialize)).size !== steps.length) return reject('Repeated identical commands are not a reusable procedure.');
  const inv = after.inventoryCounts || {}, start = before.inventoryCounts || {};
  const aliases = [...new Set(goal.aliases || [])];
  let verifiedGoal;
  if (['gather', 'craft', 'smelt'].includes(goal.kind)) {
    if (!aliases.length) return reject('Missing unambiguous requested item.');
    const gain = aliases.reduce((n, item) => n + Math.max(0, (inv[item] || 0) - (start[item] || 0)), 0);
    if (gain < (goal.count || 1)) return reject('Requested output is not present in the observed inventory gain.');
    const targetAction = steps.some(step => goal.kind === 'gather'
      ? step.tool === 'collect_blocks' && matchesGather(step.args.blockType, aliases)
      : step.tool === (goal.kind === 'craft' ? 'craft_item' : 'smelt_item') && aliases.includes(goal.kind === 'craft' ? step.args.itemName : step.args.outputItem));
    if (!targetAction) return reject('Observed actions do not produce the requested target.');
    verifiedGoal = { kind: goal.kind, target: [...aliases].sort().join('|'), count: goal.count || 1 };
  } else if (goal.kind === 'eat') {
    if (!(after.food > before.food) || !actions.some(entry => entry.name === 'eat_food')) return reject('No observed hunger recovery.');
    verifiedGoal = { kind: 'eat', target: 'food', count: 1 };
  } else {
    if (!aliases.length || !actions.some(entry => entry.name === 'equip_item' && aliases.includes(entry.args.itemName) &&
        Object.values(after.equipped || {}).includes(entry.args.itemName) &&
        !Object.values(before.equipped || {}).includes(entry.args.itemName))) return reject('Requested equipment change is unverified.');
    verifiedGoal = { kind: 'equip', target: [...aliases].sort().join('|'), count: 1 };
  }
  const parameterizedCount = ['gather', 'craft', 'smelt'].includes(goal.kind) && steps.length === 1 &&
    Number.isInteger(goal.count) && steps[0].args.count === goal.count;
  const preconditions = { gameMode: mode, dimension, parameterizedCount };
  const fingerprint = crypto.createHash('sha256').update(serialize({ steps: proofSteps(steps, parameterizedCount),
    goal: { ...verifiedGoal, count: parameterizedCount ? '$goalCount' : verifiedGoal.count }, preconditions })).digest('hex');
  return { accepted: true, steps, goal: verifiedGoal, preconditions, fingerprint };
}

// Shared by the prompt library and local executor. The same task observed by
// both consumers counts once, including after process restart.
function observeProcedure(db, scope, task, goal) {
  // The durable action journal includes checklist children and the beginning
  // of long tasks that the short prompt history has already discarded.
  const events = db.prepare("SELECT * FROM brain_experiences WHERE scope=? AND task_id=? AND kind='action' AND is_action=1 ORDER BY id").all(scope, task.id);
  if (events.length) {
    const mode = normalizeMode(task._startSnapshot?.gameMode ?? task.progress?.executionContext?.gameMode);
    const changed = events.some(event => {
      const before = JSON.parse(event.before_json), after = JSON.parse(event.after_json);
      return event.game_mode !== mode || (before.dimension && before.dimension !== task._startSnapshot?.dimension) ||
        (after.dimension && after.dimension !== task._startSnapshot?.dimension);
    });
    task = { ...task, _toolHistoryTruncated: false, _learningContextChanged: changed,
      _toolHistory: events.map(event => { const result = JSON.parse(event.outcome_json); return {
        name: event.tool_name, args: JSON.parse(event.args_json), ok: result.ok,
        summary: { ...result, learning: { verified: Boolean(event.safe_success) } },
      }; }) };
  }
  const verdict = evaluateReusableProcedure(task, goal);
  if (!verdict.accepted) return verdict;
  return db.transaction(() => {
    const seen = db.prepare('SELECT fingerprint FROM reusable_procedure_evidence WHERE scope=? AND task_id=?').get(scope, task.id);
    if (seen && seen.fingerprint !== verdict.fingerprint) return { accepted: false, reason: 'This episode was already assigned to a different procedure.', steps: [] };
    const harm = db.prepare('SELECT SUM(health_loss)+SUM(deaths) AS n FROM brain_experiences WHERE scope=? AND task_id=?').get(scope, task.id)?.n;
    if (harm > 0) return { accepted: false, reason: 'Observed harm cannot be hidden by healing.', steps: [] };
    const now = new Date().toISOString();
    db.prepare(`INSERT OR IGNORE INTO reusable_procedures(scope,fingerprint,steps_json,goal_json,preconditions_json,created_at)
      VALUES (?,?,?,?,?,?)`).run(scope, verdict.fingerprint, serialize(proofSteps(verdict.steps, verdict.preconditions.parameterizedCount)), serialize(verdict.goal), serialize(verdict.preconditions), now);
    const inserted = db.prepare(`INSERT OR IGNORE INTO reusable_procedure_evidence(scope,task_id,fingerprint,created_at)
      VALUES (?,?,?,?)`).run(scope, task.id, verdict.fingerprint, now).changes;
    const count = db.prepare('SELECT COUNT(*) AS n FROM reusable_procedure_evidence WHERE scope=? AND fingerprint=?').get(scope, verdict.fingerprint).n;
    return { ...verdict, successCount: count, newEvidence: Boolean(inserted), promoted: count >= MIN_SUCCESSES };
  })();
}

function isPromotedProcedure(db, scope, preconditions, steps) {
  if (preconditions.evidenceVersion !== EVIDENCE_VERSION || !preconditions.procedureFingerprint || !isPortableWorkflow(steps)) return false;
  const row = db.prepare(`SELECT p.steps_json,p.preconditions_json,COUNT(e.task_id) AS n FROM reusable_procedures p
    JOIN reusable_procedure_evidence e ON p.scope=e.scope AND p.fingerprint=e.fingerprint
    WHERE p.scope=? AND p.fingerprint=? GROUP BY p.scope,p.fingerprint`).get(scope, preconditions.procedureFingerprint);
  if (!row || row.n < MIN_SUCCESSES || row.steps_json !== serialize(proofSteps(steps, preconditions.parameterizedCount))) return false;
  const context = JSON.parse(row.preconditions_json);
  return context.gameMode === preconditions.gameMode && context.dimension === preconditions.dimension && context.parameterizedCount === preconditions.parameterizedCount;
}

module.exports = { EVIDENCE_VERSION, MIN_SUCCESSES, evaluateReusableProcedure, observeProcedure, isPromotedProcedure };
