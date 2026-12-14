'use strict';
const { isCreative } = require('../bot/creative');

/**
 * SmartBrainLib-inspired brain runtime for autonomous Mineflayer agents.
 *
 * Implements the core architecture from SmartBrainLib:
 * - Expirable typed working memory (MemoryRegistry / forgetOutdatedMemories)
 * - Rate-limited ExtendedSensors feeding typed memory slots
 * - ExtendedBehaviour lifecycle (startCondition, stopIf, runFor, cooldownFor, memoryRequirements)
 * - Composable behaviour groups (FirstApplicableBehaviour, AllApplicableBehaviours, SequentialBehaviour)
 * - Priority Activity scheduling & SmartBrainSchedule (health/threat/work/idle + always-active CORE)
 */

const MEMORY_TYPES = Object.freeze({
  HURT_BY_ENTITY: 'hurt_by_entity',
  NEARBY_HOSTILES: 'nearby_hostiles',
  IMMEDIATE_THREATS: 'immediate_threats',
  INCOMING_PROJECTILES: 'incoming_projectiles',
  NEARBY_PLAYERS: 'nearby_players',
  NEARBY_ITEMS: 'nearby_items',
  NEARBY_STATIONS: 'nearby_stations',
  IN_FLUID_OR_HAZARD: 'in_fluid_or_hazard',
  TARGET_UNREACHABLE: 'target_unreachable',
  CANT_REACH_WALK_TARGET_SINCE: 'cant_reach_walk_target_since',
  ACTIVE_THREAT_RESPONSE: 'active_threat_response',
});

const MEMORY_STATUS = Object.freeze({
  PRESENT: 'VALUE_PRESENT',
  ABSENT: 'VALUE_ABSENT',
  REGISTERED: 'REGISTERED',
});

const ACTIVITIES = Object.freeze({
  CORE: 'CORE',
  SURVIVAL: 'SURVIVAL',
  DEFEND: 'DEFEND',
  WORK: 'WORK',
  IDLE: 'IDLE',
});

const DEFAULT_ACTIVITY_PRIORITY = Object.freeze({
  [ACTIVITIES.SURVIVAL]: 100,
  [ACTIVITIES.DEFEND]: 80,
  [ACTIVITIES.WORK]: 40,
  [ACTIVITIES.IDLE]: 10,
});

/**
 * SmartBrainSchedule models activity scheduling by thresholds (health, time of day, or custom predicates).
 */
class SmartBrainSchedule {
  constructor() {
    this._rules = [];
  }

  static byHealthThreshold(entries = []) {
    const schedule = new SmartBrainSchedule();
    const sorted = [...entries].sort((a, b) => a.maxHealth - b.maxHealth);
    schedule.addRule({
      name: 'health_threshold',
      priority: 100,
      evaluate: ({ bot }) => {
        if (isCreative(bot) || bot?.game?.gameMode === 'spectator') return null;
        const hp = Number(bot?.health ?? 20);
        for (const item of sorted) {
          if (hp <= item.maxHealth) return item.activity;
        }
        return null;
      },
    });
    return schedule;
  }

  addRule({ name, priority = 50, evaluate }) {
    if (typeof evaluate === 'function') {
      this._rules.push({ name: name || 'rule', priority, evaluate });
      this._rules.sort((a, b) => b.priority - a.priority);
    }
    return this;
  }

  getScheduledActivity(ctx) {
    for (const rule of this._rules) {
      const activity = rule.evaluate(ctx);
      if (activity) return activity;
    }
    return null;
  }
}

/**
 * Rate-limited sensor inspired by SmartBrainLib ExtendedSensor.
 */
