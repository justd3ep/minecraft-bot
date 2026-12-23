'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const { Vec3 } = require('vec3');
const { HOSTILE_MOB_TYPES } = require('../utils/safety');
const { redactSecrets } = require('../utils/logger');
const { getStructureCompletionIssue, getTaskStructureObjective, isGameplayObjective } = require('../ai/objective');
const { VoyagerLearner } = require('./voyager-learner');
const { LocalThoughtCache } = require('../brain/local-thought-cache');
const { scopeFor, liveContext, sameContext } = require('../bot/runtime-context');
const { getModeProfile, normalizeGameMode } = require('../utils/game-mode');
const { assessAction, isObservationTool, retrySignature, RETRY_ERRORS } = require('./action-evidence');
const { DailyJournal } = require('./daily-journal');
const { biomeAt } = require('../survival/biome');
const { extractTokens: tokens } = require('./tool-sets');

const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 20);
const RESOURCE_GATHERING_TOOLS = new Set(['collect_blocks', 'mine_block', 'excavate_pattern', 'hunt_food', 'farm']);
// Pure movement tools should not mint +1 progress rewards for pacing in place.
const PURE_MOVEMENT_TOOLS = new Set(['move_to', 'go_to_surface']);
// Skip rewriting SKILL.md on high-frequency non-harmful tools in the hot loop.
const SKIP_SKILL_FILE_TOOLS = new Set(['move_to', 'go_to_surface', 'send_chat', 'remember_fact', 'save_location', 'run_checklist']);
const SKILL_WRITE_COOLDOWN_MS = 30000;
// Emergency responses must not absorb health-loss/death penalties; otherwise Q-learning
// concludes that fleeing or eating caused the death (seen in live memory.db).
const NON_FAULT_EMERGENCY_TOOLS = new Set(['flee', 'eat_food', 'go_to_surface']);

function captureLearningState(bot) {
  if (!bot?.entity) return null;
  const inventory = {};
  for (const item of bot.inventory?.items?.() || []) inventory[item.name] = (inventory[item.name] || 0) + item.count;
  const p = bot.entity.position;
  const hostiles = Object.values(bot.entities || {}).filter(e => e !== bot.entity && e.position &&
    (e.type === 'hostile' || HOSTILE_MOB_TYPES.has(e.name)) && p.distanceTo?.(e.position) < 20)
    .map(e => e.name).slice(0, 5);
  let biome = 'unknown';
  let exposure = 'open';
  try {
    const info = biomeAt(bot);
    if (info?.name) biome = String(info.name).toLowerCase().replace(/^minecraft:/, '');
    if (info?.underground) exposure = 'cave';
  } catch (_err) {
    // Lightweight mock bots may omit biome metadata
  }
  return { health: Number.isFinite(bot.health) ? bot.health : 20, food: Number.isFinite(bot.food) ? bot.food : 20,
    gameMode: liveContext(bot).gameMode,
    biome, exposure,
    dimension: bot.game?.dimension || 'overworld', position: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) },
    inventory, heldItem: bot.heldItem?.name || null, saturation: bot.foodSaturation || 0,
    worldSession: bot._learningWorldSession || null, worldRevision: bot._learningWorldRevision || 0,
    armor: [5, 6, 7, 8].map(slot => bot.inventory?.slots?.[slot]?.name || null),
    offHand: bot.inventory?.slots?.[45]?.name || null, hostiles };
}

function contextFor(state, critical = 5) {
  if (!state) return 'unspawned';
  const health = state.health <= critical ? 'critical' : state.health < 16 ? 'hurt' : 'healthy';
  const tier = ['netherite', 'diamond', 'iron', 'copper', 'stone', 'wooden'].find(t => state.inventory[`${t}_pickaxe`]) || 'none';
  // Group by biome + exposure (open/cave) instead of exact chunk coords so
  // learned Q-values transfer across the whole world instead of resetting every 16 blocks.
  const biome = state.biome || 'unknown';
  const exposure = state.exposure || 'open';
  return [state.dimension, biome, exposure, health,
    state.food < 10 ? 'hungry' : 'fed', state.hostiles.length ? 'hostiles' : 'clear', tier,
    (state.armor || []).filter(Boolean).join(',') || 'unarmored', state.offHand || 'empty-offhand', `mode:${state.gameMode || 'unknown'}`].join('|');
}

function taskGameMode(task, fallback = null) {
  return normalizeGameMode(
    task?.progress?.executionContext?.gameMode ??
    task?._startSnapshot?.gameMode ??
    task?.gameMode ??
    fallback
  );
}

/** Persistent, observational tabular Q-learning. It never trains the remote LLM
 * or performs random/risky actions to collect training data. */
class ExperienceBrain extends EventEmitter {
  constructor({ memoryManager, config = {}, logger, getTask = () => null, smartBrain = null, now = Date.now } = {}) {
    super();
    this.memory = memoryManager;
    this.db = memoryManager.db;
    this.config = config;
    this.logger = logger;
    this.getTask = getTask;
    this.smartBrain = smartBrain;
    this.now = now;
    this.journal = new DailyJournal({ db: this.db, config, now, logger, sanitize: value => this._clean(value) });
    this.voyager = new VoyagerLearner({ memoryManager, config, logger });
    this.localThoughts = new LocalThoughtCache({ memoryManager, config, logger, now });
    this.enabled = config.learning?.enabled !== false;
    this.scope = scopeFor(config);
    this.sessionId = crypto.randomUUID();
    this.skillsDir = path.resolve(config.storage?.brainSkillsDir || './data/brain-skills');
    this.active = new Map();
    this.lastState = null;
    this.lastAction = null;
    this.dead = false;
    this.sequence = 0;
    this.attached = null;
    this.listeners = [];
    this._lastSkillWriteAt = new Map();
    if (this.enabled) {
      if (config.learning?.writeSkills !== false) fs.mkdirSync(this.skillsDir, { recursive: true });
      this.db.prepare('INSERT OR IGNORE INTO brain_metrics(scope) VALUES (?)').run(this.scope);
      this._safe(() => this.pruneLegacyPoisonedValues());
    }
  }

