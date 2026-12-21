'use strict';

const { normalizeGameMode } = require('../utils/game-mode');

const SOURCE = 'survival-starter';
const SKILL_ID = 'early-survival';
const INSTRUCTION = 'Run the early-survival walkthrough from live inventory and keep better gear. Gather wood, prepare a bed or shelter at dusk, craft stone tools and a shovel, and secure a furnace before smelting iron. Hunt and cook food. Use the walkthrough when no animals are reachable. Verify all four worn iron-or-better armour pieces, iron-or-better pickaxe/axe, stone-or-better shovel and at least 20 cooked food items before diamond mining. Stop after verified diamond collection.';

function serverMode(bot) {
  const raw = bot?.game?.gameMode;
  // A missing/unknown packet must not be interpreted as Survival by default.
  if (!['survival', 'creative', 'adventure', 'spectator', '0', '1', '2', '3', 0, 1, 2, 3].includes(raw)) return null;
  return normalizeGameMode(raw);
}

// IDs come from the numbered objectives in the starter skill. Re-evaluate
// gear every cycle: a respawn may keep the entire kit or lose just one item.
function focusStarterPlan(task, state) {
  if (task.requestedBy !== SOURCE || !state?.inventoryCounts || !task.plan?.every(step => step.milestone)) return;
  const counts = state.inventoryCounts;
  const equipped = state.equipped || {};
  const has = pattern => Object.keys(counts).some(name => counts[name] > 0 && pattern.test(name));
  const pick = has(/_pickaxe$/);
  const stoneTools = ['pickaxe', 'axe', 'shovel'].every(tool => has(new RegExp(`^(stone|iron|diamond|netherite)_${tool}$`)));
  const ironTools = ['pickaxe', 'axe'].filter(tool => !has(new RegExp(`^(iron|diamond|netherite)_${tool}$`)));
  const armour = { head: ['helmet', 5], torso: ['chestplate', 8], legs: ['leggings', 7], feet: ['boots', 4] };
  let ironNeeded = ironTools.length * 3;
  let dressed = true;
  for (const [slot, [piece, cost]] of Object.entries(armour)) {
    const pattern = new RegExp(`^(iron|diamond|netherite)_${piece}$`);
    if (pattern.test(equipped[slot])) continue;
    dressed = false;
    if (!has(pattern)) ironNeeded += cost;
  }
  const ironKit = dressed && !ironTools.length;
  const meals = Object.entries(counts).reduce((sum, [name, amount]) => sum + (/^cooked_|^baked_potato$/.test(name) ? amount : 0), 0);
  const stocked = meals >= 20;
  const furnace = Boolean(counts.furnace || state.nearbyBlocks?.furnace);
  const bed = has(/_bed$/);
  const enoughIron = (counts.iron_ingot || 0) >= ironNeeded;
  const ore = (counts.raw_iron || 0) + (counts.iron_ingot || 0) >= ironNeeded;
  const met = { wood: pick, stone: stoneTools, bed, furnace, meals: stocked, ore, smelt: enoughIron,
    equip: ironKit, provisions: ironKit && stoneTools && stocked };
  const order = ['wood', ...(!state.isDay && !bed ? ['bed'] : []), 'stone',
    ...(!stocked || !enoughIron ? ['furnace'] : []), 'meals', 'ore', 'smelt', 'equip', 'provisions', 'diamond'];
  const next = order.find(id => !met[id] && task.plan.some(step => step.milestone === id));
  if (!next) return;
  task.currentStep = task.plan.findIndex(step => step.milestone === next);
  for (const step of task.plan) step.status = step.milestone === next ? 'in_progress' : met[step.milestone] ? 'done' : 'pending';
}

/** Start a skill-driven objective on spawn without running competing planners. */
class SurvivalStarter {
  constructor({ config, taskManager, skillLoader, logger }) {
    Object.assign(this, { config, taskManager, skillLoader, logger });
  }

  attach(bot, { isReconnect = false } = {}) {
    this.detach();
    this.bot = bot;
    bot._survivalStarterActive = [this.taskManager.activeTask, ...(this.taskManager.queue || [])].some(task => task?.requestedBy === SOURCE);
    this.mode = serverMode(bot);
    this.waitingReconnectMode = isReconnect && this.mode === null;
    this.attempted = isReconnect; // Reconnect recovery owns any interrupted objective.
    this.humanCommand = false;
    this.onTask = task => {
      if (task.requestedBy !== SOURCE) { this.humanCommand = true; bot._survivalStarterActive = false; }
    };
    this.onHumanCommand = () => { this.humanCommand = true; bot._survivalStarterActive = false; };
    this.onSettled = task => {
      if (task.requestedBy === SOURCE) bot._survivalStarterActive = false;
      if (!this.attempted) this.schedule();
    };
    this.onDeath = () => { this.dead = true; this.cancelStarter('Starter interrupted by death.'); };
    this.onSpawn = () => {
      if (!this.dead) { this.schedule(); return; }
      this.dead = false;
      this.mode = serverMode(bot);
      this.waitingReconnectMode = false;
      this.cancelStarter('Rechecking survival milestones after respawn.');
      this.attempted = false;
      this.humanCommand = false;
      this.schedule();
    };
    this.onGame = () => {
      const mode = serverMode(bot);
      if (mode !== this.mode) {
        this.cancelStarter('Game mode changed; stopping the old survival starter.');
        if (this.mode && mode === 'survival') this.humanCommand = false;
        this.attempted = this.waitingReconnectMode && this.mode === null;
        this.mode = mode;
        this.waitingReconnectMode = false;
      }
      this.schedule();
    };
    this.dead = false;
    bot.on('spawn', this.onSpawn);
    bot.on('death', this.onDeath);
    bot.on('game', this.onGame);
    this.taskManager.on('task_queued', this.onTask);
    this.taskManager.on('human_command', this.onHumanCommand);
    this.taskManager.on('task_completed', this.onSettled);
    this.taskManager.on('task_cancelled', this.onSettled);
    this.taskManager.on('task_failed', this.onSettled);
    this.taskManager.on('survival_model_handoff', this.onLocalHandoff = () => this.schedule());
    this.schedule();
  }