class ExtendedSensor {
  constructor({
    name,
    scanRateMs = 500,
    memoriesUsed = [],
    onlyScanIf = null,
    sense,
  }) {
    this.name = name || 'ExtendedSensor';
    this.scanRateMs = Math.max(0, Number(scanRateMs) || 0);
    this.memoriesUsed = Array.isArray(memoriesUsed) ? memoriesUsed : [];
    this.onlyScanIf = onlyScanIf;
    this._senseFn = sense;
    this._nextScanAt = 0;
  }

  doTick(ctx, now = Date.now()) {
    if (now < this._nextScanAt) return false;
    if (typeof this.onlyScanIf === 'function' && !this.onlyScanIf(ctx)) {
      return false;
    }
    this._nextScanAt = now + this.scanRateMs;
    if (typeof this._senseFn === 'function') {
      this._senseFn(ctx, now);
    }
    return true;
  }

  reset() {
    this._nextScanAt = 0;
  }
}

/**
 * Priority behaviour unit modeled after SmartBrainLib ExtendedBehaviour.
 */
class ExtendedBehaviour {
  constructor({
    name,
    startCondition = null,
    stopIf = null,
    runForMs = 0,
    cooldownMs = 0,
    memoryRequirements = null,
    whenStarting = null,
    tick = null,
    whenStopping = null,
  } = {}) {
    this.name = name || 'ExtendedBehaviour';
    this.startCondition = startCondition;
    this.stopIf = stopIf;
    this.runForMs = Math.max(0, Number(runForMs) || 0);
    this.cooldownMs = Math.max(0, Number(cooldownMs) || 0);
    this.memoryRequirements = memoryRequirements || {};
    this._whenStarting = whenStarting;
    this._tick = tick;
    this._whenStopping = whenStopping;

    this.status = 'STOPPED';
    this._endAt = 0;
    this._cooldownUntil = 0;
    this._inFlight = false;
  }

  isRunning() {
    return this.status === 'RUNNING';
  }

  hasRequiredMemories(brain) {
    for (const [memType, requiredStatus] of Object.entries(this.memoryRequirements)) {
      const present = brain.hasMemory(memType);
      if (requiredStatus === MEMORY_STATUS.PRESENT && !present) return false;
      if (requiredStatus === MEMORY_STATUS.ABSENT && present) return false;
    }
    return true;
  }

  canStart(ctx, now = Date.now()) {
    if (this._inFlight) return false;
    if (now < this._cooldownUntil) return false;
    if (!this.hasRequiredMemories(ctx.brain)) return false;
    if (typeof this.startCondition === 'function' && !this.startCondition(ctx)) {
      return false;
    }
    return true;
  }

  shouldKeepRunning(ctx, now = Date.now()) {
    if (!this.hasRequiredMemories(ctx.brain)) return false;
    if (this._endAt > 0 && now >= this._endAt) return false;
    if (typeof this.stopIf === 'function' && this.stopIf(ctx)) return false;
    return true;
  }

  tryStart(ctx, now = Date.now()) {
    if (this.status === 'RUNNING') return true;
    if (!this.canStart(ctx, now)) return false;

    this.status = 'RUNNING';
    this._endAt = this.runForMs > 0 ? now + this.runForMs : 0;

    if (typeof this._whenStarting === 'function') {
      const res = this._whenStarting(ctx, now);
      if (res && typeof res.then === 'function') {
        this._inFlight = true;
        res
          .catch(() => {})
          .finally(() => {
            this._inFlight = false;
          });
      }
    }
    return true;
  }

  tickOrStop(ctx, now = Date.now()) {
    if (this.status !== 'RUNNING') return false;
    if (!this.shouldKeepRunning(ctx, now)) {
      this.stop(ctx, now);
      return false;
    }

    if (typeof this._tick === 'function' && !this._inFlight) {
      const res = this._tick(ctx, now);
      if (res && typeof res.then === 'function') {
        this._inFlight = true;
        res
          .catch(() => {})
          .finally(() => {
            this._inFlight = false;
          });
      }
    }
    return true;
  }

