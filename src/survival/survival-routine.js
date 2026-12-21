'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { gameModeFrom } = require('../utils/game-mode');
const { evaluateSurvivalState, checkBlockBreakPermission } = require('../utils/safety');
const { findBestFoodInInventory } = require('../bot/events');
const { createLearnedRiskCost } = require('../bot/learned-navigation-risk');
const { FUEL_ITEMS } = require('../planning/crafting-planner');
const { urgentThreats, visibleThreat } = require('./threats');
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
    this.scoreboard = new SurvivalScoreboard({ memory: memoryManager, requests, now });
    this.running = null;
    this.urgent = false;
    this.failures = new Map();
    this.failureCounts = new Map();
    this.routeFailures = new Map();
    this.visited = new Set();
    this.commandGeneration = 0;
    this.craftingFaults = new Map();
    this.automaticCraftingPaused = false;
  }

  get holdsTasks() { return this.urgent || this.campHolding || this.bot?.isSleeping || this.survivalManager._emergencyRunning; }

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
    this.automaticCraftingPaused = false;
    this.nextFoodBreak = 0;
    this.nextHuntStatus = 0;
    this.resumeAfterThreat = 0;
    this.pendingCooking = null;
    this.needsCookingFuel = false;
    this.pendingIron = false;
    this.needsIronFuel = false;
    this.onDeath = () => { this.dead = true; this.campHolding = false; this.scoreboard.death(); this.interrupt(); this.survivalManager._emergencyController?.abort(); };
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
    };
    let context = `${gameModeFrom(bot)}/${bot.game?.dimension}`;
    this.onGame = () => {
      const current = `${gameModeFrom(bot)}/${bot.game?.dimension}`;
      if (current === context) return;
      context = current;
      this.biomeSurvey = null;
      this.campHolding = false;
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
        bot._playerNavigationActive || bot._followingPlayerName) return;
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
    if (this.now() < this.nextHuntStatus) return;
    this.nextHuntStatus = this.now() + 15000;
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
      const logEquivalent = Object.entries(counts).reduce((sum, [name, count]) => sum +
        (planksForWood(bot, name) ? count : name.endsWith('_planks') ? count / 4 : 0), 0);
      if (logEquivalent < 6) return { job: 'stock-wood', action: this.treeAction(bot, Math.min(28, this.config.safety.survivalSearchRadius ?? 64)) };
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
    const table = counts.crafting_table || bot.findBlock?.({ matching: bot.registry?.blocksByName?.crafting_table?.id ?? -1, maxDistance: 8 });
    if (!this.automaticCraftingPaused && (counts.wheat || 0) >= 3 && table && this.ready({ key: 'craft:bread' })) return { key: 'craft:bread', label: 'Craft bread from wheat', tool: 'craft_item', args: { itemName: 'bread', count: 1 } };
    const drop = Object.values(bot.entities || {}).find(e => {
      const item = e.getDroppedItem?.();
      return e.name === 'item' && item && bot.registry?.foodsByName?.[item.name] && e.position &&
        bot.entity.position.distanceTo(e.position) <= 8;
    });
    if (drop && this.ready({ key: 'food:drops' })) return { key: 'food:drops', label: 'Collect dropped food', tool: 'collect_items',
      args: { maxDistance: 8, itemName: drop.getDroppedItem().name } };
    const crop = this.harvest(bot, b => {
      const age = Number(b.getProperties?.().age);
      return (['carrots', 'potatoes', 'wheat'].includes(b.name) && age >= 7) || (b.name === 'beetroots' && age >= 3);
    }, 'Harvest ripe food');
    if (crop) return crop;
    return this.huntAction(bot, counts, { urgent });
  }

  huntAction(bot, counts, { urgent = false, nearbyOnly = false } = {}) {
    if (this.pendingCooking || this.config.safety.allowFoodHunting === false || Object.keys(COOKING).some(name => counts[name] > 0)) return null;
    const armed = Object.keys(counts).some(name => /_(sword|axe)$/.test(name));
    if (!urgent && !armed && !nearbyOnly && this.config.safety.survivalBootstrapEnabled !== false) return null;
    const radius = nearbyOnly ? (armed ? 16 : 6) : 64;
    const maxDistance = Math.min(radius, this.config.safety.survivalSearchRadius ?? 64);
    const diagnostics = {};
    const animal = findFoodAnimal(bot, { maxDistance, memoryManager: this.memoryManager,
      shouldTry: entity => this.ready({ key: `hunt:${entity.id}` }) && this.routeReady(bot, `hunt:${entity.id}`, entity.position), diagnostics });
    if (!animal) {
      if (diagnostics.seen) this.noteHuntStatus(`Detected ${diagnostics.seen} nearby food animals but found no eligible hunt (${Object.keys(diagnostics.rejected || {}).join(', ')}).`);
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
      if (this.config.safety.allowFoodHunting === false) return null;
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
    const advancedPick = has(/^(stone|iron|diamond|netherite)_pickaxe$/);
    const advancedAxe = has(/^(stone|iron|diamond|netherite)_axe$/);
    const hasPick = advancedPick || has(/^(wooden|golden)_pickaxe$/);
    const hasAxe = advancedAxe || has(/^(wooden|golden)_axe$/);
    const station = name => (counts[name] || 0) > 0 || this.camp.hasStation(bot, name) ||
      Boolean(bot.findBlock?.({ matching: bot.registry?.blocksByName?.[name]?.id ?? -1, maxDistance: 8 }));
    return !hasPick ? 'wooden_pickaxe' : !hasAxe ? 'wooden_axe' : !advancedPick ? 'stone_pickaxe' : !advancedAxe ? 'stone_axe' : !station('furnace') ? 'furnace' : null;
  }

  starterAction(bot, counts, target = this.starterTarget(bot, counts)) {
    if (!target || this.automaticCraftingPaused) return null;
    const names = Object.keys(counts);
    const craft = (itemName, count = 1) => ({ key: `craft:${itemName}`, label: `Craft ${itemName}`, tool: 'craft_item', args: { itemName, count } });
    const table = counts.crafting_table || bot.findBlock?.({ matching: bot.registry?.blocksByName?.crafting_table?.id ?? -1, maxDistance: 8 });
    const returnToTable = !table && this.camp.returnForStation(bot, this, 'crafting_table');
    const usesSticks = /_(?:pickaxe|axe|shovel)$/.test(target);
    const plank = names.find(n => n.endsWith('_planks') && counts[n] >= 2);
    const plankCount = names.filter(n => n.endsWith('_planks')).reduce((sum, n) => sum + counts[n], 0);
    const needsTable = !table && !returnToTable;
    const woodNeeded = needsTable || (target.startsWith('wooden_') && plankCount < 3) || (usesSticks && (counts.stick || 0) < 2 && !plank);
    if (woodNeeded && plankCount < (needsTable ? 4 : 3)) {
      const log = names.find(n => planksForWood(bot, n));
      if (log) return craft(planksForWood(bot, log), 4);
      return this.treeAction(bot);
    }
    if (!table) return returnToTable || craft('crafting_table');
    if (usesSticks && (counts.stick || 0) < 2) return craft('stick', 4);
    const stoneNeeded = target === 'furnace' ? 8 : target === 'stone_shovel' ? 1 : target.startsWith('stone_') ? 3 : 0;
    if ((counts.cobblestone || 0) < stoneNeeded) {
      return this.harvest(bot, b => b.name === 'stone', 'Gather exposed stone for starter equipment', b =>
        Math.abs(b.position.y - bot.entity.position.y) <= 3 &&
        [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]].some(v => bot.blockAt(b.position.offset(...v))?.name === 'air'));
    }
    return craft(target);
  }

  exploreAction(bot, purpose) {
    if (!bot.blockAt || !this.origin) return null;
    const radius = this.config.safety.survivalExploreRadius ?? 128;
    const feet = bot.entity.position.floored();
    const threats = evaluateSurvivalState(bot, this.config).nearbyHostiles;
    const candidates = [];
    for (const [dx, dz] of [[8, 0], [0, 8], [-8, 0], [0, -8], [6, 6], [-6, 6], [-6, -6], [6, -6]]) {
      for (const dy of [0, 1, -1, 2, -2, 3, -3]) {
        const p = feet.offset(dx, dy, dz);
        const key = `explore:${Math.floor(p.x / 4)},${Math.floor(p.z / 4)}`;
        if (p.distanceTo(this.origin) > radius || this.visited.has(key) || !this.ready({ key })) continue;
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
    candidates.sort((a, b) => a.risk - b.risk || Number(Boolean(b.preferred)) - Number(Boolean(a.preferred)));
    const safe = candidates.filter(row => row.risk === candidates[0]?.risk);
    return rankWalkRoutes(bot, safe)[0]?.action || null;
  }

  async tick() {
    const bot = this.bot;
    if (!this.isLive(bot)) { this.interrupt(); return; }
    this.biome = biomeAt(bot);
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
      } else if (!this.urgent && (hungry || injured)) this.interrupt();
      return;
    }
    if (this.survivalManager._emergencyRunning || (bot._autoEating && !threats.length)) return;
    if (survival.shouldRetreat) return this.survivalManager.handleCriticalHealth(bot, survival);
    if (threats.length) return this.survivalManager.handleAttacked(bot, { attacker: bot.entities?.[threats[0].id], proactive: true });
    if (danger || bot.pvp?.target) return;
    if (this.taskManager.pendingModeHandoff && bot.entity?.onGround === false) return;
    const counts = this.counts(bot);
    const urgent = hungry || injured;
    if (this.config.safety.autoEatEnabled !== false && (bot.food ?? 20) <= 8 && findBestFoodInInventory(bot) && this.ready({ key: 'eat' })) {
      this.job = 'eat';
      return this.run(bot, { key: 'eat', label: 'Eat before leaving for camp', tool: 'eat_food', args: {} }, true);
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
        if (starter.tool === 'craft_item') return; // Keep the current workstation during a retry delay.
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
      const canEatHere = this.config.safety.autoEatEnabled !== false &&
        Boolean(findBestFoodInInventory(bot, { allowRaw: (bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8 }));
      const camp = this.camp.action(bot, counts, this, { urgent: urgent && !canEatHere });
      if (camp?.hold) {
        this.campHolding = true;
        this.job = 'shelter';
        if (urgent && canEatHere) return this.run(bot, { key: 'eat', label: 'Eat inside the camp shelter', tool: 'eat_food', args: {} }, true);
        return;
      }
      if (camp && this.ready(camp)) {
        this.job = 'prepare-camp';
        return this.run(bot, camp, Boolean(this.taskManager.activeTask || this.pausedTaskId || urgent));
      }
    }
    if (leavingShelter) this.taskManager._processNext();
    if (!this.suspended && !bot._playerNavigationActive && !bot._followingPlayerName) {
      const night = this.nightAction(bot, counts, { prepare: !urgent && (!this.localProgressionEnabled ||
        !Number.isFinite(bot.time?.timeOfDay) || bot.time.timeOfDay >= 6500) });
      if (this.ready(night) && ((bot.food ?? 20) > 8 || !this.readyFoodCount(bot))) {
        return this.run(bot, night, Boolean(this.taskManager.activeTask || this.pausedTaskId || night.tool === 'sleep_in_bed'));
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
    const needsFoodBreak = active && !this.suspended && !this.pausedTaskId && !bot._playerNavigationActive && !bot._followingPlayerName &&
      this.now() >= this.nextFoodBreak && (starter ? meals < mealTarget : (bot.food ?? 20) < 20 && this.readyFoodCount(bot) === 0);
    if (!urgent && needsFoodBreak) {
      const action = this.foodAction(bot, counts, { nearbyOnly: true });
      // Only pause healthy work for an immediate food source. Let the existing
      // hunger response handle exploration, station setup and fuel gathering.
      if (this.ready(action) && ['hunt_food', 'smelt_item'].includes(action.tool)) {
        this.nextFoodBreak = this.now() + 20000;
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
      this.job = 'eat';
      action = { key: 'eat', label: 'Eat before hunger becomes dangerous', tool: 'eat_food', args: {} };
      if (!this.ready(action)) return;
    } else if ((needsSupplies && (urgent || !local)) || this.pendingCooking) {
      this.job = 'stock-food';
      action = this.foodAction(bot, counts, { urgent });
    }
    if (!urgent && local && !action) {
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
      if (job.id === 'ready' && !needsSupplies) return;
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
    if (!action && (urgent || needsSupplies || needsStarter || (local && this.job !== 'ready')) && !this.suspended) {
      const feet = bot.entity.position.floored();
      const surface = { key: 'biome:surface', label: 'Look for a safe route out of the cave', tool: 'go_to_surface',
        args: { searchRadius: 6, walkOnly: true }, routeTarget: feet };
      if (this.biome?.underground && (needsStarter || readyFoodPoints(bot) < (this.config.safety.survivalFoodReserve ?? 24)) &&
          this.ready(surface) && this.routeReady(bot, surface.key, feet)) action = surface;
      else action = this.exploreAction(bot, urgent ? 'food' : needsStarter ? 'wood' : needsSupplies ? 'food' : null);
    }
    if (!action) return;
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
      if (movements) {
        movements.canDig = false; // Searching for food must not tunnel through houses.
        movements.allowSprinting = false; // Conserve hunger while finding a supply.
      }
      const beforeReserve = this.foodReserve(bot);
      const beforeFood = bot.food;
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
        if (progressed) this.searchSteps = 0;
        else if (searching) this.searchSteps++;
        if (action.tool === 'craft_item') {
          const name = action.args.itemName;
          if (craftedGain > 0) this.craftingFaults.delete(name);
          else if (result.ok || /^CRAFT_(OUTPUT|RESULT|SYNC)|^INVENTORY_BUSY$/.test(result.errorCode || '')) {
            const failures = (this.craftingFaults.get(name) || 0) + 1;
            this.craftingFaults.set(name, failures);
            if (failures >= 2) {
              this.automaticCraftingPaused = true;
              this.logger?.warn?.(`[Survival] Automatic crafting paused: ${name} twice produced no verified output (${result.errorCode || 'NO_OUTPUT'}). Food/threat protection stays active; fix inventory synchronization before issuing a new command.`);
            }
          }
        }
        if (result.ok && action.key.startsWith('explore:')) this.visited.add(action.key);
        // Successful tool text alone cannot establish that food/materials arrived.
        if (!result.ok || ((action.verify || !['move_to', 'go_to_surface'].includes(action.tool)) && !changed)) {
          if (action.foodBreak) this.nextFoodBreak = this.now() + 3000;
          const count = (this.failureCounts.get(action.key) || 0) + 1;
          this.failureCounts.set(action.key, count);
          const backoffMs = action.tool === 'eat_food' ? 3000 : Math.min(300000, 30000 * Math.pow(2, count - 1));
          const code = result.errorCode || 'NO_VERIFIED_OUTPUT';
          if (action.routeTarget && (ROUTE_FAILURE.test(code) || deadlineExpired)) {
            if (this.routeFailures.size >= 128) this.routeFailures.delete(this.routeFailures.keys().next().value);
            this.routeFailures.set(action.key, { context: routeKey(bot, action.routeTarget), until: this.now() + backoffMs });
          } else this.failures.set(action.key, this.now() + backoffMs);
          if (action.label === 'Gather nearby tree wood') {
            this.harvestStreakFailures = (this.harvestStreakFailures || 0) + 1;
            if (this.harvestStreakFailures >= 3) {
              this.failures.set('harvest:wood:cooldown', this.now() + 15000);
              this.harvestStreakFailures = 0;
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
          if (action.label === 'Gather nearby tree wood') {
            this.harvestStreakFailures = 0;
            this.failures.delete('harvest:wood:cooldown');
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
        if (movements) { movements.canDig = oldDig; movements.allowSprinting = oldSprint; }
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
