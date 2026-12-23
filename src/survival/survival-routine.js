'use strict';

const fs = require('fs');
const path = require('path');
const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { gameModeFrom } = require('../utils/game-mode');
const { evaluateSurvivalState, checkBlockBreakPermission } = require('../utils/safety');
const { findBestFoodInInventory } = require('../bot/events');
const { createLearnedRiskCost } = require('../bot/learned-navigation-risk');
const { FUEL_ITEMS } = require('../planning/crafting-planner');
const { urgentThreats, visibleThreat, safeFeet } = require('./threats');
const { FOOD_DROPS, findFoodAnimal } = require('./food-hunting');
const { WOOL_COLORS, isOverworld, canSleepNow, sheepWool } = require('./night-survival');
const { preferWalkableBlocks, logReachableFrom, logApproaches } = require('../tools/mining');
const { navigationFailure } = require('../bot/navigation-failures');
const { rankWalkRoutes, routeKey } = require('./route-probe');
const { SurvivalCamp } = require('./camp');
const { SurvivalScoreboard } = require('./run-scoreboard');
const { progressionJob } = require('./progression-jobs');
const { VillageStart } = require('./village-start');
const { biomeAt, nearbyBiomes } = require('./biome');
const { readyFoodPoints } = require('./meal-reserve');
const { buildSpatialSnapshot } = require('../tools/perception');
const { ExplorationMap } = require('../memory/exploration-map');
const { isNaturalTerrainBlock } = require('../utils/blocks');
const CONSTRUCTED_ROOF_RE = /(?:_stairs|_slab|_planks|_bricks|_fence|_door|_trapdoor|_carpet)$/;

const COOKING = { beef: 'cooked_beef', porkchop: 'cooked_porkchop', mutton: 'cooked_mutton', chicken: 'cooked_chicken', rabbit: 'cooked_rabbit', cod: 'cooked_cod', salmon: 'cooked_salmon', potato: 'baked_potato' };
const ROUTE_FAILURE = /PATH|NAVIGATION|REACH|ACCESS|FOOTHOLD|VISIBLE|OUT_OF_VIEW|SURFACE_NOT_FOUND/;
const EXPECTED_RETRY = /^(?:NO_|FOOD_|HUNT_MEAT_|SURFACE_|MINING_UNSAFE_|HARVEST_PICKUP_|LOCAL_ACTION_TIMEOUT)/;

function planksForWood(bot, name) {
  const wood = String(name || '').replace(/^stripped_/, '');
  if (!/_(log|wood|stem|hyphae)$/.test(wood)) return null;
  const output = wood.replace(/_(log|wood|stem|hyphae)$/, '_planks');
  return bot.registry?.itemsByName?.[output] ? output : null;
}

// Local, bounded decisions: these actions use the normal tool/learning pipeline,
// not an LLM conversation or a restored objective from a previous world.
class SurvivalRoutine {
  constructor({ config, registry, survivalManager, taskManager, memoryManager, logger, requests, now = Date.now }) {
    Object.assign(this, { config, registry, survivalManager, taskManager, memoryManager, logger, now });
    this.camp = new SurvivalCamp(memoryManager);
    this.village = new VillageStart(memoryManager, config);
    this.worldMap = new ExplorationMap({ memoryManager, config, now });
    this.scoreboard = new SurvivalScoreboard({ memory: memoryManager, requests, now });
    this.running = null;
    this.urgent = false;
    this.failures = new Map();
    this.failureCounts = new Map();
    this.routeFailures = new Map();
    this.visited = new Set();
    this.commandGeneration = 0;
    this.craftingFaults = new Map();
    this.craftFailureCodes = new Map();
    this.automaticCraftingPaused = false;
  }

  get holdsTasks() { return this.urgent || this.campHolding || this.bot?.isSleeping || this.survivalManager._emergencyRunning || this.now() < this.resumeAfterThreat; }

  get localProgressionEnabled() {
    return this.config.safety.survivalLocalProgressionEnabled !== false && this.config.safety.survivalAutoStartEnabled !== false &&
      this.config.safety.survivalBootstrapEnabled !== false;
  }

  attach(bot) {
    this.detach();
    this.bot = bot;
    this.camp.attach(bot);
    this.village.attach();
    this.campHolding = false;
    this.job = null;
    this.biome = null;
    this.biomeSurvey = null;
    this.failureWarnings = new Map();
    this.lastActionLog = { label: null, at: -Infinity };
    this.harvestStreakFailures = 0;
    this.stoneStreakFailures = 0;
    this.ironStreakFailures = 0;
    this.huntStreakFailures = 0;
    this.emergencyHideout = null;
    this._idlePos = bot.entity.position.clone();
    this._idleAt = this.now();
    this._lastIdleNudgeAt = -Infinity;
    this._noPathMoveStreak = 0;
    this._noPathMovePos = null;
    this._recentIdleSpots = [];
    this._loopBreaker = { sig: null, count: 0, escapeNeeded: false };
    this._lastLiveViewAt = -Infinity;
    this.modelHandoffReady = false;
    this.jobProgressAt = this.now();
    this.searchSteps = 0;
    this.recentAttempts = [];
    this.recoveryContext = null;
    bot._survivalScoreboard = this.scoreboard;
    this.origin = bot.entity.position.clone();
    this.exploreRisk = createLearnedRiskCost(bot, { memoryManager: this.memoryManager, config: this.config, now: this.now });
    this.failures.clear();
    this.routeFailures.clear();
    this.failureCounts.clear();
    this.visited.clear();
    this.pausedTaskId = null;
    this.suspended = false;
    this.craftingFaults.clear();
    this.craftFailureCodes.clear();
    this.automaticCraftingPaused = false;
    this.nextFoodBreak = 0;
    this.nextHuntStatus = 0;
    this.resumeAfterThreat = 0;
    this.pendingCooking = null;
    this.needsCookingFuel = false;
    this.pendingIron = false;
    this.needsIronFuel = false;
    this.lastDeath = null;
    this.onDeath = () => {
      if (bot.entity?.position) {
        const p = bot.entity.position.floored();
        const dim = bot.game?.dimension || 'overworld';
        const at = new Date(this.now()).toISOString();
        this.lastDeath = { x: p.x, y: p.y, z: p.z, dimension: dim, at };
        try {
          this.memoryManager?.saveLocation?.({
            name: 'last_death', category: 'death', dimension: dim, x: p.x, y: p.y, z: p.z,
            notes: `Last death at ${at}`,
          });
        } catch { /* Best-effort death bookmark. */ }
      }
      this.dead = true; this.campHolding = false; this.emergencyHideout = null;
      this.scoreboard.death(); this.interrupt(); this.survivalManager._emergencyController?.abort();
    };
    this.onSpawn = () => {
      this.dead = false;
      this.biomeSurvey = null;
      this.origin = bot.entity.position.clone();
      this.failures.clear();
      this.routeFailures.clear();
      this.failureCounts.clear();
      this.visited.clear();
      this.pendingCooking = null;
      this.pendingIron = false;
      this.needsIronFuel = false;
      this.modelHandoffReady = false;
      this.jobProgressAt = this.now();
      this.searchSteps = 0;
      this.recentAttempts = [];
      this.recoveryContext = null;
      this.nextFoodBreak = 0;
      this.craftingFaults.clear();
      this.automaticCraftingPaused = false;
      this.lastActionLog = { label: null, at: -Infinity };
      this.harvestStreakFailures = 0;
      this.huntStreakFailures = 0;
      this.emergencyHideout = null;
      this._idlePos = bot.entity.position.clone();
      this._idleAt = this.now();
      this._lastIdleNudgeAt = -Infinity;
      this._recentIdleSpots = [];
      this._loopBreaker = { sig: null, count: 0, escapeNeeded: false };
    };
    let context = `${gameModeFrom(bot)}/${bot.game?.dimension}`;
    this.onGame = () => {
      const current = `${gameModeFrom(bot)}/${bot.game?.dimension}`;
      if (current === context) return;
      context = current;
      this.biomeSurvey = null;
      this.campHolding = false;
      this.emergencyHideout = null;
      this.jobProgressAt = this.now();
      this.modelHandoffReady = false;
      this.searchSteps = 0;
      this.recentAttempts = [];
      this.recoveryContext = null;
      this.pendingIron = false;
      this.needsIronFuel = false;
      this.scoreboard.finish();
      this.interrupt(); this.pendingCooking = null; this.nextFoodBreak = 0; this.survivalManager._emergencyController?.abort();
    };
    bot.on('death', this.onDeath);
    bot.on('spawn', this.onSpawn);
    bot.on('game', this.onGame);
    this.dead = false;
    if (this.isLive(bot)) this.scoreboard.start(bot);
    this.onWake = () => this.taskManager._processNext();
    bot.on('wake', this.onWake);
    let lastWarning;
    let warningAt = -Infinity;
    this.timer = setInterval(() => {
      this.tick().catch(err => {
        if (err.message === lastWarning && this.now() - warningAt < 30000) return;
        lastWarning = err.message;
        warningAt = this.now();
        this.logger?.warn?.(`Survival routine: ${err.message}`);
        this.logger?.debug?.(err.stack || err.message);
      });
    }, 500);
    this.timer.unref?.();
  }

  detach() {
    this.commandGeneration++;
    clearInterval(this.timer);
    this.interrupt();
    this.campHolding = false;
    this.scoreboard.finish();
    if (this.bot?._survivalScoreboard === this.scoreboard) delete this.bot._survivalScoreboard;
    this.survivalManager._emergencyController?.abort();
    this.bot?.removeListener?.('death', this.onDeath);
    this.bot?.removeListener?.('spawn', this.onSpawn);
    this.bot?.removeListener?.('game', this.onGame);
    this.bot?.removeListener?.('wake', this.onWake);
    this.bot = null;
  }

  interrupt({ backgroundOnly = false } = {}) {
    if (!backgroundOnly || !this.urgent) this.controller?.abort();
    return this.running;
  }

  onCommand() {
    this.commandGeneration++;
    this.suspended = false;
    this.campHolding = false;
    this.craftingFaults.clear();
    this.craftFailureCodes.clear();
    this.automaticCraftingPaused = false;
    this.pausedTaskId = null; // A new human objective supersedes an old emergency resume.
    this.searchSteps = 0;
    this.recentAttempts = [];
    this.jobProgressAt = this.now();
    this.interrupt({ backgroundOnly: true });
  }

  suspend() {
    this.commandGeneration++;
    this.suspended = true;
    this.campHolding = false;
    this.pausedTaskId = null;
    this.interrupt({ backgroundOnly: true });
  }

  async prepareForTask() { await this.interrupt({ backgroundOnly: true }); }

  isLive(bot = this.bot) {
    return bot && this.bot === bot && bot.entity && !this.dead && (bot.health ?? 20) > 0 &&
      gameModeFrom(bot) === 'survival' && (!this.config.team?.role || this.config.team.role === 'standalone');
  }

  counts(bot) {
    const counts = {};
    for (const item of bot.inventory?.items?.() || []) counts[item.name] = (counts[item.name] || 0) + item.count;
    return counts;
  }