  stop(ctx, now = Date.now()) {
    if (this.status !== 'RUNNING') return;
    this.status = 'STOPPED';
    this._endAt = 0;
    if (this.cooldownMs > 0) {
      this._cooldownUntil = now + this.cooldownMs;
    }
    if (typeof this._whenStopping === 'function') {
      try {
        const res = this._whenStopping(ctx, now);
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
      } catch (_err) {
        // Ignore cleanup errors
      }
    }
  }
}

/**
 * Composite behaviour group: runs only the first applicable child behaviour in priority order.
 */
class FirstApplicableBehaviour {
  constructor(behaviours = [], { name = 'FirstApplicableBehaviour' } = {}) {
    this.name = name;
    this.behaviours = behaviours.filter(Boolean);
    this.activeChild = null;
  }

  isRunning() {
    return Boolean(this.activeChild && this.activeChild.isRunning());
  }

  getRunningNames() {
    return this.isRunning() ? [this.activeChild.name] : [];
  }

  tick(ctx, now = Date.now()) {
    if (this.activeChild && this.activeChild.isRunning()) {
      const kept = this.activeChild.tickOrStop(ctx, now);
      if (kept) return [this.activeChild.name];
      this.activeChild = null;
    }

    for (const behaviour of this.behaviours) {
      if (behaviour.tryStart(ctx, now)) {
        this.activeChild = behaviour;
        behaviour.tickOrStop(ctx, now);
        return behaviour.isRunning() ? [behaviour.name] : [];
      }
    }
    return [];
  }

  stop(ctx, now = Date.now()) {
    if (this.activeChild) {
      this.activeChild.stop(ctx, now);
      this.activeChild = null;
    }
    for (const b of this.behaviours) {
      if (b.isRunning()) b.stop(ctx, now);
    }
  }
}

/**
 * Composite behaviour group: ticks every applicable child behaviour in parallel.
 */
class AllApplicableBehaviours {
  constructor(behaviours = [], { name = 'AllApplicableBehaviours' } = {}) {
    this.name = name;
    this.behaviours = behaviours.filter(Boolean);
  }

  isRunning() {
    return this.behaviours.some((b) => b.isRunning());
  }

  getRunningNames() {
    return this.behaviours.filter((b) => b.isRunning()).map((b) => b.name);
  }

  tick(ctx, now = Date.now()) {
    const active = [];
    for (const behaviour of this.behaviours) {
      if (behaviour.isRunning()) {
        if (behaviour.tickOrStop(ctx, now)) active.push(behaviour.name);
      } else if (behaviour.tryStart(ctx, now)) {
        if (behaviour.tickOrStop(ctx, now)) active.push(behaviour.name);
      }
    }
    return active;
  }

  stop(ctx, now = Date.now()) {
    for (const b of this.behaviours) {
      if (b.isRunning()) b.stop(ctx, now);
    }
  }
}

/**
 * Composite behaviour group: runs behaviours sequentially until all finish or resetIf fires.
 */
class SequentialBehaviour {
  constructor(behaviours = [], { name = 'SequentialBehaviour', resetIf = null } = {}) {
    this.name = name;
    this.behaviours = behaviours.filter(Boolean);
    this.resetIf = resetIf;
    this.runningIndex = -1;
  }

  isRunning() {
    return this.runningIndex >= 0 && this.runningIndex < this.behaviours.length;
  }

  getRunningNames() {
    if (!this.isRunning()) return [];
    const cur = this.behaviours[this.runningIndex];
    return cur?.isRunning() ? [cur.name] : [];
  }

  tick(ctx, now = Date.now()) {
    if (typeof this.resetIf === 'function' && this.resetIf(ctx)) {
      this.stop(ctx, now);
      return [];
    }

    if (this.runningIndex < 0) {
      this.runningIndex = 0;
    }

    while (this.runningIndex < this.behaviours.length) {
      const current = this.behaviours[this.runningIndex];
      if (!current.isRunning()) {
        if (!current.tryStart(ctx, now)) {
          this.stop(ctx, now);
          return [];
        }
      }
      const stillRunning = current.tickOrStop(ctx, now);
      if (stillRunning) {
        return [current.name];
      }
      this.runningIndex += 1;
    }

    this.runningIndex = -1;
    return [];
  }