  /**
   * Clean legacy chunk-locked or emergency-fault poisoned Q-values (e.g. flee: -2368)
   * while preserving physical brain_hazards and normal positive/negative experience.
   */
  pruneLegacyPoisonedValues() {
    if (!this.db?.open) return { deleted: 0, clamped: 0 };
    const emergencyNames = [...NON_FAULT_EMERGENCY_TOOLS];
    const placeholders = emergencyNames.map(() => '?').join(',');
    const deleted = this.db.prepare(
      `DELETE FROM brain_action_values WHERE scope=? AND tool_name IN (${placeholders}) AND q_value < -50`
    ).run(this.scope, ...emergencyNames).changes || 0;
    const clamped = this.db.prepare(
      `UPDATE brain_action_values SET q_value = -10 WHERE scope=? AND q_value < -50`
    ).run(this.scope).changes || 0;
    if ((deleted || clamped) && this.logger) {
      this.logger.info?.(`ExperienceBrain cleaned poisoned Q-values (deleted=${deleted} emergency rows, clamped=${clamped} extreme rows).`);
    }
    return { deleted, clamped };
  }

  _clean(value) { return redactSecrets(value, [this.config.openrouter?.apiKey, this.config.nous?.apiKey].filter(Boolean)); }
  _safe(fn) {
    try { return fn(); } catch (err) { this.logger?.warn(`Experience learning failed: ${err.message}`); return null; }
  }

  setSmartBrain(smartBrain) {
    this.smartBrain = smartBrain || null;
    if (this.attached && this.smartBrain?.attachBot) {
      this.smartBrain.attachBot(this.attached);
    }
    return this.smartBrain;
  }

  attachBot(bot) {
    this.detachBot();
    if (!this.enabled || !bot?.on) return;
    this.attached = bot;
    const scope = liveContext(bot, this.config).scope;
    if (scope !== this.scope) {
      this.active.clear();
      this.lastAction = null;
      this.scope = scope;
      this.voyager.scope = scope;
      this.localThoughts.scope = scope;
      this.sessionId = crypto.randomUUID();
      this.db.prepare('INSERT OR IGNORE INTO brain_metrics(scope) VALUES (?)').run(scope);
    }
    this.lastState = captureLearningState(bot);
    bot._learningWorldSession = crypto.randomUUID();
    bot._learningWorldRevision = 0;
    this.dead = false;
    this.smartBrain?.attachBot?.(bot);
    let lastSample = 0;
    const bind = (event, fn) => { bot.on(event, fn); this.listeners.push([event, fn]); };
    bind('blockUpdate', () => { bot._learningWorldRevision++; });
    bind('health', () => {
      this._safe(() => this.observeState(bot));
      this._safe(() => this.smartBrain?.tick?.(this.now(), { force: (bot.health ?? 20) <= (this.config.safety?.criticalHealthThreshold ?? 5) }));
    });
    bind('death', () => this._safe(() => this.observeDeath(bot)));
    bind('respawn', () => {
      this.dead = false;
      this.lastState = captureLearningState(bot);
      this.lastAction = null;
      this.smartBrain?.attachBot?.(bot);
    });
    bind('physicsTick', () => {
      this._safe(() => this.smartBrain?.tick?.(this.now()));
      if (this.now() - lastSample < 1000) return;
      lastSample = this.now();
      this._safe(() => this.observeState(bot));
    });
    bind('end', () => this.detachBot());
    let previousContext = liveContext(bot, this.config);
    bind('game', () => {
      const current = liveContext(bot, this.config);
      if (!sameContext(previousContext, current)) {
        this.active.clear();
        this.lastAction = null;
        this.lastState = captureLearningState(bot);
        this.smartBrain?.detachBot?.();
        this.smartBrain?.attachBot?.(bot);
      }
      previousContext = current;
    });
  }

  detachBot() {
    this.smartBrain?.detachBot?.();
    for (const [event, fn] of this.listeners) this.attached?.removeListener?.(event, fn);
    this.listeners = [];
    this.attached = null;
    this.lastState = null;
  }

  _attribution() {
    const current = [...this.active.values()].reverse().find(action => !action.observation && !action.hasChildren && action.name !== 'run_checklist');
    return current || (this.lastAction && this.now() - this.lastAction.finishedAt < 5000 ? this.lastAction : null);
  }

  observeState(bot) {
    if (!this.enabled || this.closed) return;
    const after = captureLearningState(bot), before = this.lastState;
    if (!after) return;
    this.lastState = after;
    if (!before || this.dead) return;
    const healthLoss = Math.max(0, before.health - after.health);
    const diamondChange = (after.inventory.diamond || 0) - (before.inventory.diamond || 0);
    if (!healthLoss && !diamondChange) return;
    const attributed = this._attribution();
    const isEmergencyFault = Boolean(attributed && NON_FAULT_EMERGENCY_TOOLS.has(attributed.name));
    if (attributed && healthLoss && !isEmergencyFault) attributed.healthLoss += healthLoss;
    const critical = this.config.safety?.criticalHealthThreshold ?? 5;
    const profile = getModeProfile(before.gameMode);
    const reward = healthLoss
      ? -profile.reward.healthLossPerPoint * healthLoss -
        (before.health > critical && after.health <= critical ? profile.reward.criticalHealthPenalty : 0)
      : 0;
    this._record({ kind: healthLoss ? 'health_loss' : 'inventory_change', toolName: attributed?.name || 'idle',
      actionKey: attributed?.actionKey || 'idle', contextKey: attributed?.contextKey || contextFor(before, critical),
      task: attributed?.task || this.getTask(), args: attributed?.args || {}, before, after, reward, healthLoss,
      target: attributed?.target || '', updatePolicy: !isEmergencyFault,
      outcome: { observedHealthLoss: healthLoss, diamondInventoryChange: diamondChange,
        attribution: isEmergencyFault ? 'emergency response during harm; hazard recorded without penalizing escape action'
          : attributed ? 'observed during/shortly after action; causation is not proven' : 'idle/world event' },
    });
  }