  foodReserve(bot) {
    return (bot.inventory?.items?.() || []).reduce((sum, item) => {
      if (['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish'].includes(item.name)) return sum;
      return sum + (bot.registry?.foodsByName?.[item.name]?.foodPoints || 0) * item.count;
    }, 0);
  }

  ready(action) { return action && (this.failures.get(action.key) || 0) <= this.now(); }

  requestModelRecovery(bot, reason) {
    if (!this.localProgressionEnabled || this.modelHandoffReady || this.suspended ||
        this.taskManager.activeTask || this.taskManager.queue?.length || this.taskManager.processing ||
        bot._playerNavigationActive || bot._followingPlayerName ||
        (isOverworld(bot) && Number.isFinite(bot.time?.timeOfDay) && bot.time.timeOfDay >= 11200 && bot.time.timeOfDay <= 23458)) return;
    const { x, y, z } = bot.entity.position.floored();
    this.recoveryContext = {
      reason, job: this.job, missingStarterItem: this.starterTarget(bot, this.counts(bot)),
      position: { x, y, z }, biome: this.biome?.name || null,
      recentAttempts: this.recentAttempts.slice(-6),
    };
    this.modelHandoffReady = true;
    this.logger?.info?.(`[Survival] ${reason}. Requesting an LLM recovery plan for ${this.job || 'survival supplies'}.`);
    this.taskManager.emit?.('survival_model_handoff');
  }

  routeReady(bot, key, target) {
    const failure = this.routeFailures.get(key);
    return !failure || failure.until <= this.now() || failure.context !== routeKey(bot, target);
  }

  noteHuntStatus(message) {
    const now = this.now();
    const cooldownOnly = /\(unavailable for this hunt(?:: \d+)?\)\.$/.test(message);
    if (cooldownOnly) {
      this.logger?.debug?.(`[Survival] ${message}`);
      return;
    }
    if (now < this.nextHuntStatus || (this._lastHuntStatusMsg === message && now < (this._lastHuntStatusAt || 0) + 60000)) return;
    this.nextHuntStatus = now + 15000;
    this._lastHuntStatusMsg = message;
    this._lastHuntStatusAt = now;
    this.logger?.info?.(`[Survival] ${message}`);
  }

  readyFoodCount(bot) {
    return (bot.inventory?.items?.() || []).reduce((sum, item) => {
      if (COOKING[item.name] || ['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish'].includes(item.name)) return sum;
      return sum + (bot.registry?.foodsByName?.[item.name] ? item.count : 0);
    }, 0);
  }

  cookedFoodCount(bot) {
    const cooked = new Set(Object.values(COOKING));
    return (bot.inventory?.items?.() || []).reduce((sum, item) => sum + (cooked.has(item.name) ? item.count : 0), 0);
  }

  treeAction(bot, radius) {
    if (!this.ready({ key: 'harvest:wood:cooldown' })) return null;
    return this.harvest(bot, b => /_log$/.test(b.name), 'Gather nearby tree wood', b =>
      Math.abs(b.position.y - bot.entity.position.y) <= 4 && Boolean(bot.findBlock?.({
        point: b.position, matching: leaf => leaf?.name?.endsWith('_leaves') && ![true, 'true'].includes(leaf.getProperties?.().persistent), maxDistance: 6,
      })), radius);
  }

  biomeSupplyAction(bot, counts) {
    if (!this.biome || this.biome.underground || !(bot.time?.timeOfDay < 10500)) return null;
    const reserve = readyFoodPoints(bot);
    const target = this.config.safety.survivalFoodReserve ?? 24;
    if (this.biome.forest && reserve >= target) {
      const hasIronNearby = bot.findBlock?.({
        matching: b => Boolean(b && /^(?:deepslate_)?iron_ore$/.test(b.name)),
        useExtraInfo: b => Boolean(b?.position && Math.abs(b.position.y - bot.entity.position.y) <= 12),
        maxDistance: 32,
      });
      const hasStoneKit = Object.keys(counts).some(n => /^(?:stone|copper|iron|diamond|netherite)_pickaxe$/.test(n) && counts[n] > 0) &&
        Object.keys(counts).some(n => /^(?:stone|copper|iron|diamond|netherite)_axe$/.test(n) && counts[n] > 0);
      const logEquivalent = Object.entries(counts).reduce((sum, [name, count]) => sum +
        (planksForWood(bot, name) ? count : name.endsWith('_planks') ? count / 4 : 0), 0);
      if (!(hasIronNearby && hasStoneKit && logEquivalent >= 2) && logEquivalent < 6) {
        return { job: 'stock-wood', action: this.treeAction(bot, Math.min(28, this.config.safety.survivalSearchRadius ?? 64)) };
      }
    }
    if (this.biome.village && reserve < target) {
      return { job: 'stock-food', action: this.foodAction(bot, counts) };
    }
    return null;
  }