  stop(ctx, now = Date.now()) {
    if (this.runningIndex >= 0 && this.runningIndex < this.behaviours.length) {
      this.behaviours[this.runningIndex]?.stop(ctx, now);
    }
    this.runningIndex = -1;
  }
}

/**
 * SmartBrain orchestrator managing typed expirable working memory, sensors,
 * priority activities, and reflex behaviours for the Mineflayer bot.
 */
class SmartBrain {
  constructor({
    config = {},
    logger = null,
    getTask = () => null,
    minTickIntervalMs = 150,
    now = Date.now,
  } = {}) {
    this.config = config;
    this.logger = logger;
    this.getTask = getTask;
    this.minTickIntervalMs = Math.max(40, Number(minTickIntervalMs) || 150);
    this.now = now;
    this.enabled = config?.learning?.smartBrainEnabled !== false;

    this.memories = new Map();
    this.sensors = [];
    this.coreGroup = new AllApplicableBehaviours([], { name: 'CoreBehaviours' });
    this.activities = new Map();
    this.activityPriorities = { ...DEFAULT_ACTIVITY_PRIORITY };
    this.schedule = new SmartBrainSchedule();

    this.currentActivity = ACTIVITIES.IDLE;
    this.bot = null;
    this._lastTickAt = 0;
    this._tickCount = 0;
    this._runningNames = [];
  }

  attachBot(bot) {
    this.bot = bot || null;
    this._lastTickAt = 0;
    for (const sensor of this.sensors) {
      sensor.reset();
    }
  }

  detachBot() {
    const ctx = this._buildContext(this.now());
    this.coreGroup.stop(ctx, this.now());
    for (const group of this.activities.values()) {
      group.stop(ctx, this.now());
    }
    this.memories.clear();
    this._runningNames = [];
    this.bot = null;
  }

  addSensor(sensor) {
    if (sensor) this.sensors.push(sensor);
    return this;
  }

  setCoreBehaviours(behaviours) {
    this.coreGroup =
      behaviours instanceof AllApplicableBehaviours || behaviours instanceof FirstApplicableBehaviour
        ? behaviours
        : new AllApplicableBehaviours(behaviours, { name: 'CoreBehaviours' });
    return this;
  }

  addActivity(activityName, behaviourGroup, priority = null) {
    this.activities.set(activityName, behaviourGroup);
    if (Number.isFinite(priority)) {
      this.activityPriorities[activityName] = priority;
    }
    return this;
  }

  setSchedule(schedule) {
    if (schedule) this.schedule = schedule;
    return this;
  }

  setMemory(type, value, ttlMs = null) {
    const timestamp = this.now();
    this.memories.set(type, {
      type,
      value,
      updatedAt: timestamp,
      expiresAt: ttlMs && ttlMs > 0 ? timestamp + ttlMs : null,
    });
    return value;
  }

  getMemory(type) {
    const slot = this.memories.get(type);
    if (!slot) return undefined;
    if (slot.expiresAt !== null && this.now() >= slot.expiresAt) {
      this.memories.delete(type);
      return undefined;
    }
    return slot.value;
  }

  hasMemory(type) {
    return this.getMemory(type) !== undefined;
  }

  eraseMemory(type) {
    this.memories.delete(type);
  }

  forgetOutdatedMemories(now = this.now()) {
    for (const [type, slot] of this.memories.entries()) {
      if (slot.expiresAt !== null && now >= slot.expiresAt) {
        this.memories.delete(type);
      }
    }
  }

