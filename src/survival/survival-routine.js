'use strict';

const { Vec3 } = require('vec3');
const { gameModeFrom } = require('../utils/game-mode');
const { evaluateSurvivalState, checkBlockBreakPermission, FOOD_MOB_TYPES } = require('../utils/safety');
const { findBestFoodInInventory } = require('../bot/events');
const { stopPathfinder } = require('../bot/plugins');
const { FUEL_ITEMS } = require('../planning/crafting-planner');
const { urgentThreats } = require('./threats');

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
    this.visited = new Set();
    this.commandGeneration = 0;
    this.craftingFaults = new Map();
    this.automaticCraftingPaused = false;
  }

  get holdsTasks() { return this.urgent || this.survivalManager._emergencyRunning; }

  attach(bot) {
    this.detach();
    this.bot = bot;
    this.origin = bot.entity.position.clone();
    this.failures.clear();
    this.visited.clear();
    this.pausedTaskId = null;
    this.suspended = false;
    this.craftingFaults.clear();
    this.automaticCraftingPaused = false;
    this.restockingFood = false;
    this.pendingCooking = null;
    this.needsCookingFuel = false;
    this.onDeath = () => { this.dead = true; this.interrupt(); this.survivalManager._emergencyController?.abort(); };
    this.onSpawn = () => {
      this.dead = false;
      this.origin = bot.entity.position.clone();
      this.failures.clear();
      this.visited.clear();
      this.pendingCooking = null;
      this.restockingFood = false;
      this.craftingFaults.clear();
      this.automaticCraftingPaused = false;
    };
    this.onGame = () => { this.interrupt(); this.pendingCooking = null; this.restockingFood = false; this.survivalManager._emergencyController?.abort(); };
    bot.on('death', this.onDeath);
    bot.on('spawn', this.onSpawn);
    bot.on('game', this.onGame);
    this.dead = false;
    this.timer = setInterval(() => { this.tick().catch(err => this.logger?.warn?.(`Survival routine: ${err.message}`)); }, 1000);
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

  foodAction(bot, counts, { urgent = false } = {}) {
    const cooking = this.cookingAction(bot, counts);
    if (this.ready(cooking)) return cooking;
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
    const equippedForHunting = Object.keys(counts).some(n => /_(sword|axe)$/.test(n));
    const rawStock = Object.keys(COOKING).reduce((sum, name) => sum + (counts[name] || 0), 0);
    if (!rawStock && !this.pendingCooking && this.config.safety.allowFoodHunting !== false && (urgent || equippedForHunting || this.config.safety.survivalBootstrapEnabled === false)) {
      const animals = Object.values(bot.entities || {}).filter(e => e.position && FOOD_MOB_TYPES.has(e.name) &&
        !['cod', 'salmon', 'goat'].includes(e.name) && !e.owner &&
        bot.entity.position.distanceTo(e.position) <= Math.min(64, this.config.safety.survivalSearchRadius ?? 64)).sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
      for (const animal of animals) {
        const action = { key: `hunt:${animal.name}`, label: `Gather food from nearby ${animal.name}`, tool: 'hunt_food', args: { mobType: animal.name, count: 1, maxDistance: Math.min(64, this.config.safety.survivalSearchRadius ?? 64), eatAfter: this.config.safety.autoEatEnabled !== false && ((bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8) } };
        if (this.ready(action)) return action;
      }
    }
    return null;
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
        return { key, label: 'Look for food or trees on nearby safe ground', tool: 'move_to', args: { x: p.x, y: p.y, z: p.z, range: 2 } };
      }
    }
    return null;
  }

  async tick() {
    const bot = this.bot;
    if (!this.isLive(bot)) { this.interrupt(); return; }
    if (this.taskManager.pendingModeHandoff && bot.entity?.onGround === false) return;
    const survival = evaluateSurvivalState(bot, this.config);
    const threats = urgentThreats(bot, survival);
    const hungry = (bot.food ?? 20) <= Math.max(16, this.config.safety.lowFoodThreshold ?? 14);
    const injured = (bot.health ?? 20) < 20 && (bot.food ?? 20) < 18;
    const danger = survival.shouldRetreat || threats.length > 0;
    if (this.running) {
      if (danger || (!this.urgent && (hungry || injured))) this.interrupt();
      return;
    }
    if (this.survivalManager._emergencyRunning || bot._autoEating) return;
    if (survival.shouldRetreat) return this.survivalManager.handleCriticalHealth(bot, survival);
    if (threats.length) return this.survivalManager.handleAttacked(bot, { attacker: bot.entities?.[threats[0].id], proactive: true });
    if (danger || bot.pvp?.target) return;
    // The Markdown task owns gathering/cooking. Give it time to cook; local
    // hunger rescue still takes over at four icons or low health.
    if (bot._survivalStarterActive && this.taskManager.activeTask?.requestedBy === 'survival-starter' && (bot.food ?? 20) > 8 && (bot.health ?? 20) > 8) return;
    if (this.pausedTaskId && !hungry && !injured && !danger) {
      const id = this.pausedTaskId;
      this.pausedTaskId = null;
      this.taskManager.endEmergency(id, { safe: true });
    }
    const urgent = hungry || injured;
    if (!urgent && (this.suspended || bot._playerNavigationActive || bot._followingPlayerName || this.taskManager.activeTask || this.taskManager.queue?.length || this.taskManager.processing)) return;
    const counts = this.counts(bot);
    const mealTarget = this.config.safety.survivalCookedFoodReserve ?? 20;
    const meals = this.cookedFoodCount(bot);
    if (meals < Math.ceil(mealTarget / 2)) this.restockingFood = true;
    if (meals >= mealTarget) this.restockingFood = false;
    const allowRaw = (bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8;
    let action;
    if (this.config.safety.autoEatEnabled !== false && (hungry || injured) && findBestFoodInInventory(bot, { allowRaw })) {
      action = { key: 'eat', label: 'Eat before hunger becomes dangerous', tool: 'eat_food', args: {} };
    } else if (this.restockingFood || this.pendingCooking || this.foodReserve(bot) < (this.config.safety.survivalFoodReserve ?? 24)) {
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
    const needsSupplies = urgent || this.restockingFood || this.foodReserve(bot) < (this.config.safety.survivalFoodReserve ?? 24);
    if (!action && (needsSupplies || needsStarter) && !this.suspended) action = this.exploreAction(bot);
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
      if (this.taskManager.activeTask || controller.signal.aborted || !this.isLive(bot)) return;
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
      const deadline = setTimeout(() => controller.abort(), action.timeoutMs || 20000);
      try {
        if (action.tool === 'smelt_item') this.pendingCooking = action.args;
        const result = await this.registry.executeTool(action.tool, action.args, context);
        if (!controller.signal.aborted && result.ok && action.pickup) await this.registry.executeTool('collect_items', { maxDistance: 6 }, context);
        if (controller.signal.aborted) return;
        if (action.tool === 'smelt_item') this.needsCookingFuel = result.errorCode === 'MISSING_FUEL';
        if (action.tool === 'smelt_item' && (result.ok || result.errorCode === 'MISSING_SMELT_INPUT')) this.pendingCooking = null;
        const afterInventory = this.counts(bot);
        const craftedGain = action.tool === 'craft_item' ? (afterInventory[action.args.itemName] || 0) - (beforeInventory[action.args.itemName] || 0) : 0;
        const changed = action.tool === 'craft_item' ? craftedGain > 0 : JSON.stringify(afterInventory) !== beforeCounts || this.foodReserve(bot) > beforeReserve || bot.food > beforeFood;
        if (action.tool === 'craft_item') {
          const name = action.args.itemName;
          if (craftedGain > 0) this.craftingFaults.delete(name);
          else if (result.ok || /^CRAFT_(OUTPUT|RESULT|SYNC)/.test(result.errorCode || '')) {
            const failures = (this.craftingFaults.get(name) || 0) + 1;
            this.craftingFaults.set(name, failures);
            if (failures >= 2) {
              this.automaticCraftingPaused = true;
              this.logger?.warn?.(`[Survival] Automatic crafting paused: ${name} twice produced no verified output. Food/threat protection stays active; fix inventory synchronization before issuing a new command.`);
            }
          }
        }
        if (action.tool === 'move_to') this.visited.add(action.key);
        // Successful tool text alone cannot establish that food/materials arrived.
        if (!result.ok || (action.tool !== 'move_to' && !changed)) {
          this.failures.set(action.key, this.now() + 30000);
          this.logger?.warn?.(`[Survival] ${action.label} failed (${result.errorCode || 'NO_VERIFIED_OUTPUT'}); retry deferred for 30 seconds. ${result.error || ''}`);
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
