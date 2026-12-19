'use strict';

const { Vec3 } = require('vec3');
const { gameModeFrom } = require('../utils/game-mode');
const { evaluateSurvivalState, checkBlockBreakPermission } = require('../utils/safety');
const { findBestFoodInInventory } = require('../bot/events');
const { createLearnedRiskCost } = require('../bot/learned-navigation-risk');
const { stopPathfinder } = require('../bot/plugins');
const { FUEL_ITEMS } = require('../planning/crafting-planner');
const { urgentThreats } = require('./threats');
const { FOOD_DROPS, findFoodAnimal } = require('./food-hunting');
const { WOOL_COLORS, isOverworld, canSleepNow, sheepWool } = require('./night-survival');

const COOKING = { beef: 'cooked_beef', porkchop: 'cooked_porkchop', mutton: 'cooked_mutton', chicken: 'cooked_chicken', rabbit: 'cooked_rabbit', cod: 'cooked_cod', salmon: 'cooked_salmon', potato: 'baked_potato' };

function planksForWood(bot, name) {
  const wood = String(name || '').replace(/^stripped_/, '');
  if (!/_(log|wood|stem|hyphae)$/.test(wood)) return null;
  const output = wood.replace(/_(log|wood|stem|hyphae)$/, '_planks');
  return bot.registry?.itemsByName?.[output] ? output : null;
}

// Local, bounded decisions: these actions use the normal tool/learning pipeline,
// not an LLM conversation or a restored objective from a previous world.
class SurvivalRoutine {
  constructor({ config, registry, survivalManager, taskManager, memoryManager, logger, now = Date.now }) {
    Object.assign(this, { config, registry, survivalManager, taskManager, memoryManager, logger, now });
    this.running = null;
    this.urgent = false;
    this.failures = new Map();
    this.failureCounts = new Map();
    this.visited = new Set();
    this.commandGeneration = 0;
    this.craftingFaults = new Map();
    this.automaticCraftingPaused = false;
  }

  get holdsTasks() { return this.urgent || this.bot?.isSleeping || this.survivalManager._emergencyRunning; }

  attach(bot) {
    this.detach();
    this.bot = bot;
    this.origin = bot.entity.position.clone();
    this.exploreRisk = createLearnedRiskCost(bot, { memoryManager: this.memoryManager, config: this.config, now: this.now });
    this.failures.clear();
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
    this.onDeath = () => { this.dead = true; this.interrupt(); this.survivalManager._emergencyController?.abort(); };
    this.onSpawn = () => {
      this.dead = false;
      this.origin = bot.entity.position.clone();
      this.failures.clear();
      this.failureCounts.clear();
      this.visited.clear();
      this.pendingCooking = null;
      this.nextFoodBreak = 0;
      this.craftingFaults.clear();
      this.automaticCraftingPaused = false;
    };
    let context = `${gameModeFrom(bot)}/${bot.game?.dimension}`;
    this.onGame = () => {
      const current = `${gameModeFrom(bot)}/${bot.game?.dimension}`;
      if (current === context) return;
      context = current;
      this.interrupt(); this.pendingCooking = null; this.nextFoodBreak = 0; this.survivalManager._emergencyController?.abort();
    };
    bot.on('death', this.onDeath);
    bot.on('spawn', this.onSpawn);
    bot.on('game', this.onGame);
    this.dead = false;
    this.onWake = () => this.taskManager._processNext();
    bot.on('wake', this.onWake);
    this.timer = setInterval(() => { this.tick().catch(err => this.logger?.warn?.(`Survival routine: ${err.message}`)); }, 500);
    this.timer.unref?.();
  }

  detach() {
    this.commandGeneration++;
    clearInterval(this.timer);
    this.interrupt();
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
    this.craftingFaults.clear();
    this.automaticCraftingPaused = false;
    this.pausedTaskId = null; // A new human objective supersedes an old emergency resume.
    this.interrupt({ backgroundOnly: true });
  }