  detach() {
    clearImmediate(this.pending);
    this.bot?.removeListener('spawn', this.onSpawn);
    this.bot?.removeListener('death', this.onDeath);
    this.bot?.removeListener('game', this.onGame);
    if (this.onTask) this.taskManager.removeListener('task_queued', this.onTask);
    if (this.onHumanCommand) this.taskManager.removeListener('human_command', this.onHumanCommand);
    if (this.onLocalHandoff) this.taskManager.removeListener('survival_model_handoff', this.onLocalHandoff);
    if (this.onSettled) {
      for (const name of ['task_completed', 'task_cancelled', 'task_failed']) this.taskManager.removeListener(name, this.onSettled);
    }
    if (this.bot) this.bot._survivalStarterActive = false;
    this.bot = null;
  }

  cancelStarter(reason) {
    if (this.bot) this.bot._survivalStarterActive = false;
    const tasks = [this.taskManager.activeTask, ...(this.taskManager.queue || [])];
    if (this.taskManager.survivalRoutine?.pausedTaskId) {
      tasks.push(this.taskManager.memoryManager?.getTask?.(this.taskManager.survivalRoutine.pausedTaskId));
    }
    for (const task of tasks) {
      if (task?.requestedBy !== SOURCE) continue;
      this.taskManager.cancelTask(task.id, reason);
      if (this.taskManager.survivalRoutine?.pausedTaskId === task.id) this.taskManager.survivalRoutine.pausedTaskId = null;
    }
  }

  schedule() {
    clearImmediate(this.pending);
    // Let bot_ready reconnect recovery and the mode-change cancellation finish first.
    this.pending = setImmediate(() => {
      try { this.startIfReady(); }
      catch (err) { this.logger?.warn?.(`Automatic survival starter: ${err.message}`); }
    });
  }

  startIfReady() {
    const bot = this.bot;
    if (!bot?.entity || this.dead || (bot.health ?? 20) <= 0 || this.attempted) return;
    if (serverMode(bot) !== 'survival') return;
    if (this.config.team?.role && this.config.team.role !== 'standalone') return;
    if (this.config.safety?.survivalAutoStartEnabled === false) return;
    if (this.taskManager.pendingModeHandoff) { this.attempted = true; return; }
    if (this.taskManager.activeTask?.requestedBy === SOURCE) return; // Wait for the old life's cancellation to settle.
    if (this.taskManager.activeTask && this.taskManager.activeAbortController?.signal.aborted) return; // Mode change may still be draining a human task.
    const local = this.taskManager.survivalRoutine;
    if (local?.localProgressionEnabled && (!local.modelHandoffReady || local.holdsTasks)) return;
    this.attempted = true;
    if (this.humanCommand || this.taskManager.activeTask || this.taskManager.queue.length || this.taskManager.survivalRoutine?.suspended) return;
    const skill = this.skillLoader?.getSkill(SKILL_ID);
    if (this.config.ai?.skillsEnabled === false || !skill?.enabled || !skill.body) {
      this.logger?.warn?.('Automatic survival starter skipped: enable skills and provide skills/early-survival/SKILL.md.');
      return;
    }
    this.logger?.info?.(local?.localProgressionEnabled
      ? `[Survival] Handing ${local.job || 'the remaining milestone'} to early-survival/SKILL.md.`
      : '[Survival] Server mode is Survival; starting early-survival/SKILL.md.');
    bot._survivalStarterActive = true;
    const recovery = local?.recoveryContext;
    return this.taskManager.enqueueTask({
      instruction: recovery ? `${INSTRUCTION}\nLocal recovery report: ${JSON.stringify(recovery)}\nResolve the reported missing prerequisite first. Check live inventory and nearby resources, choose a specific resource or access route, execute it, and verify the gain. Use recent failures to change the approach. Further travel must have a resource target or a bounded search with a stopping condition.` : INSTRUCTION,
      requestedBy: SOURCE,
      priority: 1,
      replaceCurrent: false,
      requiredSkillIds: [SKILL_ID],
    });
  }
}

module.exports = { SurvivalStarter, serverMode, focusStarterPlan };