  markUnreachableTarget(pos, reason = 'UNREACHABLE', ttlMs = 45000) {
    if (!pos) return;
    const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    const existing = this.getMemory(MEMORY_TYPES.TARGET_UNREACHABLE) || {};
    const now = this.now();
    const cleaned = {};
    for (const [k, entry] of Object.entries(existing)) {
      if (entry && entry.expiresAt > now) {
        cleaned[k] = entry;
      }
    }
    cleaned[key] = {
      x: Math.floor(pos.x),
      y: Math.floor(pos.y),
      z: Math.floor(pos.z),
      reason: String(reason || 'UNREACHABLE').slice(0, 120),
      expiresAt: now + Math.max(5000, Number(ttlMs) || 45000),
    };
    this.setMemory(MEMORY_TYPES.TARGET_UNREACHABLE, cleaned, Math.max(5000, Number(ttlMs) || 45000));
  }

  isTargetUnreachable(pos) {
    if (!pos) return false;
    const map = this.getMemory(MEMORY_TYPES.TARGET_UNREACHABLE);
    if (!map) return false;
    const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    const entry = map[key];
    return Boolean(entry && entry.expiresAt > this.now());
  }

  notifyHurt({ attacker = null, health = null } = {}) {
    if (!this.enabled) return;
    const now = this.now();
    if (attacker && attacker.id) {
      this.setMemory(
        MEMORY_TYPES.HURT_BY_ENTITY,
        {
          id: attacker.id,
          name: attacker.name || 'hostile',
          type: attacker.type || 'hostile',
          recordedAt: now,
        },
        8000
      );
    } else if (health !== null) {
      this.setMemory(
        MEMORY_TYPES.HURT_BY_ENTITY,
        { id: null, name: 'environment', type: 'environment', recordedAt: now },
        4000
      );
    }
    // Immediate priority tick on damage (SmartBrain instant reaction)
    if (this.bot && this.bot.entity) {
      this.tick(now, { force: true });
    }
  }

  _buildContext(now) {
    return {
      bot: this.bot,
      brain: this,
      config: this.config,
      logger: this.logger,
      task: typeof this.getTask === 'function' ? this.getTask() : null,
      now,
    };
  }

  updateCurrentActivity(ctx, now = this.now()) {
    const candidates = new Set([ACTIVITIES.IDLE]);
    const survivalMode = !isCreative(ctx.bot) && ctx.bot?.game?.gameMode !== 'spectator';
    const scheduled = this.schedule.getScheduledActivity(ctx);
    if (scheduled && this.activities.has(scheduled) && (survivalMode || ![ACTIVITIES.SURVIVAL, ACTIVITIES.DEFEND].includes(scheduled))) {
      candidates.add(scheduled);
    }
    if (ctx.task) {
      candidates.add(ACTIVITIES.WORK);
    }

    const hazard = this.getMemory(MEMORY_TYPES.IN_FLUID_OR_HAZARD);
    const immediateThreats = this.getMemory(MEMORY_TYPES.IMMEDIATE_THREATS) || [];
    const projectiles = this.getMemory(MEMORY_TYPES.INCOMING_PROJECTILES) || [];
    const hurtBy = this.getMemory(MEMORY_TYPES.HURT_BY_ENTITY);
    const criticalHp = this.config?.safety?.criticalHealthThreshold ?? 5;

    const hasCreeperThreat = immediateThreats.some(
      (t) => String(t.name || '').toLowerCase() === 'creeper' && t.distance <= 4.5
    );
    if (survivalMode && ((this.bot?.health ?? 20) <= criticalHp || hazard?.inLava || hazard?.inFire || hasCreeperThreat)) {
      if (this.activities.has(ACTIVITIES.SURVIVAL)) {
        candidates.add(ACTIVITIES.SURVIVAL);
      }
    }

    if (survivalMode && (projectiles.length > 0 || hurtBy)) {
      if (this.activities.has(ACTIVITIES.DEFEND)) {
        candidates.add(ACTIVITIES.DEFEND);
      }
    }

    let chosen = ACTIVITIES.IDLE;
    let bestPrio = -Infinity;
    for (const act of candidates) {
      const p = this.activityPriorities[act] ?? 0;
      if (p > bestPrio && (this.activities.has(act) || act === ACTIVITIES.IDLE || act === ACTIVITIES.WORK)) {
        bestPrio = p;
        chosen = act;
      }
    }

    if (chosen !== this.currentActivity) {
      const prevGroup = this.activities.get(this.currentActivity);
      if (prevGroup) prevGroup.stop(ctx, now);
      this.currentActivity = chosen;
    }
    return this.currentActivity;
  }