  observeDeath(bot) {
    if (!this.enabled || this.closed || this.dead) return;
    this.observeState(bot);
    let state = captureLearningState(bot) || this.lastState;
    const attributed = this._attribution();
    const profile = getModeProfile(state?.gameMode || this.lastState?.gameMode);
    const isEmergencyFault = Boolean(attributed && NON_FAULT_EMERGENCY_TOOLS.has(attributed.name));
    // A death notification can arrive before the final zero-health packet.
    if (state?.health > 0) {
      const terminal = { ...state, health: 0 };
      if (attributed && !isEmergencyFault) attributed.healthLoss += state.health;
      this._record({ kind: 'health_loss', toolName: attributed?.name || 'idle', actionKey: attributed?.actionKey || 'idle',
        contextKey: attributed?.contextKey || contextFor(state), task: attributed?.task || this.getTask(),
        target: attributed?.target || '', args: attributed?.args || {}, before: state, after: terminal,
        reward: -profile.reward.healthLossPerPoint * state.health -
          (state.health > (this.config.safety?.criticalHealthThreshold ?? 5) ? profile.reward.criticalHealthPenalty : 0),
        healthLoss: state.health, updatePolicy: !isEmergencyFault, outcome: { terminalHealthConfirmedByDeath: true } });
      state = terminal;
      this.lastState = terminal;
    }
    this.dead = true;
    if (attributed && !isEmergencyFault) attributed.deaths++;
    this._record({ kind: 'death', toolName: attributed?.name || 'idle', actionKey: attributed?.actionKey || 'idle',
      contextKey: attributed?.contextKey || contextFor(state), task: attributed?.task || this.getTask(),
      args: attributed?.args || {}, before: state, after: state, reward: profile.reward.deathPenalty, deaths: 1,
      target: attributed?.target || '', updatePolicy: !isEmergencyFault,
      outcome: { deadly: true, attribution: isEmergencyFault ? 'died during emergency escape; hazard recorded without penalizing escape action' : 'observed association, not proof of cause' } });
  }

  beginAction(name, args, context = {}) {
    if (!this.enabled || this.closed) return null;
    this.observeState(context.bot);
    const before = captureLearningState(context.bot);
    const safeArgs = this._clean(args || {});
    let rawTarget = safeArgs.blockType || safeArgs.itemName || safeArgs.outputItem || safeArgs.mobType || safeArgs.filename || safeArgs.template || safeArgs.generator || safeArgs.entityName || '';
    if (!rawTarget && name === 'mine_block' && [safeArgs.x, safeArgs.y, safeArgs.z].every(Number.isFinite) && typeof context.bot?.blockAt === 'function') {
      const blk = context.bot.blockAt(new Vec3(safeArgs.x, safeArgs.y, safeArgs.z));
      if (blk?.name && blk.name !== 'air') rawTarget = blk.name;
    }
    if (!rawTarget && ['hunt_food', 'attack_entity'].includes(name) && safeArgs.entityId !== undefined && context.bot?.entities) {
      const ent = context.bot.entities[safeArgs.entityId];
      if (ent?.name) rawTarget = ent.name;
    }
    const target = typeof rawTarget === 'string' || typeof rawTarget === 'number' ? String(rawTarget).slice(0, 120) : '';
    const token = { id: crypto.randomUUID(), name, args: safeArgs, target, before, task: context.task || this.getTask(),
      observation: isObservationTool(name, context.toolCategory),
      executionContext: liveContext(context.bot, this.config),
      contextKey: contextFor(before, this.config.safety?.criticalHealthThreshold), actionKey: `${name}:${target}`,
      healthLoss: 0, deaths: 0, hasChildren: false, startedAt: this.now() };
    const parent = this.active.get(context._experienceParentId);
    if (parent) parent.hasChildren = true;
    this.active.set(token.id, token);
    return token;
  }

  preflightAction(name, args, { bot } = {}) {
    if (!this.enabled || this.closed || !bot?.entity || !['craft_item', 'smelt_item', 'collect_blocks', 'mine_block', 'place_block', 'edit_structure', 'build_blueprint', 'continue_project'].includes(name)) return null;
    const before = captureLearningState(bot);
    const safeArgs = this._clean(args || {});
    const key = retrySignature(before, safeArgs);
    const recent = this.db.prepare(`SELECT id,before_json,args_json,outcome_json,created_at FROM brain_experiences
      WHERE scope=? AND tool_name=? AND kind='action' AND created_at>? ORDER BY id DESC LIMIT 8`)
      .all(this.scope, name, new Date(this.now() - 30000).toISOString());
    const matches = [];
    for (const row of recent) {
      if (retrySignature(JSON.parse(row.before_json), JSON.parse(row.args_json)) !== key) continue;
      const outcome = JSON.parse(row.outcome_json || '{}');
      if (outcome.ok || !RETRY_ERRORS.has(outcome.errorCode)) break;
      matches.push({ ...row, outcome });
    }
    if (matches.length < 2) return null;
    const previous = matches[0];
    this._record({ kind: 'policy_block', toolName: name, args: safeArgs, before, after: before,
      actionKey: `${name}:${safeArgs.blockType || safeArgs.itemName || ''}`, contextKey: contextFor(before), updatePolicy: false,
      outcome: { ok: false, errorCode: 'LEARNED_RETRY_BLOCKED', previousErrorCode: previous.outcome.errorCode } });
    return { ok: false, errorCode: 'LEARNED_RETRY_BLOCKED', previousErrorCode: previous.outcome.errorCode,
      error: 'This action failed twice with unchanged inventory, position and world state. Resolve the reported prerequisite before retrying.',
      retryAfterMs: Math.max(0, 30000 - (this.now() - Date.parse(previous.created_at))),
      learning: { policyApplied: true, experienceIds: matches.slice(0, 2).map(r => r.id), previousError: previous.outcome.error } };
  }

