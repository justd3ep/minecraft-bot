'use strict';

const { normalizeGameMode } = require('../utils/game-mode');

const SOURCE = 'survival-starter';
const SKILL_ID = 'early-survival';
const INSTRUCTION = 'Run the survival progression using the early-survival skill: gather available wood, craft stone tools and a shovel, mine coal and iron, smelt iron into ingots, craft iron pickaxe and axe, equip full iron armour, and cook food. Work through unmet milestones from live inventory; keep better gear. Verify all four worn iron-or-better armour pieces, iron-or-better pickaxe/axe, stone-or-better shovel and at least 20 cooked food items before diamond mining. Use axe for trees and mobs, pickaxe for ores/stone, shovel for dirt/sand/gravel. Stop after verified diamond collection, retaining gear and food.';

function serverMode(bot) {
  const raw = bot?.game?.gameMode;
  // A missing/unknown packet must not be interpreted as Survival by default.
  if (!['survival', 'creative', 'adventure', 'spectator', '0', '1', '2', '3', 0, 1, 2, 3].includes(raw)) return null;
  return normalizeGameMode(raw);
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
    this.schedule();
  }

  detach() {
    clearImmediate(this.pending);
    this.bot?.removeListener('spawn', this.onSpawn);
    this.bot?.removeListener('death', this.onDeath);
    this.bot?.removeListener('game', this.onGame);
    if (this.onTask) this.taskManager.removeListener('task_queued', this.onTask);
    if (this.onHumanCommand) this.taskManager.removeListener('human_command', this.onHumanCommand);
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
    this.attempted = true;
    if (this.humanCommand || this.taskManager.activeTask || this.taskManager.queue.length || this.taskManager.survivalRoutine?.suspended) return;
    const skill = this.skillLoader?.getSkill(SKILL_ID);
    if (this.config.ai?.skillsEnabled === false || !skill?.enabled || !skill.body) {
      this.logger?.warn?.('Automatic survival starter skipped: enable skills and provide skills/early-survival/SKILL.md.');
      return;
    }
    this.logger?.info?.('[Survival] Server mode is Survival; starting early-survival/SKILL.md.');
    bot._survivalStarterActive = true;
    return this.taskManager.enqueueTask({
      instruction: INSTRUCTION,
      requestedBy: SOURCE,
      priority: 1,
      replaceCurrent: false,
      requiredSkillIds: [SKILL_ID],
    });
  }
}

module.exports = { SurvivalStarter, serverMode };