  tick(now = this.now(), { force = false } = {}) {
    if (!this.enabled || !this.bot || !this.bot.entity) return null;
    if (!force && now - this._lastTickAt < this.minTickIntervalMs) {
      return null;
    }
    this._lastTickAt = now;
    this._tickCount += 1;

    const ctx = this._buildContext(now);

    // 1. SmartBrain phase 1: expire stale working memory
    this.forgetOutdatedMemories(now);

    // 2. SmartBrain phase 2: run ready sensors
    for (const sensor of this.sensors) {
      try {
        sensor.doTick(ctx, now);
      } catch (err) {
        this.logger?.debug?.(`SmartBrain sensor "${sensor.name}" failed: ${err.message}`);
      }
    }

    // 3. SmartBrain phase 3: update highest-priority activity
    this.updateCurrentActivity(ctx, now);

    // 4. SmartBrain phase 4: tick CORE always + active activity behaviours
    const coreRunning = this.coreGroup.tick(ctx, now);
    const activityGroup = this.activities.get(this.currentActivity);
    const actRunning = activityGroup ? activityGroup.tick(ctx, now) : [];
    this._runningNames = [...new Set([...coreRunning, ...actRunning])];

    return {
      activity: this.currentActivity,
      runningBehaviours: this._runningNames,
    };
  }

  getCompactSummary() {
    const now = this.now();
    this.forgetOutdatedMemories(now);
    const hostiles = this.getMemory(MEMORY_TYPES.NEARBY_HOSTILES) || [];
    const projectiles = this.getMemory(MEMORY_TYPES.INCOMING_PROJECTILES) || [];
    const hazard = this.getMemory(MEMORY_TYPES.IN_FLUID_OR_HAZARD) || null;
    const hurtBy = this.getMemory(MEMORY_TYPES.HURT_BY_ENTITY) || null;
    const stations = this.getMemory(MEMORY_TYPES.NEARBY_STATIONS) || [];
    const items = this.getMemory(MEMORY_TYPES.NEARBY_ITEMS) || [];
    const unreachableMap = this.getMemory(MEMORY_TYPES.TARGET_UNREACHABLE) || {};

    return {
      enabled: this.enabled,
      activity: this.currentActivity,
      ticks: this._tickCount,
      runningBehaviours: [...this._runningNames],
      hurtBy: hurtBy ? hurtBy.name : null,
      nearbyHostiles: hostiles.slice(0, 4).map((h) => ({ name: h.name, distance: h.distance })),
      incomingProjectiles: projectiles.length,
      inHazard: Boolean(hazard?.inLava || hazard?.inFire || hazard?.inWater),
      nearbyStations: stations.slice(0, 5),
      nearbyItemsCount: items.length,
      unreachableTargets: Object.keys(unreachableMap).length,
    };
  }
}

module.exports = {
  MEMORY_TYPES,
  MEMORY_STATUS,
  ACTIVITIES,
  SmartBrainSchedule,
  ExtendedSensor,
  ExtendedBehaviour,
  FirstApplicableBehaviour,
  AllApplicableBehaviours,
  SequentialBehaviour,
  SmartBrain,
};