  suspend() {
    this.commandGeneration++;
    this.suspended = true;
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

  treeAction(bot) {
    return this.harvest(bot, b => /_log$/.test(b.name) && Math.abs(b.position.y - bot.entity.position.y) <= 4 &&
      Boolean(bot.findBlock?.({ point: b.position, matching: leaf => leaf.name?.endsWith('_leaves') && ![true, 'true'].includes(leaf.getProperties?.().persistent), maxDistance: 6 })), 'Gather nearby tree wood');
  }

  cookingAction(bot, counts) {
    const input = this.pendingCooking?.inputItem || Object.keys(COOKING).find(name => counts[name] > 0);
    if (!input) return null;
    const furnace = counts.furnace || bot.findBlock?.({ matching: bot.registry?.blocksByName?.furnace?.id ?? -1, maxDistance: 8 });
    if (!furnace) {
      const hasPick = Object.keys(counts).some(n => /_pickaxe$/.test(n));
      return this.starterAction(bot, counts, hasPick || (counts.cobblestone || 0) >= 8 ? 'furnace' : 'wooden_pickaxe');
    }
    const missing = Math.max(1, (this.config.safety.survivalCookedFoodReserve ?? 20) - this.cookedFoodCount(bot));
    const action = { key: `cook:${input}`, label: `Cook ${input} and collect the food`, tool: 'smelt_item', args: { inputItem: input, outputItem: COOKING[input], count: Math.min(2, missing), resumeExisting: true }, timeoutMs: 35000 };
    const log = Object.keys(counts).find(n => counts[n] > 0 && planksForWood(bot, n));
    if (log && !(counts.coal || counts.charcoal) && !Object.keys(counts).some(n => n.endsWith('_planks') && counts[n] > 0)) {
      if (this.automaticCraftingPaused) return null;
      const planks = planksForWood(bot, log);
      return { key: `craft:${planks}`, label: 'Convert available wood into efficient cooking fuel', tool: 'craft_item', args: { itemName: planks, count: 4 } };
    }
    if ((this.pendingCooking && !this.needsCookingFuel) || FUEL_ITEMS.some(f => counts[f.name] > 0)) return this.ready(action) ? action : null;
    const hasPick = Object.keys(counts).some(n => /_pickaxe$/.test(n));
    const coal = hasPick && this.harvest(bot, b => ['coal_ore', 'deepslate_coal_ore'].includes(b.name) && Math.abs(b.position.y - bot.entity.position.y) <= 3 &&
      [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]].some(v => bot.blockAt(b.position.offset(...v))?.name === 'air'), 'Gather nearby coal for cooking');
    return coal || this.treeAction(bot);
  }

  blocks(bot, predicate, radius = this.config.safety.survivalSearchRadius ?? 64) {
    if (!bot.findBlocks || !bot.blockAt) return [];
    return (bot.findBlocks({ matching: predicate, maxDistance: radius, count: 48 }) || [])
      .map(p => bot.blockAt(p)).filter(b => b && predicate(b))
      .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
  }

  harvest(bot, predicate, label) {
    const block = this.blocks(bot, predicate).find(b => {
      if (!this.ready({ key: `harvest:${b.position}` })) return false;
      if (!checkBlockBreakPermission(bot, b, this.config, this.memoryManager).allowed) return false;
      if (this.memoryManager?.isProtectedPosition?.(b.position, bot.game?.dimension || 'overworld')?.protected) return false;
      return true;
    });
    return block ? { key: `harvest:${block.position}`, label, tool: 'mine_block', args: { x: block.position.x, y: block.position.y, z: block.position.z }, pickup: true } : null;
  }