  finishAction(token, result, context = {}) {
    if (!token || !this.enabled) return;
    if (token.finalized) return token.receipt;
    if (token.executionContext && !sameContext(token.executionContext, liveContext(context.bot, this.config))) {
      this.active.delete(token.id);
      return null;
    }
    this.observeState(context.bot);
    const after = captureLearningState(context.bot);
    const assessment = assessAction(token.name, token.args, token.before, after, result);
    result = assessment.result;
    this.active.delete(token.id);
    token.finishedAt = this.now();
    if (!token.observation && !token.hasChildren && token.name !== 'run_checklist') this.lastAction = token;
    const wrapper = token.hasChildren || token.name === 'run_checklist';
    const mining = ['collect_blocks', 'mine_block', 'excavate_pattern'].includes(token.name);
    const diamondOre = /(?:^|_)diamond_ore$/.test(result?.minedBlock || result?.blockType || token.args.blockType || '');
    const mined = result?.minedCount || (result?.ok && result?.minedBlock ? 1 : 0);
    const gain = Math.max(0, (after?.inventory.diamond || 0) - (token.before?.inventory.diamond || 0));
    const profile = getModeProfile(after?.gameMode || token.before?.gameMode || token.executionContext?.gameMode);
    // Transfers, pickups, wrappers, and claimed mining without an inventory gain
    // cannot mint reward. Mining credit is capped by verified harvested ore.
    // Creative mode has infinite resources, so resource gain is never rewarded.
    const diamonds = profile.resourceGatheringUseful && !wrapper && mining && diamondOre
      ? Math.min(gain, Math.max(0, mined) * 4)
      : 0;
    const harmless = !token.healthLoss && !token.deaths;
    const verifiedProgress = assessment.progress;
    const transfer = ['retrieve_items', 'store_items', 'drop_items', 'collect_items'].includes(token.name);
    const ignoreCreativeGathering = !profile.resourceGatheringUseful && RESOURCE_GATHERING_TOOLS.has(token.name);
    const countsAsProgress = !token.observation && Boolean(verifiedProgress) && !transfer && !ignoreCreativeGathering && !PURE_MOVEMENT_TOOLS.has(token.name);
    const elapsedMs = Math.max(0, token.finishedAt - token.startedAt);
    const speedFactor = RESOURCE_GATHERING_TOOLS.has(token.name) && !diamondOre
      ? (elapsedMs > 30000 ? 0.25 : elapsedMs > 15000 ? 0.5 : 1)
      : 1;
    const progressBonus = countsAsProgress ? profile.reward.progressReward * speedFactor : 0;
    const controlError = ['CANCELLED', 'BOT_NOT_SPAWNED'].includes(result?.errorCode);
    const reward = wrapper || token.observation || controlError ? 0 : !harmless ? 0 : result?.ok === false ? profile.reward.failedActionPenalty
      : Math.min(profile.reward.diamondCap, diamonds * profile.reward.diamondUnit) + progressBonus;
    const id = this._record({ eventKey: `action:${this.sessionId}:${token.id}`, kind: wrapper ? 'wrapper' : token.observation ? 'observation' : 'action',
      toolName: token.name, actionKey: token.actionKey, contextKey: token.contextKey, target: token.target,
      task: token.task, args: token.args, before: token.before, after, reward, diamonds,
      isAction: !wrapper && !token.observation, safeSuccess: !wrapper && harmless && countsAsProgress,
      outcome: { ...this._clean(result || {}), elapsedMs, speedFactor, observedHealthLoss: token.healthLoss, observedDeaths: token.deaths },
      updatePolicy: !wrapper && !token.observation && !controlError,
    });
    token.finalized = true;
    token.receipt = { experienceId: id, reward, elapsedMs, diamondsEarned: diamonds, healthLost: token.healthLoss, deaths: token.deaths,
      verified: countsAsProgress && harmless,
      ...(assessment.corrected ? { rejectedSuccess: { errorCode: result.errorCode, error: result.error } } : {}),
      health: after?.health ?? null, food: after?.food ?? null, position: after?.position || null, dead: this.dead,
      safety: token.healthLoss || token.deaths ? 'harmful: prioritize survival over resources' : 'no health loss observed' };
    return token.receipt;
  }

  _record(event) {
    const now = new Date(this.now()).toISOString();
    const task = event.task || {};
    const state = event.before || event.after;
    const contextKey = event.contextKey || contextFor(state);
    const actionKey = event.actionKey || event.toolName;
    const eventKey = event.eventKey || `${this.sessionId}:${++this.sequence}`;
    const instruction = this._clean(String(task.instruction || ''));
    const gameMode = event.gameMode
      ? normalizeGameMode(event.gameMode)
      : taskGameMode(task, event.before?.gameMode || event.after?.gameMode || null);
    const data = { event_key: eventKey, scope: this.scope, session_id: this.sessionId, task_id: task.id || null,
      instruction, kind: event.kind, tool_name: event.toolName, game_mode: gameMode, context_key: contextKey, action_key: actionKey,
      args_json: JSON.stringify(this._clean(event.args || {})), before_json: JSON.stringify(event.before || {}),
      after_json: JSON.stringify(event.after || {}), outcome_json: JSON.stringify(this._clean(event.outcome || {})),
      reward: event.reward || 0, diamonds: event.diamonds || 0, health_loss: event.healthLoss || 0,
      deaths: event.deaths || 0, is_action: event.isAction ? 1 : 0, safe_success: event.safeSuccess ? 1 : 0, created_at: now };
    const insert = this.db.transaction(() => {
      const metrics = this.db.prepare('SELECT events FROM brain_metrics WHERE scope=?').get(this.scope) || { events: 0 };
      const inserted = this.db.prepare(`INSERT OR IGNORE INTO brain_experiences
        (event_key,scope,scope_index,session_id,task_id,instruction,kind,tool_name,game_mode,context_key,action_key,args_json,before_json,after_json,outcome_json,reward,diamonds,health_loss,deaths,is_action,safe_success,created_at)
        VALUES (@event_key,@scope,@scope_index,@session_id,@task_id,@instruction,@kind,@tool_name,@game_mode,@context_key,@action_key,@args_json,@before_json,@after_json,@outcome_json,@reward,@diamonds,@health_loss,@deaths,@is_action,@safe_success,@created_at)`)
        .run({ ...data, scope_index: metrics.events + 1 });
      if (!inserted.changes) return null;
      this.db.prepare(`UPDATE brain_metrics SET events=events+1, actions=actions+@is_action,
        safe_actions=safe_actions+(@safe_success*@is_action), diamonds=diamonds+@diamonds, health_lost=health_lost+@health_loss,
        deaths=deaths+@deaths,total_reward=total_reward+@reward WHERE scope=@scope`).run(data);
      const harmState = event.after || event.before;
      if ((data.health_loss || data.deaths) && harmState?.position) {
        this.hazardRevision = (this.hazardRevision || 0) + 1;
        this.db.prepare(`INSERT INTO brain_hazards(scope,dimension,cell_x,cell_z,tool_name,health_lost,deaths,last_seen_at)
          VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(scope,dimension,cell_x,cell_z,tool_name) DO UPDATE SET
          health_lost=health_lost+excluded.health_lost,deaths=deaths+excluded.deaths,last_seen_at=excluded.last_seen_at`)
          .run(this.scope, harmState.dimension, Math.floor(harmState.position.x / 16), Math.floor(harmState.position.z / 16),
            data.tool_name, data.health_loss, data.deaths, now);
      }
      if (event.updatePolicy !== false && event.kind !== 'inventory_change') this._updateValue(event, data, state);
      return inserted.lastInsertRowid;
    });
    const id = insert();
    if (id && (event.reward || event.healthLoss || event.deaths || event.policyReward)) {
      this._writeSkill(contextKey, actionKey, { force: Boolean(event.healthLoss || event.deaths) });
      this.emit('experience', { experienceId: id, kind: event.kind, tool: event.toolName,
        reward: data.reward, diamonds: data.diamonds, healthLost: data.health_loss, deaths: data.deaths });
    }
    return id;
  }