  cookingAction(bot, counts, mealTarget = this.config.safety.survivalCookedFoodReserve ?? 20) {
    const input = this.pendingCooking?.inputItem || Object.keys(COOKING).find(name => counts[name] > 0);
    if (!input) return null;
    const furnace = counts.furnace || bot.findBlock?.({ matching: bot.registry?.blocksByName?.furnace?.id ?? -1, maxDistance: 8 });
    if (!furnace) {
      const returning = this.camp.returnForStation(bot, this, 'furnace');
      if (returning) return returning;
      const hasPick = Object.keys(counts).some(n => /_pickaxe$/.test(n));
      return this.starterAction(bot, counts, hasPick || (counts.cobblestone || 0) >= 8 ? 'furnace' : 'wooden_pickaxe');
    }
    const missing = Math.max(1, mealTarget - this.cookedFoodCount(bot));
    const action = { key: `cook:${input}`, label: `Cook ${input} and collect the food`, tool: 'smelt_item', args: { inputItem: input, outputItem: COOKING[input], count: Math.min(2, missing), resumeExisting: true }, timeoutMs: 35000 };
    const log = Object.keys(counts).find(n => counts[n] > 0 && planksForWood(bot, n));
    if (log && !(counts.coal || counts.charcoal) && !Object.keys(counts).some(n => n.endsWith('_planks') && counts[n] > 0)) {
      if (this.automaticCraftingPaused) return null;
      const planks = planksForWood(bot, log);
      return { key: `craft:${planks}`, label: 'Convert available wood into efficient cooking fuel', tool: 'craft_item', args: { itemName: planks, count: 4 } };
    }
    if ((this.pendingCooking && !this.needsCookingFuel) || FUEL_ITEMS.some(f => counts[f.name] > 0)) return this.ready(action) ? action : null;
    const hasPick = Object.keys(counts).some(n => /_pickaxe$/.test(n));
    const coal = hasPick && this.harvest(bot, b => ['coal_ore', 'deepslate_coal_ore'].includes(b.name), 'Gather nearby coal for cooking', b =>
      Math.abs(b.position.y - bot.entity.position.y) <= 3 &&
      [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]].some(v => bot.blockAt(b.position.offset(...v))?.name === 'air'));
    return coal || this.treeAction(bot);
  }

  campFurnace(bot) {
    const p = this.camp.current(bot)?.furnace;
    if (!p || p.distanceTo(bot.entity.position) > 4 || bot.blockAt(p)?.name !== 'furnace') return null;
    return { x: p.x, y: p.y, z: p.z };
  }

  recoverCampBatch(bot) {
    const saved = this.camp.camp?.smelt;
    if (!saved) return;
    const p = this.camp.current(bot)?.furnace;
    if (!p || p.distanceTo(bot.entity.position) > 4) return;
    const station = bot.blockAt(p);
    if (!station) return;
    if (station.name !== 'furnace') { this.camp.saveSmelt(null); return; }
    if (saved.inputItem === 'raw_iron' && saved.outputItem === 'iron_ingot') this.pendingIron = true;
    if (COOKING[saved.inputItem] === saved.outputItem) this.pendingCooking ||= saved;
  }

  harvest(bot, matchesType, label, fitsPosition = () => true, radius = this.config.safety.survivalSearchRadius ?? 64) {
    if (!bot.findBlocks || !bot.blockAt) return null;
    // Mineflayer also calls matching on palette entries, which have no position.
    // Apply spatial tests only to loaded blocks, before the result count is capped.
    const matching = block => Boolean(block && matchesType(block));
    const checked = new Set();
    const eligible = block => {
      if (!block?.position || !fitsPosition(block)) return false;
      checked.add(block.position.toString());
      return true;
    };
    const brain = this.memoryManager?.experienceBrain;
    const feedbackCache = new Map();
    const feedbackFor = name => {
      if (!brain?.getActionFeedback) return null;
      if (!feedbackCache.has(name)) feedbackCache.set(name, brain.getActionFeedback('mine_block', name, { bot }));
      return feedbackCache.get(name);
    };
    const search = maxDistance => {
      const matched = (bot.findBlocks({ matching, useExtraInfo: eligible,
        maxDistance, count: 48 }) || []).map(p => bot.blockAt(p)).filter(b => {
        if (!matching(b) || !b.position || (!checked.has(b.position.toString()) && !fitsPosition(b))) return false;
        if (!this.ready({ key: `harvest:${b.position}` }) || !this.routeReady(bot, `harvest:${b.position}`, b.position)) return false;
        if (navigationFailure(bot, 'harvest', b.position)) return false;
        if (!checkBlockBreakPermission(bot, b, this.config, this.memoryManager).allowed) return false;
        if (this.memoryManager?.isProtectedPosition?.(b.position, bot.game?.dimension || 'overworld')?.protected) return false;
        return true;
      });
      // Actively apply recorded Q-value/failure feedback: prefer alternative
      // block types if one recently hit repeated negative Q-values.
      const notCooled = matched.filter(b => !feedbackFor(b.name)?.shouldCoolDown);
      const pool = notCooled.length ? notCooled : matched;
      return pool.sort((a, b) => {
        const fa = feedbackFor(a.name);
        const fb = feedbackFor(b.name);
        const pa = fa?.shouldDeprioritize ? 1 : 0;
        const pb = fb?.shouldDeprioritize ? 1 : 0;
        if (pa !== pb) return pa - pb;
        return bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position);
      });
    };
    // Most starter resources are close. Avoid repeatedly scanning 64 blocks
    // when a usable tree or stone face is already beside the bot.
    const accessible = blocks => blocks.slice(0, 8).filter(b => logReachableFrom(bot, b.position) || logApproaches(bot, b.position).length);
    let candidates = accessible(search(Math.min(16, radius)));
    if (!candidates.length && radius > 16) candidates = accessible(search(radius));
    const block = (bot.pathfinder?.getPathFromTo && candidates.length > 1
      ? preferWalkableBlocks(bot, candidates.slice(0, 3)) : candidates)[0];
    return block ? { key: `harvest:${block.position}`, label, tool: 'mine_block', args: { x: block.position.x, y: block.position.y, z: block.position.z },
      ...(this.biome?.forest && label === 'Gather nearby tree wood' ? { timeoutMs: 15000 } : {}),
      routeTarget: block.position, pickup: true } : null;
  }

  foodAction(bot, counts, { urgent = false, nearbyOnly = false, mealTarget } = {}) {
    const cooking = this.cookingAction(bot, counts, mealTarget);
    if (this.ready(cooking)) return cooking;
    if (nearbyOnly) return this.huntAction(bot, counts, { urgent, nearbyOnly });
    const placedTable = !counts.crafting_table && this.ready({ key: 'station:table:unreachable' }) &&
      bot.findBlock?.({ matching: bot.registry?.blocksByName?.crafting_table?.id ?? -1, maxDistance: 4 });
    if (counts.crafting_table && !this.ready({ key: 'station:table:unreachable' })) return null;
    const table = counts.crafting_table || placedTable;
    if (!this.automaticCraftingPaused && (counts.wheat || 0) >= 3 && table && this.ready({ key: 'craft:bread' })) return { key: 'craft:bread', label: 'Craft bread from wheat', tool: 'craft_item', args: { itemName: 'bread', count: 1 } };
    const drop = Object.values(bot.entities || {}).find(e => {
      const item = e.getDroppedItem?.();
      return e.name === 'item' && item && bot.registry?.foodsByName?.[item.name] && e.position &&
        bot.entity.position.distanceTo(e.position) <= 8;
    });
    if (drop && this.ready({ key: 'food:drops' })) return { key: 'food:drops', label: 'Collect dropped food', tool: 'collect_items',
      args: { maxDistance: 8, itemName: drop.getDroppedItem().name } };
    const isRipeCrop = b => {
      const age = Number(b?.getProperties?.().age);
      return (['carrots', 'potatoes', 'wheat'].includes(b?.name) && age >= 7) || (b?.name === 'beetroots' && age >= 3);
    };
    const nearbyRipe = bot.findBlock?.({ matching: isRipeCrop, maxDistance: 12 });
    if (nearbyRipe && this.ready({ key: 'food:farm' }) && this.registry?.has?.('farm_crops')) {
      return {
        key: 'food:farm',
        label: 'Harvest and replant ripe crops',
        tool: 'farm_crops',
        args: { action: 'cycle', radius: 12, maxPlots: 6 },
        timeoutMs: 30000,
      };
    }
    const crop = this.harvest(bot, isRipeCrop, 'Harvest ripe food');
    if (crop) return crop;
    return this.huntAction(bot, counts, { urgent });
  }

  huntAction(bot, counts, { urgent = false, nearbyOnly = false } = {}) {
    if (this.pendingCooking || this.config.safety.allowFoodHunting === false || Object.keys(COOKING).some(name => counts[name] > 0)) return null;
    if (!urgent && this.biome?.underground) return null;
    if (!urgent && !this.ready({ key: 'hunt:stall:cooldown' })) return null;
    const armed = Object.keys(counts).some(name => /_(sword|axe)$/.test(name));
    if (!urgent && !armed && !nearbyOnly && this.config.safety.survivalBootstrapEnabled !== false) return null;
    const radius = nearbyOnly ? (armed ? 16 : 6) : 256;
    const maxDistance = nearbyOnly
      ? Math.min(radius, this.config.safety.survivalSearchRadius ?? 128)
      : Math.min(256, Math.max(128, this.config.safety.survivalSearchRadius ?? 128));
    let diagnostics = {};
    const shouldTry = entity => this.ready({ key: `hunt:${entity.id}` }) && this.routeReady(bot, `hunt:${entity.id}`, entity.position);
    let animal = null;
    const brain = this.memoryManager?.experienceBrain;
    if (brain?.rankTargets && bot.entities) {
      const seenTypes = [...new Set(Object.values(bot.entities)
        .filter(e => e?.position && Object.hasOwn(FOOD_DROPS, e.name) && bot.entity.position.distanceTo(e.position) <= maxDistance)
        .map(e => e.name))];
      if (seenTypes.length > 1) {
        const ranked = brain.rankTargets('hunt_food', seenTypes, { bot });
        for (const choice of ranked) {
          if (choice.shouldCoolDown) continue;
          animal = findFoodAnimal(bot, { mobType: choice.target, maxDistance, memoryManager: this.memoryManager, shouldTry, diagnostics: {} });
          if (animal) break;
        }
      }
    }
    if (!animal) {
      diagnostics = {};
      animal = findFoodAnimal(bot, { maxDistance, memoryManager: this.memoryManager, shouldTry, diagnostics });
    }
    if (!animal) {
      if (diagnostics.seen) {
        const reasons = Object.entries(diagnostics.rejected || {}).map(([k, v]) => `${k}: ${v}`).join(', ');
        this.noteHuntStatus(`Detected ${diagnostics.seen} nearby food animals but found no eligible hunt (${reasons}).`);
      }
      return null;
    }
    return { key: `hunt:${animal.id}`, label: `Hunt a free-roaming ${animal.name} for food`, tool: 'hunt_food', routeTarget: animal.position,
      args: { entityId: animal.id, count: 1, maxDistance,
        eatAfter: this.config.safety.autoEatEnabled !== false && ((bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8) } };
  }

  nightAction(bot, counts, { prepare = true } = {}) {
    if (!isOverworld(bot) || !Number.isFinite(bot.time?.timeOfDay)) return null;
    const beds = bot.findBlocks?.({ matching: b => b?.name.endsWith('_bed'), maxDistance: 12, count: 1 }) || [];
    const hasBed = Object.keys(counts).some(name => name.endsWith('_bed'));
    if (beds.length || hasBed) {
      return canSleepNow(bot) ? { key: 'sleep', label: 'Sleep to skip the night', tool: 'sleep_in_bed',
        args: { maxDistance: 12, wakeOnTimeout: true }, timeoutMs: 30000 } : null;
    }
    if (!prepare || this.automaticCraftingPaused) return null;
    const colors = WOOL_COLORS.filter(color => bot.registry?.itemsByName?.[`${color}_bed`]);
    const woolCount = color => counts[`${color}_wool`] || 0;
    const bedColor = colors.find(color => woolCount(color) >= 3);
    if (!bedColor) {
      if (this.config.safety.allowFoodHunting === false || this.biome?.underground) return null;
      const maxDistance = Math.min(48, this.config.safety.survivalSearchRadius ?? 64);
      const settings = { mobType: 'sheep', maxDistance, memoryManager: this.memoryManager };
      const eligible = sheep => this.ready({ key: `hunt:${sheep.id}` }) && this.routeReady(bot, `hunt:${sheep.id}`, sheep.position) && sheepWool(bot, sheep) !== null;
      const diagnostics = {};
      const sheep = findFoodAnimal(bot, { ...settings, shouldTry: animal => eligible(animal) && woolCount(sheepWool(bot, animal)) > 0 }) ||
        findFoodAnimal(bot, { ...settings, shouldTry: eligible, diagnostics });
      if (!sheep) {
        if (diagnostics.seen) this.noteHuntStatus(`Detected ${diagnostics.seen} sheep but found none eligible for bed wool (${Object.keys(diagnostics.rejected || {}).join(', ')}).`);
        return null;
      }
      return { key: `hunt:${sheep.id}`, label: 'Hunt a free-roaming sheep for bed wool and mutton', tool: 'hunt_food', routeTarget: sheep.position,
        args: { entityId: sheep.id, mobType: 'sheep', count: 1, maxDistance, eatAfter: false } };
    }
    const craft = (itemName, count = 1) => ({ key: `craft:${itemName}`, label: `Craft ${itemName} for the night`, tool: 'craft_item', args: { itemName, count } });
    const tableId = bot.registry?.blocksByName?.crafting_table?.id;
    const hasTable = counts.crafting_table || (tableId !== undefined && bot.findBlock?.({ matching: tableId, maxDistance: 8 }));
    const plankStacks = Object.keys(counts).filter(name => name.endsWith('_planks'));
    if (!hasTable && plankStacks.reduce((sum, name) => sum + counts[name], 0) >= 4) return craft('crafting_table');
    if (hasTable && plankStacks.some(name => counts[name] >= 3)) return craft(`${bedColor}_bed`);
    const log = Object.keys(counts).find(name => planksForWood(bot, name));
    if (log) return craft(planksForWood(bot, log), 4);
    return this.treeAction(bot);
  }

  starterTarget(bot, counts) {
    const names = Object.keys(counts);
    const has = pattern => names.some(n => pattern.test(n));
    const advancedPick = has(/^(stone|copper|iron|diamond|netherite)_pickaxe$/);
    const advancedAxe = has(/^(stone|copper|iron|diamond|netherite)_axe$/);
    const hasPick = advancedPick || has(/^(wooden|golden)_pickaxe$/);
    const hasAxe = advancedAxe || has(/^(wooden|golden)_axe$/);
    const hasRawMeat = Object.keys(COOKING).some(name => (counts[name] || 0) > 0);
    const hasShield = (counts.shield || 0) > 0 || bot.inventory?.slots?.[45]?.name === 'shield';
    const station = name => (counts[name] || 0) > 0 || this.camp.hasStation(bot, name) ||
      Boolean(bot.findBlock?.({ matching: bot.registry?.blocksByName?.[name]?.id ?? -1, maxDistance: 8 }));
    if (!hasPick) return 'wooden_pickaxe';
    if (hasRawMeat && !station('furnace')) return 'furnace';
    if (!hasShield && (counts.iron_ingot || 0) >= 1) return 'shield';
    return !hasAxe ? 'wooden_axe' : !advancedPick ? 'stone_pickaxe' : !advancedAxe ? 'stone_axe' : !station('furnace') ? 'furnace' : null;
  }

  starterAction(bot, counts, target = this.starterTarget(bot, counts)) {
    if (!target || this.automaticCraftingPaused) return null;
    const names = Object.keys(counts);
    const craft = (itemName, count = 1) => ({ key: `craft:${itemName}`, label: `Craft ${itemName}`, tool: 'craft_item', args: { itemName, count } });
    const placedTable = !counts.crafting_table && this.ready({ key: 'station:table:unreachable' }) &&
      bot.findBlock?.({ matching: bot.registry?.blocksByName?.crafting_table?.id ?? -1, maxDistance: 4 });
    if (counts.crafting_table && !this.ready({ key: 'station:table:unreachable' })) return null;
    const table = counts.crafting_table || placedTable;
    const returnToTable = !table && this.camp.returnForStation(bot, this, 'crafting_table');
    const usesSticks = /_(?:pickaxe|axe|shovel)$/.test(target);
    const plank = names.find(n => n.endsWith('_planks') && counts[n] >= 2);
    const plankCount = names.filter(n => n.endsWith('_planks')).reduce((sum, n) => sum + counts[n], 0);
    const hasMatchingWoodenPlanks = names.some(n => n.endsWith('_planks') && counts[n] >= (target === 'shield' ? 6 : 3));
    const needsTable = !table && !returnToTable;
    const woodNeeded = needsTable || (target.startsWith('wooden_') && !hasMatchingWoodenPlanks) ||
      (target === 'shield' && plankCount < 6) || (usesSticks && (counts.stick || 0) < 2 && !plank);
    if (woodNeeded && (needsTable ? plankCount < 4 : target === 'shield' ? plankCount < 6 : !hasMatchingWoodenPlanks)) {
      const log = names.find(n => planksForWood(bot, n));
      if (log) return craft(planksForWood(bot, log), 4);
      return this.treeAction(bot);
    }
    if (!table) return returnToTable || craft('crafting_table');
    if (usesSticks && (counts.stick || 0) < 2) return craft('stick', 4);
    const stoneNeeded = target === 'furnace' ? 8 : target === 'stone_shovel' ? 1 : target.startsWith('stone_') ? 3 : 0;
    if ((counts.cobblestone || 0) < stoneNeeded) {
      const brain = this.memoryManager?.experienceBrain;
      const stoneFb = brain?.getActionFeedback?.('mine_block', 'stone', { bot });
      const stairFb = brain?.getActionFeedback?.('excavate_pattern', 'stairs_down', { bot });
      const preferStairs = Boolean(stoneFb?.shouldDeprioritize && (stairFb?.avgQ ?? 0) >= (stoneFb?.avgQ ?? 0));
      if (!preferStairs && this.ready({ key: 'harvest:stone:cooldown' })) {
        const exposed = this.harvest(bot, b => b.name === 'stone', 'Gather exposed stone for starter equipment', b =>
          Math.abs(b.position.y - bot.entity.position.y) <= 3 &&
          [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]].some(v => bot.blockAt(b.position.offset(...v))?.name === 'air'));
        if (exposed) return exposed;
      }
      if (names.some(n => /_pickaxe$/.test(n)) && this.ready({ key: 'stone:staircase' })) {
        return this.stoneStaircaseAction(bot);
      }
      return null;
    }
    return craft(target);
  }

  stoneStaircaseAction(bot, {
    key = 'stone:staircase',
    label = 'Dig a short safe staircase for cobblestone',
    depth = 4,
    maxBlocks = 16,
  } = {}) {
    if (typeof bot.blockAt !== 'function' || !bot.entity?.position) return null;
    const feet = bot.entity.position.floored();
    const dim = bot.game?.dimension || 'overworld';
    const dirs = [
      { name: 'north', dx: 0, dz: -1 },
      { name: 'east', dx: 1, dz: 0 },
      { name: 'south', dx: 0, dz: 1 },
      { name: 'west', dx: -1, dz: 0 },
    ];
    for (const d of dirs) {
      let safe = true;
      for (let step = 1; step <= depth && safe; step++) {
        const base = feet.offset(d.dx * step, -step, d.dz * step);
        for (const dy of [0, 1, 2]) {
          const p = base.offset(0, dy, 0);
          if (this.memoryManager?.isProtectedPosition?.(p, dim)?.protected) { safe = false; break; }
          const blk = bot.blockAt(p);
          if (blk && /lava|water|flowing_lava|flowing_water/.test(blk.name || '')) { safe = false; break; }
        }
      }
      if (!safe) continue;
      return {
        key,
        label,
        tool: 'excavate_pattern',
        args: { pattern: 'stairs_down', direction: d.name, width: 1, height: 2, depth, maxBlocks },
        timeoutMs: 25000,
        allowDig: true,
        pickup: true,
      };
    }
    return null;
  }

  emergencyHideoutAction(bot, counts, { urgent = false } = {}) {
    if (!isOverworld(bot) || !Number.isFinite(bot.time?.timeOfDay) || typeof bot.blockAt !== 'function') return null;
    const time = bot.time.timeOfDay;
    const shouldShelter = time >= 11500 && time <= 23458; // start sealing at dusk before night spawns
    const feet = bot.entity.position.floored();
    const dim = bot.game?.dimension || 'overworld';
    const DISPOSABLE_RE = /^(?:dirt|cobblestone|cobbled_deepslate|netherrack|[a-z_]+_planks)$/;
    const REPLACEABLE_RE = /^(?:air|cave_air|short_grass|tall_grass|fern)$/;

    // Open our own hideout plug automatically at dawn (or if urgent exit needed)
    if (this.emergencyHideout && this.emergencyHideout.dimension === dim) {
      const h = this.emergencyHideout;
      if (feet.distanceTo(h.center) > 2) {
        this.emergencyHideout = null;
      } else if (!shouldShelter || urgent) {
        const exit = h.exitBlock;
        const blk = exit && bot.blockAt(exit);
        if (blk && blk.boundingBox === 'block' && DISPOSABLE_RE.test(blk.name || '') &&
            !this.memoryManager?.isProtectedPosition?.(exit, dim)?.protected && this.ready({ key: `hideout:open:${exit}` })) {
          return {
            key: `hideout:open:${exit}`,
            label: 'Open emergency night hideout',
            tool: 'mine_block',
            args: { x: exit.x, y: exit.y, z: exit.z },
            allowDig: true,
            onResult: res => { if (res?.ok) this.emergencyHideout = null; },
          };
        }
        this.emergencyHideout = null;
        return null;
      }
    }

    if (!shouldShelter || urgent || this.campHolding || bot.isSleeping) return null;
    if (Object.keys(counts).some(n => n.endsWith('_bed'))) return null;
    const nearbyBeds = bot.findBlocks?.({ matching: b => b?.name?.endsWith?.('_bed'), maxDistance: 12, count: 1 }) || [];
    if (nearbyBeds.length) return null;
    if (this.memoryManager?.isProtectedPosition?.(feet, dim)?.protected) return null;

    const slots = [
      feet.offset(1, 0, 0), feet.offset(-1, 0, 0), feet.offset(0, 0, 1), feet.offset(0, 0, -1),
      feet.offset(1, 1, 0), feet.offset(-1, 1, 0), feet.offset(0, 1, 1), feet.offset(0, 1, -1),
      feet.offset(0, 2, 0), // roof last so walls close first
    ];
    const missing = slots.filter(p => bot.blockAt(p)?.boundingBox !== 'block');
    if (missing.length === 0) {
      this.emergencyHideout ||= { center: feet.clone(), dimension: dim, exitBlock: feet.offset(1, 1, 0) };
      return { hold: true, label: 'Wait safely inside emergency hideout until dawn' };
    }
    if (!this.emergencyHideout && missing.length > 9) return null;
    const blockEntry = Object.entries(counts)
      .filter(([name, count]) => count > 0 && DISPOSABLE_RE.test(name))
      .sort((a, b) => b[1] - a[1])[0];
    if (!blockEntry) return null;
    const totalDisposable = Object.entries(counts)
      .filter(([name, count]) => count > 0 && DISPOSABLE_RE.test(name))
      .reduce((sum, [, count]) => sum + count, 0);
    if (!this.emergencyHideout && totalDisposable < Math.min(4, missing.length)) return null;

    const hasAdjacentSolid = p => [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
      .some(([dx, dy, dz]) => bot.blockAt(p.offset(dx, dy, dz))?.boundingBox === 'block');
    const replaceable = p => REPLACEABLE_RE.test(bot.blockAt(p)?.name || '') &&
      !this.memoryManager?.isProtectedPosition?.(p, dim)?.protected &&
      this.ready({ key: `hideout:place:${p}` });
    let target = missing.find(p => hasAdjacentSolid(p) && replaceable(p));
    // A bare 1x1 roof slot has no orthogonal neighbor; place a single lip block above one wall first.
    if (!target && missing.length === 1 && missing[0].y === feet.y + 2) {
      const lip = [feet.offset(1, 2, 0), feet.offset(-1, 2, 0), feet.offset(0, 2, 1), feet.offset(0, 2, -1)]
        .find(p => hasAdjacentSolid(p) && replaceable(p));
      if (lip) target = lip;
    }
    if (!target) return null;
    const blockType = blockEntry[0];
    return {
      key: `hideout:place:${target}`,
      label: `Seal emergency night hideout with ${blockType}`,
      tool: 'place_block',
      args: { blockType, x: target.x, y: target.y, z: target.z },
      timeoutMs: 8000,
      verify: () => bot.blockAt(target)?.boundingBox === 'block',
      onResult: res => {
        if (!res?.ok) return;
        this.emergencyHideout ||= { center: feet.clone(), dimension: dim, exitBlock: null };
        if (!this.emergencyHideout.exitBlock && (target.y === feet.y + 1 || target.y === feet.y + 2)) {
          this.emergencyHideout.exitBlock = target.clone();
        }
      },
    };
  }

  torchAction(bot, counts) {
    if (!this.biome?.underground || this.emergencyHideout || typeof bot.blockAt !== 'function' || typeof bot.findBlocks !== 'function') return null;
    if (!bot.entity?.position) return null;
    const feet = bot.entity.position.floored();
    const blk = bot.blockAt(feet);
    if (!blk || !/^(?:air|cave_air)$/.test(blk.name)) return null;
    const light = Math.max(blk.light ?? 15, blk.skyLight ?? 15);
    if (light > 7) return null;
    const below = bot.blockAt(feet.offset(0, -1, 0));
    if (!below || below.boundingBox !== 'block' || /water|lava|magma|cactus|fire/.test(below.name)) return null;
    const dim = bot.game?.dimension || 'overworld';
    if (this.memoryManager?.isProtectedPosition?.(feet, dim)?.protected) return null;
    const existing = bot.findBlocks({
      matching: b => Boolean(b?.name && /(?:^|_)torch$/.test(b.name)),
      maxDistance: 8,
      count: 1,
    }) || [];
    if (existing.length) return null;
    if ((counts.torch || 0) > 0 && this.ready({ key: 'torch:place' })) {
      return {
        key: 'torch:place',
        label: 'Place a torch to light the dark cave',
        tool: 'place_block',
        args: { blockType: 'torch', x: feet.x, y: feet.y, z: feet.z },
        timeoutMs: 6000,
      };
    }
    const hasFuel = (counts.coal || 0) > 0 || (counts.charcoal || 0) > 0;
    if (!this.automaticCraftingPaused && hasFuel && (counts.stick || 0) > 0 && (counts.torch || 0) === 0 &&
        this.ready({ key: 'craft:torch' })) {
      return {
        key: 'craft:torch',
        label: 'Craft torches for dark caves',
        tool: 'craft_item',
        args: { itemName: 'torch', count: 1 },
        timeoutMs: 8000,
      };
    }
    return null;
  }

  exploreAction(bot, purpose) {
    if (!bot.blockAt || !this.origin) return null;
    const radius = this.config.safety.survivalExploreRadius ?? 128;
    const feet = bot.entity.position.floored();
    const currentKey = `explore:${Math.floor(feet.x / 4)},${Math.floor(feet.z / 4)}`;
    const threats = evaluateSurvivalState(bot, this.config).nearbyHostiles;
    const rings = [
      { offsets: [[8, 0], [0, 8], [-8, 0], [0, -8], [6, 6], [-6, 6], [-6, -6], [6, -6]], dys: [0, 1, -1, 2, -2, 3, -3] },
      { offsets: [[16, 0], [0, 16], [-16, 0], [0, -16], [12, 12], [-12, 12], [-12, -12], [12, -12], [24, 0], [0, 24], [-24, 0], [0, -24]], dys: [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5] },
    ];
    const candidates = [];
    for (const ring of rings) {
      for (const [dx, dz] of ring.offsets) {
        for (const dy of ring.dys) {
          const p = feet.offset(dx, dy, dz);
          const key = `explore:${Math.floor(p.x / 4)},${Math.floor(p.z / 4)}`;
          if (key === currentKey || p.distanceTo(this.origin) > radius || this.visited.has(key) ||
              (this.worldMap?.isExplored(bot.game?.dimension || 'overworld', p.x, p.z) && ring === rings[0]) ||
              !this.ready({ key })) continue;
          if (threats.some(h => p.distanceTo(new Vec3(h.position.x, h.position.y, h.position.z)) < 12)) continue;
          const ground = bot.blockAt(p.offset(0, -1, 0));
          if (ground?.boundingBox !== 'block' || /lava|magma|campfire|cactus/.test(ground.name)) continue;
          if (![p, p.offset(0, 1, 0)].every(v => ['air', 'short_grass', 'tall_grass', 'fern'].includes(bot.blockAt(v)?.name))) continue;
          if (this.memoryManager?.isProtectedPosition?.(p, bot.game?.dimension || 'overworld')?.protected) continue;
          if (!this.routeReady(bot, key, p)) continue;
          const action = { key, label: 'Look for food or trees on nearby safe ground', tool: 'move_to',
            args: { x: p.x, y: p.y, z: p.z, range: 2, walkOnly: true }, routeTarget: p };
          const risk = this.exploreRisk?.(p) || 0;
          const biome = purpose && biomeAt(bot, p);
          const preferred = !biome?.underground && (purpose === 'wood' ? biome?.forest : biome?.village);
          candidates.push({ action, risk, preferred, position: p, kind: 'explore', goal: new goals.GoalNear(p.x, p.y, p.z, 2) });
          break;
        }
      }
      if (candidates.length) break;
    }
    if (candidates.length) {
      candidates.sort((a, b) => a.risk - b.risk || Number(Boolean(b.preferred)) - Number(Boolean(a.preferred)));
      const safe = candidates.filter(row => row.risk === candidates[0]?.risk);
      return rankWalkRoutes(bot, safe)[0]?.action || null;
    }
    const frontier = this.worldMap?.pickFrontierTarget(bot, this.origin, {
      maxRadius: radius,
      skip: (p, cx, cz) => {
        const key = `explore:chunk:${cx},${cz}`;
        return !this.ready({ key }) || !this.routeReady(bot, key, p);
      },
    });
    if (frontier) {
      const fKey = `explore:chunk:${Math.floor(frontier.x / 16)},${Math.floor(frontier.z / 16)}`;
      for (const dy of [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6]) {
        const p = new Vec3(frontier.x, frontier.y + dy, frontier.z);
        if (threats.some(h => p.distanceTo(new Vec3(h.position.x, h.position.y, h.position.z)) < 12)) continue;
        const ground = bot.blockAt(p.offset(0, -1, 0));
        if (ground?.boundingBox !== 'block' || /lava|magma|campfire|cactus/.test(ground.name)) continue;
        if (![p, p.offset(0, 1, 0)].every(v => ['air', 'short_grass', 'tall_grass', 'fern'].includes(bot.blockAt(v)?.name))) continue;
        if (this.memoryManager?.isProtectedPosition?.(p, bot.game?.dimension || 'overworld')?.protected) continue;
        return {
          key: fKey,
          label: 'Explore toward unexplored chunk frontier',
          tool: 'move_to',
          args: { x: p.x, y: p.y, z: p.z, range: 2, walkOnly: true },
          routeTarget: p,
        };
      }
    }
    return null;
  }

  escapeFoliageAction(bot) {
    if (this.emergencyHideout || typeof bot.blockAt !== 'function' || !bot.entity?.position) return null;
    const feet = bot.entity.position.floored();
    const dim = bot.game?.dimension || 'overworld';
    const SOFT_TRAP_RE = /_(?:leaves|vines)$|^(?:vine|snow|cobweb|sweet_berry_bush|bamboo|dirt|grass_block|coarse_dirt|gravel|sand|red_sand)$/;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (const dy of [1, 0]) {
        const p = feet.offset(dx, dy, dz);
        const blk = bot.blockAt(p);
        if (!blk || blk.boundingBox !== 'block') continue;
        if (!SOFT_TRAP_RE.test(blk.name || '')) continue;
        if (this.memoryManager?.isProtectedPosition?.(p, dim)?.protected) continue;
        if (!checkBlockBreakPermission(bot, blk, this.config, this.memoryManager).allowed) continue;
        if (!this.ready({ key: `escape:leaf:${p}` })) continue;
        return {
          key: `escape:leaf:${p}`,
          label: `Clear blocking ${blk.name} to break free`,
          tool: 'mine_block',
          args: { x: p.x, y: p.y, z: p.z },
          timeoutMs: 8000,
          allowDig: true,
        };
      }
    }
    return null;
  }

  idleNudgeAction(bot, survival) {
    if (typeof bot.blockAt !== 'function' || !bot.entity?.position) return null;
    if (this.now() - (this._idleAt ?? this.now()) < 3000) return null;
    if (this.now() - (this._lastIdleNudgeAt ?? -Infinity) < 4000) return null;
    if (this.suspended || this.campHolding || this.emergencyHideout || bot.isSleeping || bot.targetDigBlock || bot._autoEating || this.pendingCooking) return null;
    if (bot._playerNavigationActive || bot._followingPlayerName) return null;
    if (this.taskManager.activeTask || this.taskManager.processing || this.taskManager.queue?.length) return null;
    if (this.now() < this.resumeAfterThreat) return null;

    const feet = bot.entity.position.floored();
    const allCardinalBlocked = [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) =>
      bot.blockAt(feet.offset(dx, 1, dz))?.boundingBox === 'block' ||
      bot.blockAt(feet.offset(dx, 0, dz))?.boundingBox === 'block'
    );
    if (allCardinalBlocked || (this._noPathMoveStreak >= 2 && this._noPathMovePos && feet.distanceTo(this._noPathMovePos) < 1.5)) {
      const clearAction = this.escapeFoliageAction(bot);
      if (clearAction) {
        this._lastIdleNudgeAt = this.now();
        this._idleAt = this.now();
        return clearAction;
      }
    }
    const hostiles = survival?.nearbyHostiles || [];
    const dim = bot.game?.dimension || 'overworld';
    const standingOn = bot.blockAt(feet.offset(0, -1, 0))?.name || '';
    const onRoof = CONSTRUCTED_ROOF_RE.test(standingOn) ||
      (standingOn === 'air' && CONSTRUCTED_ROOF_RE.test(bot.blockAt(feet.offset(0, -2, 0))?.name || ''));
    const candidates = [];
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        const dist = Math.hypot(dx, dz);
        if (dist < 1.5 || dist > 4.5) continue;
        for (const dy of [0, -1, 1, -2, 2]) {
          const p = feet.offset(dx, dy, dz);
          if (!safeFeet(bot, p)) continue;
          if (this.memoryManager?.isProtectedPosition?.(p, dim)?.protected) continue;
          const clearance = hostiles.length
            ? Math.min(...hostiles.map(h => p.distanceTo(new Vec3(h.position.x, h.position.y, h.position.z))))
            : 99;
          const curClearance = hostiles.length
            ? Math.min(...hostiles.map(h => bot.entity.position.distanceTo(new Vec3(h.position.x, h.position.y, h.position.z))))
            : 99;
          if (hostiles.length && clearance < curClearance - 0.5) continue;
          if (!this.ready({ key: `idle:${p}` })) continue;
          const key = `idle:${p}`;
          const targetGround = bot.blockAt(p.offset(0, -1, 0))?.name || '';
          const roofExitBonus = onRoof && isNaturalTerrainBlock(targetGround) ? (dy < 0 ? 3.5 : 2.0) : 0;
          candidates.push({
            p,
            key,
            score: (hostiles.length ? clearance * 2 : 0) + (feet.y >= 85 && dy < 0 ? 1.5 : 0) + roofExitBonus + dist * 0.2,
          });
          break;
        }
      }
    }
    if (!candidates.length) return null;
    if (!this.ready({ key: 'idle:nudge:cooldown' })) return null;
    const recent = this._recentIdleSpots || [];
    const usable = candidates.filter(c => this.routeReady(bot, c.key, c.p) && !navigationFailure(bot, 'idle', c.p));
    if (!usable.length) return null;
    const fresh = usable.filter(c => !recent.some(prev => c.p.distanceTo(prev) < 1.5));
    const pool = fresh.length ? fresh : usable;
    pool.sort((a, b) => b.score - a.score);
    const ranked = bot.pathfinder?.getPathFromTo && pool.length > 1
      ? rankWalkRoutes(bot, pool.slice(0, 4).map(c => ({
        ...c, position: c.p, kind: 'idle', goal: new goals.GoalNear(c.p.x, c.p.y, c.p.z, 0.75),
      })))
      : pool;
    if (!ranked.length) return null;
    const chosen = ranked[0].p;
    this._recentIdleSpots = [...recent.slice(-5), chosen.clone()];
    this._lastIdleNudgeAt = this.now();
    this._idleAt = this.now();
    return {
      key: `idle:${chosen}`,
      label: 'Move off idle spot',
      tool: 'move_to',
      args: { x: chosen.x, y: chosen.y, z: chosen.z, range: 0.75, walkOnly: true },
      routeTarget: chosen,
      timeoutMs: 4500,
    };
  }

  async tick() {
    const bot = this.bot;
    if (!this.isLive(bot)) { this.interrupt(); return; }
    if (!this._idlePos || bot.entity.position.distanceTo(this._idlePos) >= 0.75) {
      this._idlePos = bot.entity.position.clone();
      this._idleAt = this.now();
    }
    if (typeof bot.blockAt === 'function' && !process.env.NODE_TEST_CONTEXT && this.now() - (this._lastLiveViewAt ?? -Infinity) >= 3000) {
      const f = bot.entity.position.floored();
      const viewSig = `${f.x},${f.y},${f.z},${Math.round((bot.entity.yaw ?? 0) * 10)},${Math.round(bot.health ?? 20)},${bot.food ?? 20},${this.job || 'idle'}`;
      if (viewSig !== this._lastLiveViewSig || this.now() - (this._lastLiveViewAt ?? -Infinity) >= 10000) {
        this._lastLiveViewAt = this.now();
        this._lastLiveViewSig = viewSig;
        try {
          const snap = buildSpatialSnapshot(bot, { radius: 6 });
          const time = bot.time?.timeOfDay ?? '?';
          const phase = Number.isFinite(time) ? (time >= 12541 && time <= 23458 ? 'night' : time >= 11200 ? 'dusk' : 'day') : 'unknown';
          const text = [
            `Time: ${new Date(this.now()).toISOString()} | ${bot.username || 'bot'} @ (${snap.position.x}, ${snap.position.y}, ${snap.position.z}) facing ${snap.facing}`,
            `HP: ${Math.round((bot.health ?? 20) * 10) / 10}/20 | Food: ${bot.food ?? 20}/20 | Phase: ${phase} (${time}) | skyLight: ${snap.skyLight} | inCave: ${snap.inCave}`,
            `Job: ${this.job || 'idle'} | Standing on: ${snap.standingOn}`,
            `Legend: ${snap.legend}`,
            '',
            '--- FIRST-PERSON VIEW (35x11) ---',
            snap.firstPersonView,
            '',
            '--- TOP-DOWN MAP (North up) ---',
            snap.topDownNorthUp,
            '',
            `Exits: ${JSON.stringify(snap.exits)}`,
            `Entities: ${JSON.stringify(snap.entities.slice(0, 8))}`,
            `Drops: ${JSON.stringify(snap.droppedItems.slice(0, 6))}`,
          ].join('\n');
          const outPath = path.join(process.cwd(), 'logs', 'live-view.txt');
          fs.writeFile(outPath, text, () => {});
        } catch (_err) {
          // Live view dump is best-effort only
        }
      }
    }
    this.biome = biomeAt(bot);
    if (typeof bot.blockAt === 'function' && this.worldMap) {
      const hasVillager = Object.values(bot.entities || {}).some(e =>
        e?.name === 'villager' && e.position && bot.entity.position.distanceTo(e.position) <= 24);
      const hasVillage = Boolean((this.village?.state?.center && bot.entity.position.distanceTo(this.village.state.center) <= 48) || hasVillager);
      this.worldMap.recordPosition(bot, { biome: this.biome?.name || 'unknown', hasVillage });
      this.worldMap.maybeWriteMapFile(bot);
    }
    if (!this.biomeSurvey || this.now() - this.biomeSurvey.at >= 10000 ||
        bot.entity.position.distanceTo(this.biomeSurvey.position) >= 16) {
      const names = nearbyBiomes(bot);
      if (names.length && names.join(',') !== this.biomeSurvey?.names.join(',')) {
        this.logger?.info?.(`[Survival] Nearby biomes: ${names.join(', ')}. Checking local supplies before scouting.`);
      }
      this.biomeSurvey = { names, at: this.now(), position: bot.entity.position.clone() };
    }
    this.scoreboard.observe(bot);
    const survival = evaluateSurvivalState(bot, this.config);
    let threats = urgentThreats(bot, survival);
    const refuge = threats.length && this.camp.current(bot);
    if (refuge?.shelter && !refuge.doorOpen && bot.entity.position.floored().equals(refuge.inside) && !survival.isLowHealth && bot.world?.raycast) {
      threats = threats.filter(threat => visibleThreat(bot, bot.entities?.[threat.id]));
    }
    if (threats.length && this.now() >= this.nextHuntStatus && this.config.safety.allowFoodHunting !== false &&
        Object.values(bot.entities || {}).some(e => e?.position && Object.hasOwn(FOOD_DROPS, e.name) && bot.entity.position.distanceTo(e.position) <= 16)) {
      this.noteHuntStatus(`Hunt deferred while a ${threats[0].name} is nearby.`);
    }
    const hungry = (bot.food ?? 20) <= Math.max(16, this.config.safety.lowFoodThreshold ?? 14);
    const injured = (bot.health ?? 20) < 20 && (bot.food ?? 20) < 18;
    const danger = survival.shouldRetreat || threats.length > 0;
    if (threats.length) this.resumeAfterThreat = this.now() + 3000;
    if (bot.isSleeping) return;
    if (this.running) {
      if (danger) {
        this.interrupt();
        if (threats.length && !this.survivalManager._emergencyRunning) return this.survivalManager.handleAttacked(bot, { proactive: true });
      } else if (!this.urgent && (hungry || injured) &&
        (!this.pendingCooking || (bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8)) this.interrupt();
      return;
    }
    if (this.survivalManager._emergencyRunning || (bot._autoEating && !threats.length)) return;
    if (survival.shouldRetreat) return this.survivalManager.handleCriticalHealth(bot, survival);
    if (threats.length) return this.survivalManager.handleAttacked(bot, { attacker: bot.entities?.[threats[0].id], proactive: true });
    if (danger || bot.pvp?.target) return;
    if (this.now() < this.resumeAfterThreat) {
      this.job = 'recover-after-threat';
      const allowRaw = (bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8;
      if ((bot.food ?? 20) < 18 && this.config.safety.autoEatEnabled !== false && findBestFoodInInventory(bot, { allowRaw }) && this.ready({ key: 'eat' })) {
        return this.run(bot, { key: 'eat', label: 'Eat while recovering after a threat', tool: 'eat_food', args: { allowRaw } }, true);
      }
      return;
    }
    if (this.taskManager.pendingModeHandoff && bot.entity?.onGround === false) return;
    const counts = this.counts(bot);
    const urgent = hungry || injured;
    if (this.config.safety.autoEatEnabled !== false && (bot.food ?? 20) <= 8 && findBestFoodInInventory(bot, { allowRaw: true }) && this.ready({ key: 'eat' })) {
      this.job = 'eat';
      return this.run(bot, { key: 'eat', label: 'Eat before leaving for camp', tool: 'eat_food', args: { allowRaw: true } }, true);
    }
    const playerMoving = bot._playerNavigationActive || bot._followingPlayerName;
    // Acquire usable local prerequisites before a village trip or optional
    // biome stockpiling. Preserve emergency, night and explicit-task priority.
    if (this.localProgressionEnabled && !urgent && !this.suspended && !this.campHolding && !playerMoving &&
        !this.taskManager.activeTask && !this.taskManager.queue?.length && !this.taskManager.processing &&
        Number.isFinite(bot.time?.timeOfDay) && bot.time.timeOfDay < 10500) {
      const target = this.starterTarget(bot, counts);
      const starter = target && this.starterAction(bot, counts, target);
      if (starter) {
        this.job = 'starter-kit';
        if (this.ready(starter)) return this.run(bot, starter, false);
        const lastCode = this.craftFailureCodes?.get(starter.key);
        if (starter.tool === 'craft_item' && !['MISSING_INGREDIENTS', 'CRAFTING_TABLE_REQUIRED'].includes(lastCode)) return; // Keep the current workstation during a transient retry delay.
        if (starter.tool === 'craft_item' && lastCode === 'MISSING_INGREDIENTS') {
          const wood = this.treeAction(bot);
          if (this.ready(wood)) return this.run(bot, wood, false);
        }
      }
    }
    if (this.localProgressionEnabled && !this.biome?.underground && !this.suspended && !this.campHolding && !playerMoving &&
        !this.taskManager.activeTask && !this.taskManager.queue?.length && !this.taskManager.processing &&
        (!urgent || !findBestFoodInInventory(bot, { allowRaw: false }))) {
      const village = this.village.action(bot, this, { urgent });
      if (village) {
        this.job = village.job;
        if (village.action) return this.run(bot, village.action, urgent || village.job === 'village-sleep');
        const work = (village.restock && this.foodAction(bot, counts, { urgent })) || (!urgent && this.starterAction(bot, counts));
        if (this.ready(work)) return this.run(bot, work, urgent);
        if (!urgent) return; // Wait within reach of the village bed while daylight remains.
      }
    }
    const leavingShelter = this.campHolding;
    this.campHolding = false;
    if (this.config.safety.survivalBootstrapEnabled !== false && !this.suspended && !bot._playerNavigationActive && !bot._followingPlayerName &&
        (!this.taskManager.activeTask || bot.time?.timeOfDay >= 11200 || this.taskManager.activeTask.requestedBy === 'survival-starter')) {
      const allowRawHere = (bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8;
      const canEatHere = this.config.safety.autoEatEnabled !== false &&
        Boolean(findBestFoodInInventory(bot, { allowRaw: allowRawHere }));
      const camp = this.camp.action(bot, counts, this, { urgent: urgent && !canEatHere });
      if (camp?.hold) {
        this.campHolding = true;
        this.job = 'shelter';
        if (urgent && canEatHere) return this.run(bot, { key: 'eat', label: 'Eat inside the camp shelter', tool: 'eat_food', args: { allowRaw: allowRawHere } }, true);
        return;
      }
      if (camp && this.ready(camp)) {
        const active = this.taskManager.activeTask;
        const canInterrupt = urgent || Boolean(this.pausedTaskId) ||
          ['sleep_in_bed', 'activate_block'].includes(camp.tool) ||
          /Enter the camp|Return to camp before nightfall/.test(camp.label || '');
        if (!active || canInterrupt) {
          this.job = 'prepare-camp';
          return this.run(bot, camp, Boolean(urgent || this.pausedTaskId || (active && canInterrupt)));
        }
      }
    }
    if (leavingShelter) this.taskManager._processNext();
    if (!this.suspended && !bot._playerNavigationActive && !bot._followingPlayerName) {
      const active = this.taskManager.activeTask;
      const isStarter = active?.requestedBy === 'survival-starter';
      const allowPrep = !urgent && (!active || (isStarter && this.ready({ key: 'night:wool:interrupt' }))) &&
        (!this.localProgressionEnabled || !Number.isFinite(bot.time?.timeOfDay) || bot.time.timeOfDay >= 6500);
      const night = this.nightAction(bot, counts, { prepare: allowPrep });
      if (this.ready(night) && ((bot.food ?? 20) > 8 || !this.readyFoodCount(bot))) {
        const interruptActive = Boolean(this.pausedTaskId) || night.tool === 'sleep_in_bed' ||
          (isStarter && this.ready({ key: 'night:wool:interrupt' }));
        if (!active || interruptActive) {
          return this.run(bot, night, Boolean(this.pausedTaskId || (active && interruptActive) || night.tool === 'sleep_in_bed'));
        }
      }
      if (!active && !this.campHolding) {
        const hideout = this.emergencyHideoutAction(bot, counts, { urgent });
        if (hideout?.hold) {
          this.campHolding = true;
          this.job = 'emergency-shelter';
          this.jobProgressAt = this.now();
          return;
        }
        if (hideout && this.ready(hideout)) {
          this.job = 'emergency-shelter';
          return this.run(bot, hideout, false);
        }
        const time = bot.time?.timeOfDay;
        if (this.emergencyHideout && !urgent && Number.isFinite(time) && time >= 11500 && time <= 23458) {
          this.campHolding = true;
          this.job = 'emergency-shelter';
          this.jobProgressAt = this.now();
          return;
        }
      }
    }
    if (this.pausedTaskId && !hungry && !injured && !danger) {
      if (this.now() < this.resumeAfterThreat) return;
      const id = this.pausedTaskId;
      this.pausedTaskId = null;
      this.taskManager.endEmergency(id, { safe: true });
      this.taskManager._processNext();
    }
    const active = this.taskManager.activeTask;
    const mealTarget = this.config.safety.survivalCookedFoodReserve ?? 20;
    const meals = this.cookedFoodCount(bot);
    const starter = active?.requestedBy === 'survival-starter';
    const isFoodRecovery = Boolean(starter && /\b(stock[- ]food|food)\b/i.test(active?.instruction || ''));
    const needsFoodBreak = active && !isFoodRecovery && !this.suspended && !this.pausedTaskId && !bot._playerNavigationActive && !bot._followingPlayerName &&
      this.now() >= this.nextFoodBreak && this.ready({ key: 'hunt:stall:cooldown' }) &&
      (starter ? meals < mealTarget : (bot.food ?? 20) < 20 && this.readyFoodCount(bot) === 0);
    if (!urgent && needsFoodBreak) {
      const action = this.foodAction(bot, counts, { nearbyOnly: true });
      // Only pause healthy work for an immediate food source. Let the existing
      // hunger response handle exploration, station setup and fuel gathering.
      if (this.ready(action) && ['hunt_food', 'smelt_item'].includes(action.tool)) {
        this.nextFoodBreak = this.now() + 30000;
        return this.run(bot, { ...action, foodBreak: true }, true);
      }
    }
    if (!urgent && (this.suspended || bot._playerNavigationActive || bot._followingPlayerName || this.taskManager.activeTask || this.taskManager.queue?.length || this.taskManager.processing)) return;
    const needsSupplies = meals < mealTarget || this.foodReserve(bot) < (this.config.safety.survivalFoodReserve ?? 24);
    const allowRaw = (bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8;
    let action;
    const local = this.localProgressionEnabled && !this.suspended;
    if (!this.taskManager.activeTask) this.recoverCampBatch(bot);
    if (this.config.safety.autoEatEnabled !== false && urgent && findBestFoodInInventory(bot, { allowRaw })) {
      const eatAction = { key: 'eat', label: 'Eat before hunger becomes dangerous', tool: 'eat_food', args: { allowRaw } };
      if (this.ready(eatAction)) {
        this.job = 'eat';
        action = eatAction;
      }
    } else if ((needsSupplies && (urgent || !local)) || this.pendingCooking) {
      this.job = 'stock-food';
      action = this.foodAction(bot, counts, { urgent });
    }
    if (!urgent && local && !action) {
      const torch = this.torchAction(bot, counts);
      if (torch && this.ready(torch)) {
        this.job = 'light-cave';
        return this.run(bot, torch, false);
      }
      const biomeJob = this.biomeSupplyAction(bot, counts);
      if (this.ready(biomeJob?.action)) {
        this.job = biomeJob.job;
        return this.run(bot, biomeJob.action, false);
      }
      const job = progressionJob(this, bot, counts);
      this.job = job.id;
      action = job.action;
      const stallMs = this.biome?.forest && ['starter-kit', 'stock-wood'].includes(job.id) ? 45000 : 90000;
      const stalled = this.now() - this.jobProgressAt >= stallMs;
      if (stalled && job.id !== 'ready' && !this.ready(action)) this.requestModelRecovery(bot, `No verified supply or equipment progress for ${Math.round(stallMs / 1000)} seconds`);
      if (job.id === 'ready' && !needsSupplies) {
        if (this.config.safety.survivalRoamEnabled !== false && isOverworld(bot) && !this.biome?.underground &&
            Number.isFinite(bot.time?.timeOfDay) && bot.time.timeOfDay < 10500 &&
            (bot.food ?? 20) >= 14 && (bot.health ?? 20) >= 16) {
          const roam = this.exploreAction(bot, null);
          if (roam && this.ready(roam)) {
            this.job = 'explore-frontier';
            return this.run(bot, roam, false);
          }
        }
        return;
      }
    }
    if (!this.ready(action)) action = null;
    const needsStarter = !this.automaticCraftingPaused && this.config.safety.survivalBootstrapEnabled !== false && Boolean(this.starterTarget(bot, counts));
    if (!action && !urgent && needsStarter && !this.suspended) action = this.starterAction(bot, counts);
    // Waiting for a craft retry is not a reason to abandon the table and
    // explore elsewhere (which can trigger another unnecessary table craft).
    if (!this.ready(action)) {
      if (action?.tool === 'craft_item') return;
      action = null;
    }
    if (!action && !urgent && !this.suspended) {
      const invItems = bot.inventory?.items?.() || [];
      if (['mine-iron', 'mine-copper', 'mine-diamond', 'stock-food', 'starter-kit', 'explore-frontier'].includes(this.job) &&
          invItems.length >= 33 && this.ready({ key: 'inv:drop_trash' }) && this.registry?.has?.('drop_items')) {
        const trashSet = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'diorite', 'andesite', 'granite', 'tuff']);
        const trash = invItems.find(i => trashSet.has(i.name) && !(this.config.safety.protectedItems || []).includes(i.name));
        if (trash) {
          action = { key: 'inv:drop_trash', label: `Free inventory space by dropping ${trash.name}`,
            tool: 'drop_items', args: { itemName: trash.name, count: trash.count } };
        }
      }
      if (!action && !this.emergencyHideout && invItems.length < 33 && this.ready({ key: 'loot:pickup' }) &&
          this.registry?.has?.('collect_items')) {
        const VALUABLE_DROP_RE = /^(?:raw_(?:iron|copper|gold)|(?:iron|copper|gold)_ingot|diamond|coal|charcoal|emerald|shield|totem_of_undying|[a-z_]+_(?:sword|axe|pickaxe|shovel|helmet|chestplate|leggings|boots|bed))$/;
        const loot = Object.values(bot.entities || {}).find(e => {
          const item = e?.getDroppedItem?.();
          return e?.name === 'item' && item && VALUABLE_DROP_RE.test(item.name) && e.position &&
            bot.entity.position.distanceTo(e.position) <= 8;
        });
        if (loot) {
          const itemName = loot.getDroppedItem().name;
          action = { key: 'loot:pickup', label: `Collect dropped ${itemName}`,
            tool: 'collect_items', args: { maxDistance: 8, itemName } };
        }
      }
    }
    if (!action && (urgent || needsSupplies || needsStarter || (local && this.job !== 'ready')) && !this.suspended) {
      const feet = bot.entity.position.floored();
      const surfaceWalk = { key: 'biome:surface', label: 'Look for a safe route out of the cave', tool: 'go_to_surface',
        args: { searchRadius: 6, walkOnly: true }, routeTarget: feet };
      const surfaceClimb = { key: 'biome:surface:dig', label: 'Dig a safe way out of the cave', tool: 'go_to_surface',
        args: { searchRadius: 8, walkOnly: false }, timeoutMs: 45000, allowDig: true, routeTarget: feet };
      if ((this.biome?.underground && (needsStarter || readyFoodPoints(bot) < (this.config.safety.survivalFoodReserve ?? 24))) ||
          (this._loopBreaker?.escapeNeeded && !this.emergencyHideout)) {
        if (this.ready(surfaceWalk) && this.routeReady(bot, surfaceWalk.key, feet)) action = surfaceWalk;
        else if (this.ready(surfaceClimb) && this.routeReady(bot, surfaceClimb.key, feet)) action = surfaceClimb;
        if (action) this._loopBreaker.escapeNeeded = false;
      }
      if (!action) action = this.exploreAction(bot, urgent ? 'food' : needsStarter ? 'wood' : needsSupplies ? 'food' : null);
    }
    if (!action) {
      if (urgent) return;
      const nudge = this.idleNudgeAction(bot, survival);
      if (nudge) return this.run(bot, nudge, false);
      return;
    }
    return this.run(bot, action, urgent);
  }

  run(bot, action, urgent) {
    const generation = this.commandGeneration;
    this.urgent = urgent;
    const controller = new AbortController();
    this.controller = controller;
    this.running = Promise.resolve().then(async () => {
      if (urgent && !this.pausedTaskId) {
        const id = await this.taskManager.beginEmergency();
        if (generation === this.commandGeneration) this.pausedTaskId = id;
      }
      // A slow aborted LLM/tool must finish before local world actions begin.
      if (this.taskManager.activeTask || controller.signal.aborted || !this.isLive(bot)) {
        if (this.taskManager.activeTask && !controller.signal.aborted && action.tool === 'hunt_food') {
          this.noteHuntStatus(`${action.label} is waiting for the active task to pause.`);
        }
        return;
      }
      if (action.tool === 'craft_item') {
        if (this.automaticCraftingPaused) return;
        if (/_(pickaxe|axe)$/.test(action.args.itemName) && (this.counts(bot)[action.args.itemName] || 0) > 0) return;
      }
      bot._survivalRoutineActive = true;
      const movements = bot.pathfinder?.movements;
      const oldDig = movements?.canDig;
      const oldSprint = movements?.allowSprinting;
      const oldParkour = movements?.allowParkour;
      if (movements) {
        if (!action.allowDig) movements.canDig = false; // Searching for food must not tunnel through houses.
        movements.allowParkour = true;
        // Mineflayer-pathfinder needs sprinting to execute 2-3 block parkour jumps;
        // only throttle sprinting when hunger drops low.
        movements.allowSprinting = (bot.food ?? 20) > 10;
      }
      const beforeReserve = this.foodReserve(bot);
      const beforeFood = bot.food;
      const beforePos = bot.entity?.position?.clone?.() || null;
      const beforeInventory = this.counts(bot);
      const beforeCounts = JSON.stringify(beforeInventory);
      const nowTs = this.now();
      if (this.lastActionLog?.label === action.label && nowTs - this.lastActionLog.at < 15000) {
        this.logger?.debug?.(`[Survival] ${action.label}`);
      } else {
        this.lastActionLog = { label: action.label, at: nowTs };
        this.logger?.info?.(`[Survival] ${action.label}`);
      }
      const context = { bot, memoryManager: this.memoryManager, abortSignal: controller.signal,
        waitForToolSettlement: true, backgroundSurvival: true };
      let deadlineExpired = false;
      const deadline = setTimeout(() => {
        deadlineExpired = true;
        controller.abort();
      }, action.timeoutMs || (action.tool === 'hunt_food' ? 33000 : 20000));
      try {
        const smelting = action.tool === 'smelt_item';
        const iron = smelting && action.args.outputItem === 'iron_ingot';
        const checkpoint = this.camp.camp?.smelt;
        const furnacePosition = smelting && (!checkpoint || checkpoint.outputItem === action.args.outputItem) && this.campFurnace(bot);
        if (iron) this.pendingIron = true;
        if (smelting && !iron) this.pendingCooking = action.args;
        if (furnacePosition) this.camp.saveSmelt(action.args);
        const args = furnacePosition ? { ...action.args, furnacePosition } : action.args;
        let result = await this.registry.executeTool(action.tool, args, context);
        if (!controller.signal.aborted && result.ok && action.pickup && !result.pickupAttempted) {
          await this.registry.executeTool('collect_items', { maxDistance: 6 }, context);
        }
        if (!controller.signal.aborted && result.ok && (action.pickup || action.tool === 'eat_food') &&
            bot.food === beforeFood && JSON.stringify(this.counts(bot)) === beforeCounts) {
          await new Promise(resolve => setTimeout(resolve, 350));
        }
        if (deadlineExpired) result = { ok: false, errorCode: 'LOCAL_ACTION_TIMEOUT' };
        else if (controller.signal.aborted) return;
        if (smelting && !iron) this.needsCookingFuel = result.errorCode === 'MISSING_FUEL';
        const completedBatch = result.ok && !(result.collectedCount < result.requestedCount);
        if (smelting && (completedBatch || ['MISSING_SMELT_INPUT', 'FURNACE_BUSY'].includes(result.errorCode))) {
          if (iron) this.pendingIron = false;
          else this.pendingCooking = null;
          if (furnacePosition) this.camp.saveSmelt(null);
        }
        if (iron) this.needsIronFuel = result.errorCode === 'MISSING_FUEL';
        const afterInventory = this.counts(bot);
        const craftedGain = action.tool === 'craft_item' ? (afterInventory[action.args.itemName] || 0) - (beforeInventory[action.args.itemName] || 0) : 0;
        action.onResult?.(result);
        const changed = action.verify ? action.verify(result) : action.tool === 'craft_item' ? craftedGain > 0
          : action.tool === 'sleep_in_bed' ? Boolean(result.wokeNormally || result.stillSleeping)
          : JSON.stringify(afterInventory) !== beforeCounts || this.foodReserve(bot) > beforeReserve || bot.food > beforeFood;
        const progressed = result.ok && (Object.keys(afterInventory).some(name => afterInventory[name] > (beforeInventory[name] || 0)) ||
          bot.food > beforeFood || (['equip_item', 'sleep_in_bed'].includes(action.tool) && changed));
        this.recentAttempts.push({ tool: action.tool, args, ok: result.ok === true,
          errorCode: result.errorCode || null, progressed });
        this.recentAttempts = this.recentAttempts.slice(-6);
        const searching = action.key.startsWith('explore:') ||
          (this.job === 'find-village' && action.key.startsWith('village:walk:')) || action.key === 'biome:surface';
        if (progressed || (this.job === 'mine-iron' && action.tool === 'excavate_pattern' && result.ok)) this.searchSteps = 0;
        else if (searching) this.searchSteps++;
        if (action.tool === 'craft_item') {
          const name = action.args.itemName;
          if (craftedGain > 0) {
            this.craftingFaults.delete(name);
            this.craftFailureCodes?.delete(action.key);
          } else if (result.errorCode) {
            this.craftFailureCodes?.set(action.key, result.errorCode);
          }
          if (craftedGain <= 0 && (result.ok || /^CRAFT_(OUTPUT|RESULT|SYNC)|^INVENTORY_BUSY$/.test(result.errorCode || ''))) {
            const failures = (this.craftingFaults.get(name) || 0) + 1;
            this.craftingFaults.set(name, failures);
            if (failures >= 2) {
              this.automaticCraftingPaused = true;
              this.logger?.warn?.(`[Survival] Automatic crafting paused: ${name} twice produced no verified output (${result.errorCode || 'NO_OUTPUT'}). Food/threat protection stays active; fix inventory synchronization before issuing a new command.`);
            }
          }
        }
        if (result.ok && action.key.startsWith('explore:')) this.visited.add(action.key);
        const surfaceUnmoved = action.tool === 'go_to_surface' && result.ok && beforePos && bot.entity?.position &&
          bot.entity.position.distanceTo(beforePos) < 1.5;
        // Successful tool text alone cannot establish that food/materials arrived.
        if (!result.ok || surfaceUnmoved || ((action.verify || !['move_to', 'go_to_surface'].includes(action.tool)) && !changed)) {
          if (action.foodBreak) this.nextFoodBreak = this.now() + 3000;
          const count = (this.failureCounts.get(action.key) || 0) + 1;
          this.failureCounts.set(action.key, count);
          const code = surfaceUnmoved ? 'SURFACE_NO_PROGRESS' : (result.errorCode || 'NO_VERIFIED_OUTPUT');
          const needsCraftTable = action.tool === 'craft_item' && code === 'CRAFTING_TABLE_REQUIRED' && !(beforeInventory.crafting_table > 0);
          const backoffMs = action.tool === 'eat_food' ? 3000
            : action.tool === 'craft_item' && (code === 'MISSING_INGREDIENTS' || needsCraftTable) ? 5000
            : Math.min(300000, 30000 * Math.pow(2, count - 1));
          const noRoomFailure =
            (action.tool === 'craft_item' && code === 'CRAFTING_TABLE_REQUIRED' && beforeInventory.crafting_table > 0) ||
            (action.tool === 'smelt_item' && code === 'FURNACE_REQUIRED' && beforeInventory.furnace > 0) ||
            code === 'NO_BED_SPACE';
          let effectiveBackoffMs = backoffMs;
          if (action.tool === 'craft_item' && code === 'CRAFTING_TABLE_REQUIRED') {
            this.failures.set('station:table:unreachable', this.now() + (beforeInventory.crafting_table > 0 ? 30000 : 60000));
          }
          if (noRoomFailure) {
            this._loopBreaker ||= { sig: null, count: 0, escapeNeeded: false };
            this._loopBreaker.escapeNeeded = true;
          }
          if (beforePos && bot.entity?.position && bot.entity.position.distanceTo(beforePos) < 1 && !changed) {
            const f = bot.entity.position.floored();
            const sig = `${action.tool}|${code}|${f.x},${f.y},${f.z}`;
            this._loopBreaker ||= { sig: null, count: 0, escapeNeeded: false };
            if (this._loopBreaker.sig === sig) this._loopBreaker.count += 1;
            else { this._loopBreaker.sig = sig; this._loopBreaker.count = 1; }
            if (this._loopBreaker.count >= 3) {
              effectiveBackoffMs = action.tool === 'eat_food'
                ? Math.max(effectiveBackoffMs, 30000)
                : Math.max(effectiveBackoffMs, 300000);
              this._loopBreaker.escapeNeeded = true;
              this._loopBreaker.count = 0;
              this.logger?.warn?.(`[Survival] Anti-loop breaker tripped for ${action.tool} (${code}) at (${f.x},${f.y},${f.z}); cooling ${Math.round(effectiveBackoffMs / 1000)}s and seeking open space.`);
            }
          }
          if (action.routeTarget && (ROUTE_FAILURE.test(code) || deadlineExpired)) {
            if (this.routeFailures.size >= 128) this.routeFailures.delete(this.routeFailures.keys().next().value);
            this.routeFailures.set(action.key, { context: routeKey(bot, action.routeTarget), until: this.now() + effectiveBackoffMs });
          } else this.failures.set(action.key, this.now() + effectiveBackoffMs);
          if (action.tool === 'hunt_food' && /bed wool/.test(action.label || '')) {
            // Avoid repeatedly cancelling active starter work when sheep wool hunts fail.
            this.failures.set('night:wool:interrupt', this.now() + 120000);
          }
          if (action.tool === 'hunt_food') {
            this.huntStreakFailures = (this.huntStreakFailures || 0) + 1;
            if (this.huntStreakFailures >= 2) {
              const coolMs = Math.min(120000, 30000 * Math.pow(2, this.huntStreakFailures - 2));
              this.failures.set('hunt:stall:cooldown', this.now() + coolMs);
              this.nextFoodBreak = Math.max(this.nextFoodBreak || 0, this.now() + coolMs);
            }
          }
          if (action.tool === 'move_to' && action.args?.walkOnly && /NO_PATH|BOT_STUCK/.test(code)) {
            const curFeet = bot.entity.position.floored();
            if (this._noPathMovePos && curFeet.distanceTo(this._noPathMovePos) < 1.5) {
              this._noPathMoveStreak = (this._noPathMoveStreak || 0) + 1;
            } else {
              this._noPathMovePos = curFeet;
              this._noPathMoveStreak = 1;
            }
            if (this._noPathMoveStreak >= 3) {
              this.failures.set('idle:nudge:cooldown', this.now() + 10000);
            }
          }
          if (action.label === 'Gather nearby tree wood') {
            this.harvestStreakFailures = (this.harvestStreakFailures || 0) + 1;
            if (this.harvestStreakFailures >= 3) {
              this.failures.set('harvest:wood:cooldown', this.now() + 15000);
              this.harvestStreakFailures = 0;
            }
          }
          if (action.label === 'Gather exposed stone for starter equipment') {
            this.stoneStreakFailures = (this.stoneStreakFailures || 0) + 1;
            if (this.stoneStreakFailures >= 2) {
              this.failures.set('harvest:stone:cooldown', this.now() + 20000);
              this.stoneStreakFailures = 0;
            }
          }
          if (action.label === 'Mine exposed iron for the next upgrade' && code === 'MINING_TRAVEL_TIMEOUT') {
            this.ironStreakFailures = (this.ironStreakFailures || 0) + 1;
            if (this.ironStreakFailures >= 2) {
              this.failures.set('harvest:iron:cooldown', this.now() + 90000);
              this.ironStreakFailures = 0;
            }
          }
          const message = `[Survival] ${action.label} failed (${code}); retry deferred for ${Math.round(backoffMs / 1000)} seconds. ${result.error || ''}`;
          const category = `${action.tool}:${code}`;
          if (EXPECTED_RETRY.test(code) || ROUTE_FAILURE.test(code) || (this.failureWarnings.get(category) ?? -Infinity) + 60000 > this.now()) {
            this.logger?.debug?.(message);
          } else {
            this.failureWarnings.set(category, this.now());
            this.logger?.warn?.(message);
          }
        } else {
          if (progressed) this.jobProgressAt = this.now();
          if (action.tool === 'hunt_food') {
            this.huntStreakFailures = 0;
            this.failures.delete('hunt:stall:cooldown');
          }
          if (action.tool === 'move_to') {
            this._noPathMoveStreak = 0;
            this._noPathMovePos = null;
          }
          if (['move_to', 'go_to_surface'].includes(action.tool) && beforePos && bot.entity?.position &&
              bot.entity.position.distanceTo(beforePos) >= 2) {
            this.failures.delete('station:table:unreachable');
            this._loopBreaker = { sig: null, count: 0, escapeNeeded: false };
          }
          if (action.label === 'Gather nearby tree wood') {
            this.harvestStreakFailures = 0;
            this.failures.delete('harvest:wood:cooldown');
          }
          if (action.label === 'Gather exposed stone for starter equipment') {
            this.stoneStreakFailures = 0;
            this.failures.delete('harvest:stone:cooldown');
          }
          if (action.label === 'Mine exposed iron for the next upgrade') {
            this.ironStreakFailures = 0;
            this.failures.delete('harvest:iron:cooldown');
          }
          this.failureCounts.delete(action.key);
          this.routeFailures.delete(action.key);
        }
        // Village scouting and starter actions return before tick's fallback
        // watchdog. Inspect their outcomes here so walking cannot bypass it.
        if (!urgent && !progressed && (searching || action.tool !== 'move_to')) {
          const stallMs = this.biome?.forest && ['starter-kit', 'stock-wood'].includes(this.job) ? 45000 : 90000;
          if (this.searchSteps >= 3) this.requestModelRecovery(bot, 'Three search moves produced no verified supplies');
          else if (this.now() - this.jobProgressAt >= stallMs) this.requestModelRecovery(bot, `No verified supply or equipment progress for ${Math.round(stallMs / 1000)} seconds`);
        }
      } finally {
        clearTimeout(deadline);
        if (movements) { movements.canDig = oldDig; movements.allowSprinting = oldSprint; movements.allowParkour = oldParkour; }
        bot._survivalRoutineActive = false;
      }
    }).catch(err => {
      this.failures.set(action.key, this.now() + 30000);
      if (!controller.signal.aborted) this.logger?.debug?.(`Survival action failed: ${err.message}`);
    }).finally(() => {
      if (controller.signal.aborted && generation === this.commandGeneration && !this.routeFailures.has(action.key)) {
        this.failures.set(action.key, Math.max(this.failures.get(action.key) || 0, this.now() + 10000));
      }
      this.running = null;
      this.controller = null;
      this.urgent = false;
      this.taskManager._processNext();
    });
    return this.running;
  }
}

module.exports = { SurvivalRoutine, planksForWood };