  foodAction(bot, counts, { urgent = false, nearbyOnly = false } = {}) {
    const cooking = this.cookingAction(bot, counts);
    if (this.ready(cooking)) return cooking;
    if (nearbyOnly) return this.huntAction(bot, counts, { urgent, nearbyOnly });
    const table = counts.crafting_table || bot.findBlock?.({ matching: bot.registry?.blocksByName?.crafting_table?.id ?? -1, maxDistance: 8 });
    if (!this.automaticCraftingPaused && (counts.wheat || 0) >= 3 && table && this.ready({ key: 'craft:bread' })) return { key: 'craft:bread', label: 'Craft bread from wheat', tool: 'craft_item', args: { itemName: 'bread', count: 1 } };
    const drop = Object.values(bot.entities || {}).find(e => {
      const item = e.getDroppedItem?.();
      return e.name === 'item' && item && bot.registry?.foodsByName?.[item.name] && e.position &&
        bot.entity.position.distanceTo(e.position) <= 8;
    });
    if (drop && this.ready({ key: 'food:drops' })) return { key: 'food:drops', label: 'Collect dropped food', tool: 'collect_items', args: { maxDistance: 8 } };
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
      shouldTry: entity => this.ready({ key: `hunt:${entity.id}` }), diagnostics });
    if (!animal) {
      if (diagnostics.seen) this.noteHuntStatus(`Detected ${diagnostics.seen} nearby food animals but found no eligible hunt (${Object.keys(diagnostics.rejected || {}).join(', ')}).`);
      return null;
    }
    return { key: `hunt:${animal.id}`, label: `Hunt a free-roaming ${animal.name} for food`, tool: 'hunt_food',
      args: { entityId: animal.id, count: 1, maxDistance,
        eatAfter: this.config.safety.autoEatEnabled !== false && ((bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8) } };
  }

  nightAction(bot, counts, { prepare = true } = {}) {
    if (!isOverworld(bot) || !Number.isFinite(bot.time?.timeOfDay)) return null;
    const beds = bot.findBlocks?.({ matching: b => b.name.endsWith('_bed'), maxDistance: 12, count: 1 }) || [];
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
      const eligible = sheep => this.ready({ key: `hunt:${sheep.id}` }) && sheepWool(bot, sheep) !== null;
      const diagnostics = {};
      const sheep = findFoodAnimal(bot, { ...settings, shouldTry: animal => eligible(animal) && woolCount(sheepWool(bot, animal)) > 0 }) ||
        findFoodAnimal(bot, { ...settings, shouldTry: eligible, diagnostics });
      if (!sheep) {
        if (diagnostics.seen) this.noteHuntStatus(`Detected ${diagnostics.seen} sheep but found none eligible for bed wool (${Object.keys(diagnostics.rejected || {}).join(', ')}).`);
        return null;
      }
      return { key: `hunt:${sheep.id}`, label: 'Hunt a free-roaming sheep for bed wool and mutton', tool: 'hunt_food',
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
    const station = name => (counts[name] || 0) > 0 || Boolean(bot.findBlock?.({ matching: bot.registry?.blocksByName?.[name]?.id ?? -1, maxDistance: 8 }));
    return !hasPick ? 'wooden_pickaxe' : !hasAxe ? 'wooden_axe' : !advancedPick ? 'stone_pickaxe' : !advancedAxe ? 'stone_axe' : !station('furnace') ? 'furnace' : null;
  }

  starterAction(bot, counts, target = this.starterTarget(bot, counts)) {
    if (!target || this.automaticCraftingPaused) return null;
    const names = Object.keys(counts);
    const craft = (itemName, count = 1) => ({ key: `craft:${itemName}`, label: `Craft ${itemName}`, tool: 'craft_item', args: { itemName, count } });
    const table = counts.crafting_table || bot.findBlock?.({ matching: bot.registry?.blocksByName?.crafting_table?.id ?? -1, maxDistance: 8 });
    const plank = names.find(n => n.endsWith('_planks') && counts[n] >= 2);
    const plankCount = names.filter(n => n.endsWith('_planks')).reduce((sum, n) => sum + counts[n], 0);
    const woodNeeded = !table || (target.startsWith('wooden_') && plankCount < 3) || (target !== 'furnace' && (counts.stick || 0) < 2 && !plank);
    if (woodNeeded && plankCount < (!table ? 4 : 3)) {
      const log = names.find(n => planksForWood(bot, n));
      if (log) return craft(planksForWood(bot, log), 4);
      return this.treeAction(bot);
    }
    if (!table) return craft('crafting_table');
    if (target !== 'furnace' && (counts.stick || 0) < 2) return craft('stick', 4);
    const stoneNeeded = target === 'furnace' ? 8 : target.startsWith('stone_') ? 3 : 0;
    if ((counts.cobblestone || 0) < stoneNeeded) {
      return this.harvest(bot, b => {
        if (b.name !== 'stone' || Math.abs(b.position.y - bot.entity.position.y) > 3) return false;
        return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]].some(v => bot.blockAt(b.position.offset(...v))?.name === 'air');
      }, 'Gather exposed stone for starter equipment');
    }
    return craft(target);
  }

  exploreAction(bot) {
    if (!bot.blockAt || !this.origin) return null;
    const radius = this.config.safety.survivalExploreRadius ?? 128;
    const feet = bot.entity.position.floored();
    const threats = evaluateSurvivalState(bot, this.config).nearbyHostiles;
    let fallback;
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
        const action = { key, label: 'Look for food or trees on nearby safe ground', tool: 'move_to', args: { x: p.x, y: p.y, z: p.z, range: 2, walkOnly: true } };
        const risk = this.exploreRisk?.(p) || 0;
        if (risk === 0) return action;
        if (!fallback || risk < fallback.risk) fallback = { action, risk };
      }
    }
    return fallback?.action || null;
  }

  async tick() {
    const bot = this.bot;
    if (!this.isLive(bot)) { this.interrupt(); return; }
    const survival = evaluateSurvivalState(bot, this.config);
    const threats = urgentThreats(bot, survival);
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
    if (!this.suspended && !bot._playerNavigationActive && !bot._followingPlayerName) {
      const night = this.nightAction(bot, counts, { prepare: !hungry && !injured });
      if (this.ready(night) && ((bot.food ?? 20) > 8 || !this.readyFoodCount(bot))) {
        return this.run(bot, night, Boolean(this.taskManager.activeTask || this.pausedTaskId || night.tool === 'sleep_in_bed'));
      }
    }
    if (this.pausedTaskId && !hungry && !injured && !danger) {
      if (this.now() < this.resumeAfterThreat) return;
      const id = this.pausedTaskId;
      this.pausedTaskId = null;
      this.taskManager.endEmergency(id, { safe: true });
    }
    const urgent = hungry || injured;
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
    if (this.config.safety.autoEatEnabled !== false && (hungry || injured) && findBestFoodInInventory(bot, { allowRaw })) {
      action = { key: 'eat', label: 'Eat before hunger becomes dangerous', tool: 'eat_food', args: {} };
    } else if (needsSupplies || this.pendingCooking) {
      action = this.foodAction(bot, counts, { urgent });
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
    if (!action && (urgent || needsSupplies || needsStarter) && !this.suspended) action = this.exploreAction(bot);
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
      this.logger?.info?.(`[Survival] ${action.label}`);
      const context = { bot, memoryManager: this.memoryManager, abortSignal: controller.signal, waitForToolSettlement: true };
      const deadline = setTimeout(() => controller.abort(), action.timeoutMs || (action.tool === 'hunt_food' ? 33000 : 20000));
      try {
        if (action.tool === 'smelt_item') this.pendingCooking = action.args;
        const result = await this.registry.executeTool(action.tool, action.args, context);
        if (!controller.signal.aborted && result.ok && action.pickup) await this.registry.executeTool('collect_items', { maxDistance: 6 }, context);
        if (controller.signal.aborted) return;
        if (action.tool === 'smelt_item') this.needsCookingFuel = result.errorCode === 'MISSING_FUEL';
        if (action.tool === 'smelt_item' && (result.ok || result.errorCode === 'MISSING_SMELT_INPUT')) this.pendingCooking = null;
        const afterInventory = this.counts(bot);
        const craftedGain = action.tool === 'craft_item' ? (afterInventory[action.args.itemName] || 0) - (beforeInventory[action.args.itemName] || 0) : 0;
        const changed = action.tool === 'craft_item' ? craftedGain > 0
          : action.tool === 'sleep_in_bed' ? Boolean(result.wokeNormally || result.stillSleeping)
          : JSON.stringify(afterInventory) !== beforeCounts || this.foodReserve(bot) > beforeReserve || bot.food > beforeFood;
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
        if (action.tool === 'move_to') this.visited.add(action.key);
        // Successful tool text alone cannot establish that food/materials arrived.
        if (!result.ok || (action.tool !== 'move_to' && !changed)) {
          if (action.foodBreak) this.nextFoodBreak = this.now() + 3000;
          const count = (this.failureCounts.get(action.key) || 0) + 1;
          this.failureCounts.set(action.key, count);
          const backoffMs = Math.min(300000, 30000 * Math.pow(2, count - 1));
          this.failures.set(action.key, this.now() + backoffMs);
          this.logger?.warn?.(`[Survival] ${action.label} failed (${result.errorCode || 'NO_VERIFIED_OUTPUT'}); retry deferred for ${Math.round(backoffMs / 1000)} seconds. ${result.error || ''}`);
        } else {
          this.failureCounts.delete(action.key);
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
      if (controller.signal.aborted && generation === this.commandGeneration) this.failures.set(action.key, this.now() + 10000);
      this.running = null;
      this.controller = null;
      this.urgent = false;
      this.taskManager._processNext();
    });
    return this.running;
  }
}

module.exports = { SurvivalRoutine, planksForWood };