  _updateValue(event, data, state) {
    const previous = this.db.prepare('SELECT * FROM brain_action_values WHERE scope=? AND context_key=? AND action_key=?')
      .get(this.scope, data.context_key, data.action_key);
    const nextContext = contextFor(event.after, this.config.safety?.criticalHealthThreshold);
    const next = this.db.prepare('SELECT MAX(q_value) AS value FROM brain_action_values WHERE scope=? AND context_key=? AND health_lost=0 AND deaths=0')
      .get(this.scope, nextContext)?.value || 0;
    const reward = event.policyReward ?? data.reward;
    const riskHealth = event.policyHealthLoss ?? data.health_loss;
    const riskDeaths = event.policyDeaths ?? data.deaths;
    let q = (previous?.q_value || 0) + 0.2 * (reward + (riskHealth || riskDeaths ? 0 : 0.8 * Math.max(0, next)) - (previous?.q_value || 0));
    const healthLost = (previous?.health_lost || 0) + riskHealth;
    const deaths = (previous?.deaths || 0) + riskDeaths;
    if (healthLost || deaths) q = Math.min(0, q); // Resource bonuses cannot promote known harmful behavior.
    const errCode = String(event.outcome?.errorCode || '').trim();
    const errMsg = String(event.outcome?.error || event.outcome?.pauseReason || '').trim();
    const nextError =
      event.outcome?.ok === false
        ? this._clean([errCode, errMsg].filter(Boolean).join(': ') || 'Action failed').slice(0, 220)
        : event.outcome?.ok === true && event.safeSuccess
          ? ''
          : (previous?.last_error || '');
    const p = state?.position || { x: 0, z: 0 };
    this.db.prepare(`INSERT INTO brain_action_values
      (scope,context_key,action_key,tool_name,target,dimension,cell_x,cell_z,visits,safe_successes,failures,diamonds,health_lost,deaths,total_reward,q_value,instruction,args_json,last_error,last_seen_at)
      VALUES (@scope,@context_key,@action_key,@tool_name,@target,@dimension,@cell_x,@cell_z,1,@safe_success,@failure,@diamonds,@risk_health,@risk_deaths,@value_reward,@q,@instruction,@args_json,@last_error,@created_at)
      ON CONFLICT(scope,context_key,action_key) DO UPDATE SET visits=visits+1,safe_successes=safe_successes+excluded.safe_successes,
        failures=failures+excluded.failures,diamonds=diamonds+excluded.diamonds,health_lost=health_lost+excluded.health_lost,deaths=deaths+excluded.deaths,
        total_reward=total_reward+excluded.total_reward,q_value=excluded.q_value,instruction=excluded.instruction,args_json=excluded.args_json,last_error=excluded.last_error,last_seen_at=excluded.last_seen_at`)
      .run({ ...data, target: event.target || '', dimension: state?.dimension || 'overworld',
        cell_x: Math.floor(p.x / 16), cell_z: Math.floor(p.z / 16), failure: event.outcome?.ok === false ? 1 : 0,
        risk_health: riskHealth, risk_deaths: riskDeaths, value_reward: reward, q, last_error: nextError });
    const stmt = this.db.prepare('INSERT OR IGNORE INTO brain_policy_tokens(scope,token,context_key,action_key) VALUES (?,?,?,?)');
    for (const token of tokens(`${data.tool_name} ${event.target || ''} ${data.instruction}`)) stmt.run(this.scope, token, data.context_key, data.action_key);
  }

  _writeSkill(contextKey, actionKey, { force = false } = {}) {
    if (this.config.learning?.writeSkills === false) return;
    const row = this.db.prepare('SELECT * FROM brain_action_values WHERE scope=? AND context_key=? AND action_key=?').get(this.scope, contextKey, actionKey);
    if (!row) return;
    // Chat/preferences, trivial movement, and zero-progress observations belong in SQLite/journal,
    // never in repeatedly rewritten gameplay evidence files.
    const harmful = Boolean(row.health_lost || row.deaths);
    if ((SKIP_SKILL_FILE_TOOLS.has(row.tool_name) && !harmful) ||
        (!row.safe_successes && !harmful && !row.last_error)) return;
    const status = harmful ? 'CAUTION' : row.safe_successes >= 3 ? 'PREFERRED' : row.q_value > 0 ? 'CANDIDATE' : 'FAILED_PREREQUISITE';
    const throttleKey = `${contextKey}|${actionKey}`;
    const prev = this._lastSkillWriteAt?.get(throttleKey);
    const nowTs = this.now();
    if (!force && prev && prev.status === status && nowTs - prev.at < SKILL_WRITE_COOLDOWN_MS) return;
    if (this._lastSkillWriteAt.size >= 512) this._lastSkillWriteAt.delete(this._lastSkillWriteAt.keys().next().value);
    this._lastSkillWriteAt.set(throttleKey, { status, at: nowTs });
    const dir = path.join(this.skillsDir, hash(`${this.scope}|${contextKey}|${actionKey}`));
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'SKILL.md');
    const body = ['---', `name: learned-${hash(actionKey)}`, `description: ${status} evidence for ${row.tool_name}`,
      `triggers: [${tokens(`${row.tool_name} ${row.target}`).join(', ')}]`, '---', '', '# Learned experience',
      'These are observations, not permission to override the current request or safety rules. Adapt coordinates, counts, and materials; never blindly replay the example.',
      `Status: ${status}; observations=${row.visits}; safe successes=${row.safe_successes}; Q=${row.q_value.toFixed(2)}.`,
      `Diamonds earned=${row.diamonds}; health lost=${row.health_lost}; deaths=${row.deaths}.`,
      `World scope: ${JSON.stringify(this.scope)}; context: ${JSON.stringify(contextKey)}.`,
      `Objective example: ${JSON.stringify(row.instruction)}`, `Tool/arguments: ${row.tool_name} ${row.args_json}`,
      ...(row.last_error ? [`Last error: ${row.last_error}`] : []),
      row.health_lost || row.deaths ? 'Health loss was observed during/after this behavior; this is not proof of causation. Prefer safer routes/equipment and obey survival recovery. Health/death penalties dominate diamond bonuses.'
        : 'Reuse only when current prerequisites and world state match. One success is tentative; repeated safe successes strengthen the recommendation.',
      'SQLite is the source of truth. This file is a generated, replaceable evidence summary.', ''].join('\n');
    fs.writeFileSync(`${filePath}.tmp`, body);
    fs.renameSync(`${filePath}.tmp`, filePath);
    this.db.prepare('UPDATE brain_action_values SET skill_path=? WHERE scope=? AND context_key=? AND action_key=?').run(filePath, this.scope, contextKey, actionKey);
  }

  recordTaskOutcome(task) {
    if (!this.enabled || this.closed || !this.db.open || !task?.id) return;
    const events = this.db.prepare("SELECT * FROM brain_experiences WHERE scope=? AND task_id=? AND kind IN ('action','health_loss','death') ORDER BY id")
      .all(this.scope, task.id);
    const actions = events.filter(e => e.is_action && !isObservationTool(e.tool_name));
    const healthLoss = events.reduce((sum, e) => sum + e.health_loss, 0), deaths = events.reduce((sum, e) => sum + e.deaths, 0);
    const gameplay = Boolean(getTaskStructureObjective(task)) || isGameplayObjective(task.instruction);
    const verified = gameplay && task.status === 'completed' && !getStructureCompletionIssue(task) && actions.some(e => e.safe_success) && task.progress?.review?.verified !== 'warning';
    const profile = getModeProfile(taskGameMode(task));
    const bonus = verified && !healthLoss && !deaths
      ? profile.reward.verifiedTaskBonus
      : gameplay && task.status === 'failed' && actions.length && !healthLoss && !deaths
        ? profile.reward.failedTaskPenalty
        : 0;
    const episodeReturn = events.reduce((sum, e) => sum + e.reward, 0) + bonus;
    const parsedActions = actions.map(e => ({ e, out: JSON.parse(e.outcome_json || '{}') }));
    const steps = parsedActions
      .filter(({ e, out }) => e.safe_success || out.ok === false)
      .map(({ e, out }) => ({
        tool: e.tool_name,
        args: JSON.parse(e.args_json),
        ok: out.ok,
        ...(out.errorCode ? { errorCode: out.errorCode } : {}),
      }));
    const lastFailedOutcome = [...parsedActions].reverse().find(({ out }) => out.ok === false)?.out || null;
    const signature = tokens(task.instruction).sort().join('-');
    const id = this._record({ eventKey: `task:${this.scope}:${task.id}:${task.status}`, kind: 'workflow', toolName: 'workflow',
      actionKey: `workflow:${hash(`${signature}|${steps.map(s => s.tool).join('>')}`)}`, task, args: { steps },
      before: actions[0] ? JSON.parse(actions[0].before_json) : null,
      after: actions.at(-1) ? JSON.parse(actions.at(-1).after_json) : null,
      reward: bonus, policyReward: verified ? episodeReturn : Math.min(-5, episodeReturn), policyHealthLoss: healthLoss, policyDeaths: deaths,
      updatePolicy: gameplay && actions.length > 0,
      safeSuccess: verified && !healthLoss && !deaths,
      outcome: {
        ok: verified,
        status: task.status,
        episodeReturn,
        localReplay: Boolean(verified && task.progress?.localBrainUsed),
        sharedReplay: Boolean(verified && task.progress?.localBrainUsed && task.progress?.localThoughtScope && task.progress.localThoughtScope !== this.scope),
        aiRequests: task.progress?.efficiency?.requests ?? null,
        steps,
        ...(task.status === 'failed' || !verified
          ? {
              errorCode: (task.errorCode && task.errorCode !== 'NO_PROGRESS' ? task.errorCode : lastFailedOutcome?.errorCode || task.errorCode) || '',
              error: task.errorMessage || lastFailedOutcome?.error || '',
            }
          : {}),
      },
    });
    let learning = null;
    if (this.voyager?.enabled) {
      const durationMs = task.createdAt ? Math.max(0, this.now() - (Date.parse(task.createdAt) || this.now())) : 0;
      learning = this.voyager.recordTaskOutcome({ ...task, _experienceHealthLoss: healthLoss, _deaths: Math.max(task._deaths || 0, deaths) }, { reward: episodeReturn, durationMs, recordFailure: Boolean(id) });
    }
    if (this.localThoughts?.isEnabled() && !task._localThoughtSaved) {
      const durationMs = task.createdAt ? Math.max(0, this.now() - (Date.parse(task.createdAt) || this.now())) : 0;
      const savedThought = this.localThoughts.saveFromTask(task, { durationMs });
      if (savedThought) task._localThoughtSaved = true;
    }
    const refreshedSkill = this._safe(() => this.voyager.refreshSkillFiles(task));
    this._safe(() => this.journal.record({ scope: this.scope, task, events, learning: { ...learning, refreshedSkill } }));
    return id;
  }

  findLocalThoughtProcess(instruction, context = {}) {
    if (!this.enabled || this.closed || !this.localThoughts?.isEnabled()) return null;
    return this.localThoughts.findMatch(instruction, context);
  }

  recordLocalThoughtOutcome(thoughtKey, outcome = {}) {
    if (!this.enabled || this.closed || !this.localThoughts?.isEnabled()) return null;
    return this.localThoughts.recordOutcome(thoughtKey, outcome);
  }

  listLocalThoughtProcesses(limit = 20) {
    if (!this.enabled || this.closed || !this.localThoughts?.isEnabled()) return [];
    return this.localThoughts.listThoughts(limit);
  }

  getStats(gameMode = null) {
    const selectedMode = gameMode !== null && gameMode !== undefined ? normalizeGameMode(gameMode) : null;
    const base = selectedMode
      ? this.db.prepare(`SELECT COUNT(*) AS events, COALESCE(SUM(is_action),0) AS actions,
          COALESCE(SUM(safe_success*is_action),0) AS safe_actions, COALESCE(SUM(diamonds),0) AS diamonds,
          COALESCE(SUM(health_loss),0) AS health_lost, COALESCE(SUM(deaths),0) AS deaths,
          COALESCE(SUM(reward),0) AS total_reward
        FROM brain_experiences WHERE scope=? AND game_mode=?`).get(this.scope, selectedMode)
      : this.db.prepare('SELECT * FROM brain_metrics WHERE scope=?').get(this.scope) ||
        { events: 0, actions: 0, safe_actions: 0, diamonds: 0, health_lost: 0, deaths: 0, total_reward: 0 };
    return {
      ...base,
      feedback: this.db.prepare(`SELECT
        COALESCE(SUM(CASE WHEN kind='policy_block' THEN 1 ELSE 0 END),0) AS retryBlocks,
        COALESCE(SUM(CASE WHEN json_extract(outcome_json,'$.evidence.claimedOk')=1 THEN 1 ELSE 0 END),0) AS rejectedOutputClaims,
        COALESCE(SUM(CASE WHEN json_extract(outcome_json,'$.learningAudit.version') IS NOT NULL THEN 1 ELSE 0 END),0) AS auditedClaims,
        COALESCE(SUM(CASE WHEN kind='workflow' AND json_extract(outcome_json,'$.localReplay')=1 AND json_extract(outcome_json,'$.aiRequests')=0 THEN 1 ELSE 0 END),0) AS zeroModelReplays,
        COALESCE(SUM(CASE WHEN kind='workflow' AND json_extract(outcome_json,'$.sharedReplay')=1 THEN 1 ELSE 0 END),0) AS sharedReplays
        FROM brain_experiences WHERE scope=? AND (? IS NULL OR game_mode=?)`).get(this.scope, selectedMode, selectedMode),
      ...(selectedMode ? { game_mode: selectedMode } : {}),
      ...(this.smartBrain ? { smartBrain: this.smartBrain.getCompactSummary() } : {}),
      ...(this.voyager?.enabled ? { voyager: this.voyager.getStats() } : {}),
      ...(this.localThoughts?.isEnabled() ? { localThoughts: this.localThoughts.getStats() } : {}),
    };
  }

  close() {
    if (this.closed) return;
    for (const token of [...this.active.values()].reverse()) {
      this._safe(() => this.finishAction(token, { ok: false, errorCode: 'CANCELLED', error: 'Application stopped.' }, { bot: this.attached }));
    }
    const task = this.getTask();
    if (task && !['completed', 'failed', 'cancelled'].includes(task.status)) {
      this._safe(() => this.recordTaskOutcome({ ...task, status: 'cancelled' }));
    }
    this.detachBot();
    this.closed = true;
  }

  /**
   * Read-only feedback summary used by local routines to actually act on
   * recorded Q-values and failure rates (deprioritizing or cooling down
   * repeatedly failing actions while never blocking emergency responses).
   */
  getActionFeedback(toolName, target = '', { bot = null, dimension = null, gameMode = null } = {}) {
    const neutral = { visits: 0, safeSuccesses: 0, failures: 0, avgQ: 0, shouldDeprioritize: false, shouldCoolDown: false };
    if (!this.enabled || this.closed || !this.db?.open || NON_FAULT_EMERGENCY_TOOLS.has(toolName)) return neutral;
    const ctx = liveContext(bot, this.config);
    const dim = dimension || ctx.dimension || 'overworld';
    const mode = gameMode || ctx.gameMode || 'survival';
    try {
      const biome = bot ? (biomeAt(bot)?.name || '').toLowerCase().replace(/^minecraft:/, '') : '';
      const rows = this.db.prepare(`SELECT visits, safe_successes, failures, q_value, context_key, last_seen_at FROM brain_action_values
        WHERE scope=? AND tool_name=? AND target=? AND dimension=? AND context_key LIKE ?
        ORDER BY last_seen_at DESC LIMIT 20`)
        .all(this.scope, toolName, String(target || ''), dim, `%|mode:${mode}`);
      if (!rows.length) return neutral;
      const biomeRows = biome ? rows.filter(r => r.context_key.includes(`|${biome}|`)) : [];
      const active = biomeRows.length ? biomeRows : rows;
      const visits = active.reduce((s, r) => s + r.visits, 0);
      const safeSuccesses = active.reduce((s, r) => s + r.safe_successes, 0);
      const failures = active.reduce((s, r) => s + r.failures, 0);
      const avgQ = active.reduce((s, r) => s + r.q_value * r.visits, 0) / Math.max(1, visits);
      const successRate = visits > 0 ? safeSuccesses / visits : 0.5;
      const recentCutoff = this.now() - 120000;
      const recentlySeen = active.some(r => Date.parse(r.last_seen_at) >= recentCutoff);
      return {
        visits,
        safeSuccesses,
        failures,
        successRate: Math.round(successRate * 100) / 100,
        avgQ: Math.round(avgQ * 100) / 100,
        shouldDeprioritize: avgQ < 0 && failures > safeSuccesses,
        shouldCoolDown: recentlySeen && failures >= 3 && avgQ < -0.5 && safeSuccesses === 0,
      };
    } catch (_) {
      return neutral;
    }
  }

  /**
   * Score/rank candidate targets using learned biome-generalized Q-values plus
   * an exploration bonus for under-tried choices (UCB-like bonus).
   */
  rankTargets(toolName, targets = [], { bot = null, dimension = null, gameMode = null } = {}) {
    return targets.map(target => {
      const fb = this.getActionFeedback(toolName, target, { bot, dimension, gameMode });
      // Under-explored options get a gentle optimism bonus so the bot discovers what works.
      const exploreBonus = fb.visits === 0 ? 0.6 : Math.min(0.6, 1.2 / Math.sqrt(fb.visits + 1));
      const score = fb.avgQ + (fb.successRate ?? 0.5) * 1.5 + exploreBonus - (fb.shouldCoolDown ? 5 : 0);
      return { target, score: Math.round(score * 100) / 100, ...fb };
    }).sort((a, b) => b.score - a.score);
  }

  listSkills(limit = 15) {
    return this.db.prepare(`SELECT tool_name,target,visits,safe_successes,q_value,health_lost,deaths,skill_path
      FROM brain_action_values WHERE scope=? AND skill_path IS NOT NULL
      AND tool_name NOT IN ('send_chat','remember_fact','save_location','run_checklist')
      ORDER BY last_seen_at DESC LIMIT ?`).all(this.scope, limit);
  }

  getLearningCurve(limit = 20, { gameMode = null } = {}) {
    const selectedMode = gameMode !== null && gameMode !== undefined ? normalizeGameMode(gameMode) : null;
    if (selectedMode) {
      return this.db.prepare(`SELECT CAST((scope_index-1)/50 AS INTEGER)+1 AS batch,COUNT(*) AS experiences,
        SUM(is_action) AS actions,SUM(safe_success*is_action) AS safe_actions,SUM(reward) AS reward,
        SUM(diamonds) AS diamonds,SUM(health_loss) AS health_lost,SUM(deaths) AS deaths
        FROM brain_experiences WHERE scope=? AND game_mode=? GROUP BY batch ORDER BY batch DESC LIMIT ?`)
        .all(this.scope, selectedMode, limit).reverse();
    }
    return this.db.prepare(`SELECT CAST((scope_index-1)/50 AS INTEGER)+1 AS batch,COUNT(*) AS experiences,
      SUM(is_action) AS actions,SUM(safe_success*is_action) AS safe_actions,SUM(reward) AS reward,
      SUM(diamonds) AS diamonds,SUM(health_loss) AS health_lost,SUM(deaths) AS deaths
      FROM brain_experiences WHERE scope=? GROUP BY batch ORDER BY batch DESC LIMIT ?`).all(this.scope, limit).reverse();
  }

  getRelevantContext({ query = '', position = null, dimension = 'overworld', stateSnapshot = null, limit = 4 } = {}) {
    if (!this.enabled) return null;
    const queryTokens = tokens(query);
    let candidates = [];
    if (queryTokens.length) {
      candidates = this.db.prepare(`SELECT DISTINCT p.* FROM brain_action_values p JOIN brain_policy_tokens t
        ON p.scope=t.scope AND p.context_key=t.context_key AND p.action_key=t.action_key
        WHERE p.scope=? AND t.token IN (${queryTokens.map(() => '?').join(',')}) ORDER BY p.last_seen_at DESC LIMIT 80`).all(this.scope, ...queryTokens);
    }
    const mode = liveContext({ game: { gameMode: stateSnapshot?.gameMode } }).gameMode;
    const recentFailures = this.db.prepare(`SELECT * FROM brain_action_values
      WHERE scope=? AND failures > 0 AND last_error != ''
      ORDER BY last_seen_at DESC LIMIT 20`).all(this.scope);
    const seenKeys = new Set(candidates.map(r => `${r.context_key}|${r.action_key}`));
    for (const f of recentFailures) {
      if (mode && !f.context_key.endsWith(`|mode:${mode}`)) continue;
      const k = `${f.context_key}|${f.action_key}`;
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        candidates.push(f);
      }
    }
    const score = row => {
      const overlap = queryTokens.reduce((n, token) => n + (`${row.instruction} ${row.tool_name} ${row.target} ${row.last_error || ''}`.toLowerCase().includes(token) ? 2 : 0), 0);
      const failureSignal = row.failures > 0 && row.last_error ? Math.min(2.5, 1 + row.failures * 0.5) : 0;
      return overlap + Math.min(3, Math.log1p(row.visits)) +
        (row.deaths || row.health_lost ? 3 : row.safe_successes >= 2 ? 3 + Math.min(2, Math.max(0, row.q_value) / 10) : Math.max(failureSignal, Math.min(1, Math.max(0, row.q_value) / 10)));
    };
    const filtered = candidates.filter(row =>
      (!mode || row.context_key.endsWith(`|mode:${mode}`)) &&
      !isObservationTool(row.tool_name) &&
      !['send_chat', 'remember_fact', 'save_location', 'run_checklist'].includes(row.tool_name) &&
      (row.safe_successes > 0 || row.failures > 0 || row.health_lost > 0 || row.deaths > 0 ||
        (mode === 'creative' && RESOURCE_GATHERING_TOOLS.has(row.tool_name)))
    );
    const profile = getModeProfile(mode || 'survival');
    const lessons = filtered.sort((a, b) => score(b) - score(a)).slice(0, limit).map(row => {
      const recommendation = row.deaths || row.health_lost
        ? 'caution: harm observed; use safer alternatives'
        : row.safe_successes >= 3 && row.q_value > 0
          ? 'repeated safe success'
          : row.failures >= 2 && row.q_value < 0
            ? `avoid repeating: failed ${row.failures}x (q=${Math.round(row.q_value * 100) / 100})${row.last_error ? ` — ${row.last_error}` : ''}`
            : row.failures > 0 && row.last_error && row.q_value < 0
              ? `caution: ${row.last_error}`
              : row.safe_successes > 0
                ? 'tentative evidence'
                : row.last_error
                  ? `caution: ${row.last_error}`
                  : 'caution: failed prerequisite or unverified';
      return {
        tool: row.tool_name, target: row.target, q: Math.round(row.q_value * 100) / 100, observations: row.visits,
        safeSuccesses: row.safe_successes, failures: row.failures, healthLost: row.health_lost, deaths: row.deaths,
        recommendation: profile.creative && RESOURCE_GATHERING_TOOLS.has(row.tool_name)
          ? 'creative mode: unlimited materials; reward building/verification progress instead'
          : recommendation,
        ...(row.last_error ? { lastError: row.last_error } : {}),
        context: row.context_key, example: row.instruction.slice(0, 160), skillPath: row.skill_path,
        exampleWorkflow: (JSON.parse(row.args_json).steps || []).slice(0, 8).map(step => ({ tool: step.tool, ok: step.ok,
          ...(step.errorCode ? { errorCode: step.errorCode } : {}),
          args: Object.fromEntries(Object.entries(step.args || {}).filter(([key]) =>
            ['blockType', 'itemName', 'filename', 'template', 'count', 'width', 'length', 'height', 'material', 'pattern', 'destination', 'mode'].includes(key))) })),
      };
    });
    const hazards = position ? this.db.prepare(`SELECT tool_name,cell_x,cell_z,health_lost,deaths FROM brain_hazards
      WHERE scope=? AND dimension=? AND cell_x BETWEEN ? AND ? AND cell_z BETWEEN ? AND ? AND (health_lost>0 OR deaths>0)
      ORDER BY deaths DESC,health_lost DESC LIMIT 3`).all(this.scope, dimension, Math.floor(position.x / 16) - 1,
      Math.floor(position.x / 16) + 1, Math.floor(position.z / 16) - 1, Math.floor(position.z / 16) + 1) : [];
    const voyagerCtx = this.voyager?.enabled
      ? this.voyager.getPromptContext({ query, stateSnapshot, limit: 3 })
      : null;
    return {
      mode: 'observational tabular Q-learning (CPU) + SmartBrainLib + Voyager',
      gameMode: profile.mode,
      materialsMatter: profile.materialsMatter,
      safetyPriority: profile.materialsMatter
        ? 'Health loss/death outweigh diamonds. Follow the current objective; never farm reward via transfers or risky experiments.'
        : 'Creative mode: materials are unlimited and resource gain is not progress; verify placement/construction instead.',
      ...(this.smartBrain ? { smartBrain: this.smartBrain.getCompactSummary() } : {}),
      ...(voyagerCtx ? { voyager: voyagerCtx } : {}),
      lessons,
      nearbyHazards: hazards,
    };
  }
}

module.exports = { ExperienceBrain, captureLearningState, contextFor };
