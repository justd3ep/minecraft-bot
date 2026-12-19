'use strict';

const EventEmitter = require('events');
const crypto = require('crypto');
const { stopPathfinder } = require('../bot/plugins');
const { projectsFor, scopeFor, resumeRequest } = require('../memory/build-projects');
const { liveContext, sameContext } = require('../bot/runtime-context');
const { pendingComponents } = require('../memory/project-state');
const { reopenChangedComponents } = require('./construction-verifier');
const { isLeaveProjectRequested } = require('./build-site-anchor');
const { getTaskStructureObjective } = require('../ai/objective');

/**
 * Coordinates task queuing, priority ordering, persistent recovery across server
 * restarts/disconnects, cancellation, and live status updates.
 */
class TaskManager extends EventEmitter {
  constructor({ executor, memoryManager, connectionManager, config, logger } = {}) {
    super();
    this.executor = executor;
    this.memoryManager = memoryManager;
    this.connectionManager = connectionManager;
    this.config = config;
    this.logger = logger;

    this.queue = [];
    this.activeTask = null;
    this.activeAbortController = null;
    this.processing = false;
    this.lastTask = null;
    this.rerunTimer = null;
    this.recentThoughts = [];
    this.projects = projectsFor(memoryManager, config);
    this.runtimeContext = null;
    this.boundBot = null;
    this.pendingModeHandoff = null;
    connectionManager?.on?.('bot_ready', ({ bot }) => this.attachBot(bot));
    const bot = connectionManager?.getBot?.();
    if (bot?.entity) this.attachBot(bot);
  }

  attachBot(bot) {
    if (this.boundBot !== bot) {
      this.boundBot?.removeListener?.('game', this.onGameChange);
      if (this.boundBot && this.activeTask) this.pauseCurrentTask('Connection replaced; validating task context.', { resumeOnReconnect: true });
      this.boundBot = bot;
      this.onGameChange = () => this.syncContext(bot);
      bot?.on?.('game', this.onGameChange);
    }
    this.syncContext(bot);
  }

  syncContext(bot = this.connectionManager?.getBot()) {
    const current = liveContext(bot, this.config);
    const changed = this.runtimeContext && (this.runtimeContext.scope !== current.scope ||
      ['dimension', 'gameMode'].some(key => this.runtimeContext[key] != null && current[key] != null && this.runtimeContext[key] !== current[key]));
    if (changed) {
      const sameWorld = this.runtimeContext.scope === current.scope && this.runtimeContext.dimension === current.dimension;
      const buildModes = ['survival', 'creative'];
      if (sameWorld && buildModes.includes(this.runtimeContext.gameMode) && buildModes.includes(current.gameMode) && this.preserveBuildForModeChange(current)) {
        this.runtimeContext = current;
        return current;
      }
      this.cancelAllTasks('Server, dimension, or game mode changed; old objectives were stopped.', { keepAutonomy: true });
      this.lastTask = null;
      this.recentThoughts = [];
      this.logger?.info?.('World context changed: discarded old queued work and cached decisions. Send the current objective again.');
    }
    this.runtimeContext = current;
    this.projects = projectsFor(this.memoryManager, this.config);
    return current;
  }

  preserveBuildForModeChange(context) {
    const isBuild = task => task && (task.progress?.projectId || getTaskStructureObjective(task));
    const paused = this.survivalRoutine?.pausedTaskId && this.memoryManager?.getTask?.(this.survivalRoutine.pausedTaskId);
    const task = isBuild(this.activeTask) ? this.activeTask : this.queue.find(isBuild) || (isBuild(paused) ? paused : null);
    if (!task || ['completed', 'failed', 'cancelled'].includes(task.status)) return false;
    if (task === this.activeTask && this.activeAbortController?.signal.aborted && !task._pauseRequested && !task.progress?.modeHandoffPending) return false;
    task.progress ||= {};
    task.progress.modeHandoffPending = true;
    this.pendingModeHandoff = { task, from: task.progress.executionContext || this.runtimeContext, target: context };
    if (this.rerunTimer) { clearTimeout(this.rerunTimer); this.rerunTimer = null; }
    for (const queued of this.queue) {
      if (queued.id === task.id) continue;
      queued.status = 'cancelled';
      queued.errorMessage = 'Discarded mode-specific queued work; continuing the active building objective.';
      this.memoryManager?.saveTask(queued);
    }
    this.queue = this.queue.filter(queued => queued.id === task.id);
    if (this.survivalRoutine?.pausedTaskId === task.id) this.survivalRoutine.pausedTaskId = null;
    if (task === this.activeTask) this.pauseCurrentTask('Game mode changed; keeping the same building objective and site.', { pauseKind: 'game_mode' });
    else {
      if (this.activeTask) this.cancelCurrentTask('Game mode changed; stopping mode-specific work before the queued building objective.');
      if (!this.queue.some(queued => queued.id === task.id)) this.queue.unshift(task);
      setImmediate(() => this._processNext());
    }
    this.recentThoughts = [];
    this.logger?.info?.(`Game mode changed to ${context.gameMode}: preserving "${task.instruction}" and its original build site.`);
    return true;
  }

  prepareModeHandoff(bot) {
    const pending = this.pendingModeHandoff;
    if (!pending) return true;
    if (!bot?.entity) return false;
    const current = liveContext(bot, this.config);
    if (current.scope !== pending.from.scope || current.dimension !== pending.from.dimension || !['creative', 'survival'].includes(current.gameMode)) {
      this.cancelAllTasks('Build handoff cannot cross servers, dimensions, or unsupported game modes.', { keepAutonomy: true });
      return false;
    }
    if ((bot.health ?? 20) <= 0 || (current.gameMode === 'survival' && bot.entity?.onGround === false && !bot.entity.isInWater)) {
      pending.waitStarted ||= Date.now();
      if (Date.now() - pending.waitStarted > 10000) {
        pending.task.status = 'paused';
        pending.task.errorCode = 'WAITING_FOR_GROUND';
        pending.task.errorMessage = 'Build preserved; still airborne after switching to Survival. Land safely and resume.';
        this.queue = this.queue.filter(task => task.id !== pending.task.id);
        this.memoryManager?.saveTask(pending.task);
        this.pendingModeHandoff = null;
        this.emit('task_paused', pending.task);
      } else if (!this.modeHandoffTimer) {
        this.modeHandoffTimer = setTimeout(() => { this.modeHandoffTimer = null; this._processNext(); }, 250);
        this.modeHandoffTimer.unref?.();
      }
      return false;
    }
    const task = pending.task, progress = task.progress;
    progress.executionContext = current;
    progress.modeChange = { from: pending.from.gameMode, to: current.gameMode, projectId: progress.projectId || null };
    progress.conversationHistory = [];
    progress.localProjectPending = Boolean(progress.projectId);
    if (progress.projectId || progress.activeBuildSite) progress.resumeExistingProject = true;
    progress.cacheAttempted = true;
    progress.noProgressCycles = 0;
    delete progress.pauseKind;
    delete progress.modeHandoffPending;
    delete progress.directMovementHandoffPending;
    if (progress.efficiency) { progress.efficiency.observations = 0; progress.efficiency.setupSeen = {}; progress.efficiency.failures = {}; }
    task.plan = [];
    task.currentStep = 0;
    task.status = 'pending';
    task._pauseRequested = false;
    task._localThoughtAttempted = true;
    task._toolHistory = [];
    task._thoughts = [];
    delete task._startSnapshot;
    delete task._endSnapshot;
    task.errorCode = null;
    task.errorMessage = null;
    if (this.lastTask?.id === task.id) this.lastTask.executionContext = current;
    this.memoryManager?.saveTask(task);
    this.pendingModeHandoff = null;
    return true;
  }

  recordThought({ task = null, thought, kind = 'thought', round = null }) {
    if (kind === 'playbook') return null;
    const clean = String(thought || '').replace(/\s+/g, ' ').trim();
    if (!clean) return null;

    const entry = {
      timestamp: new Date().toISOString(),
      taskId: task?.id || this.activeTask?.id || null,
      instruction: task?.instruction || this.activeTask?.instruction || null,
      kind,
      round,
      thought: clean.slice(0, 320),
    };
    this.recentThoughts.push(entry);
    if (this.recentThoughts.length > 30) {
      this.recentThoughts.shift();
    }
    this.emit('bot_thought', entry);
    return entry;
  }

  getRecentThoughts(limit = 15) {
    return this.recentThoughts.slice(-Math.max(1, limit));
  }

  enqueueTask({ instruction, requestedBy = 'system', priority = 5, rerunAttempt = 0, replaceCurrent = true, requiredSkillIds = [] }) {
    const cleanInstruction = String(instruction || '').trim();
    if (!cleanInstruction) {
      throw new Error('Task instruction cannot be empty.');
    }
    this.survivalRoutine?.onCommand();

    const executionContext = this.syncContext();
    if (isLeaveProjectRequested(cleanInstruction)) {
      this.projects?.abandonActive?.(executionContext.dimension);
      this.memoryManager?.clearActiveBuildSite?.();
    }
    const standaloneStarter = requestedBy === 'survival-starter';
    let project = standaloneStarter ? null : this.projects?.findResume(cleanInstruction, { dimension: executionContext.dimension, version: this.connectionManager?.getBot()?.version });
    if (project && this.connectionManager?.getBot()?.entity) reopenChangedComponents(project, this.connectionManager.getBot());
    if (!standaloneStarter && !project && resumeRequest(cleanInstruction) && this.memoryManager) {
      const bot = this.connectionManager?.getBot();
      if (bot?.entity) {
        for (const previous of this.memoryManager.getLegacyBuildTasks?.(20) || this.memoryManager.getRecentTasks(20)) {
          if (previous.status === 'completed' || !previous.progress?.latestBlueprintTargets?.length) continue;
          project = this.projects?.migrateLegacy(previous, bot);
          if (project) break;
        }
      }
    }
    const previous = project && (this.activeTask?.progress?.projectId === project.id ? this.activeTask : this.memoryManager?.getTask?.(project.taskId));
    const restored = previous ? JSON.parse(JSON.stringify(previous.progress || {})) : {};
    const reusePlan = project && sameContext(restored.executionContext, executionContext);

    // Immediate preemption: any new prompt cancels current/pending tasks so it runs right away
    if (replaceCurrent) {
      this.cancelAllTasks(`Replaced by new prompt: "${cleanInstruction}"`, { keepAutonomy: true });
    }

    const task = {
      id: `task_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      instruction: project?.instruction || cleanInstruction,
      requestedBy,
      status: 'pending',
      priority: Math.min(10, Math.max(1, Number(priority) || 5)),
      plan: reusePlan ? JSON.parse(JSON.stringify(previous?.plan || [])) : [],
      progress: project
        ? {
            ...restored,
            command: cleanInstruction,
            scope: scopeFor(this.config),
            projectId: project.id,
            resumeRequest: cleanInstruction,
            resumeExistingProject: true,
            localProjectPending: pendingComponents(project).length > 0,
            projectPendingComponents: pendingComponents(project).length,
            cycleCount: 0,
            localBatchCount: 0,
            efficiency: {},
            conversationHistory: [],
            clearAreaPlans: {},
            unverifiedStructureAnswers: 0,
          }
        : {
            command: cleanInstruction,
            scope: scopeFor(this.config),
            ...(!standaloneStarter && resumeRequest(cleanInstruction) ? { resumeExistingProject: true, missingProjectMemory: true } : {}),
          },
      currentStep: reusePlan ? previous?.currentStep || 0 : 0,
      errorCode: null,
      errorMessage: null,
      resultSummary: null,
      rerunAttempt,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    };
    task.progress.executionContext = executionContext;
    if (requiredSkillIds.length) task.progress.requiredSkillIds = [...new Set(requiredSkillIds)];
    task.progress.contextPending = !this.connectionManager?.getBot()?.entity;
    if (project) {
      project.taskId = task.id;
      project.status = 'unfinished';
      this.projects.save(project);
      this.logger?.info?.(`Resuming saved project ${project.id} at its original site; no new house/site will be selected.`);
    }

    this.lastTask = {
      id: task.id,
      executionContext,
      instruction: task.instruction,
      requestedBy: task.requestedBy,
      priority: task.priority,
    };

    if (this.memoryManager) {
      this.memoryManager.saveTask(task);
    }

    this.queue.push(task);
    this.queue.sort((a, b) => b.priority - a.priority);
    this.emit('task_queued', task);
    this.emit('status_change', this.getStatusSnapshot());

    this._processNext();
    return task;
  }

  /**
   * Re-enqueue the most recent command (either from memory or persisted SQLite history).
   */
  rerunLastTask({ requestedBy = null } = {}) {
    let source = this.lastTask;
    const currentCtx = liveContext(this.connectionManager?.getBot(), this.config);
    if (source && source.executionContext && !sameContext(source.executionContext, currentCtx)) source = null;
    if (!source && this.memoryManager) {
      const recent = this.memoryManager.getRecentTasks(20).filter(task => !task.progress?.executionContext || sameContext(task.progress.executionContext, currentCtx));
      if (recent.length > 0) {
        source = {
          instruction: recent[0].instruction,
          requestedBy: recent[0].requestedBy,
          priority: recent[0].priority,
        };
      }
    }
    if (!source || !source.instruction) {
      return null;
    }
    return this.enqueueTask({
      instruction: source.instruction,
      requestedBy: requestedBy || source.requestedBy || 'system',
      priority: source.priority || 5,
      rerunAttempt: 0,
    });
  }

  /**
   * Load unfinished tasks from SQLite (e.g. after reconnect or bot restart)
   * and resume them when connected.
   */
  resumePersistedTasks({ includeManual = true, includeEmergency = false, manual = false, taskId = null } = {}) {
    if (!this.memoryManager) return [];
    this.syncContext?.();
    if (!manual) {
      const bot = this.connectionManager?.getBot?.();
      const critical = this.config?.safety?.criticalHealthThreshold ?? 6;
      if (bot?.entity && this.runtimeContext?.gameMode === 'survival' &&
          Number.isFinite(bot.health) && bot.health > 0 && bot.health <= critical) {
        this.logger?.warn?.(`Deferring persisted task resume while health is critical (${bot.health}/20 <= ${critical}).`);
        if (this.rerunTimer) clearTimeout(this.rerunTimer);
        this.rerunTimer = setTimeout(() => {
          this.rerunTimer = null;
          this.resumePersistedTasks({ includeManual, includeEmergency, manual, taskId });
        }, 5000);
        this.rerunTimer.unref?.();
        return [];
      }
    }
    const latestId = this.memoryManager.getRecentTasks?.(1)[0]?.id;
    const allResumable = this.memoryManager.getActiveOrResumableTasks().filter(task => {
      if (taskId && (task.id !== taskId || task.status !== 'paused' || task.progress?.pauseKind !== 'emergency')) return false;
      if (task.progress?.waitingForRepairDesign) return false;
      if (!manual && !includeManual && task.status === 'paused' && task.progress?.pauseKind !== 'disconnect' &&
          !(includeEmergency && task.progress?.pauseKind === 'emergency')) return false;
      if (!manual && !includeEmergency && task.status === 'paused' && task.progress?.pauseKind === 'emergency') return false;
      if (latestId && task.id !== latestId) return false;
      if (task.progress?.executionContext && !sameContext(task.progress.executionContext, this.runtimeContext)) return false;
      if (!task.progress?.executionContext && this.runtimeContext?.dimension && !task.progress?.pauseKind) return false;
      return true;
    }).slice(0, 1);

    if (manual && allResumable[0]?.progress?.projectId) {
      const command = 'resume ' + allResumable[0].instruction;
      const selected = this.projects?.findResume(command, { dimension: this.runtimeContext?.dimension, version: this.connectionManager?.getBot()?.version });
      if (selected && selected.id !== allResumable[0].progress.projectId) {
        return [this.enqueueTask({ instruction: command, requestedBy: 'terminal' })];
      }
    }
    if (manual && !allResumable.length && (this.projects?.recent(20).some(project => project.status !== 'completed') || this.memoryManager.getLegacyBuildTasks?.(20).some(task => task.status !== 'completed'))) {
      return [this.enqueueTask({ instruction: 'resume building', requestedBy: 'terminal' })];
    }

    const added = [];
    for (const task of allResumable) {
      if (task.progress?.waitingForRepairDesign) continue;
      if (!manual && !includeManual && task.status === 'paused' && task.progress?.pauseKind !== 'disconnect' &&
          !(includeEmergency && task.progress?.pauseKind === 'emergency')) continue;
      if (!manual && !includeEmergency && task.status === 'paused' && task.progress?.pauseKind === 'emergency') continue;
      const alreadyQueued =
        (this.activeTask && this.activeTask.id === task.id) ||
        this.queue.some((t) => t.id === task.id);
      if (!alreadyQueued) {
        task.progress ||= {};
        if (manual && !task.progress.projectId && task.progress.latestBlueprintTargets?.length) {
          this.projects?.migrateLegacy(task, this.connectionManager?.getBot());
        }
        if (task.progress.projectId) {
          if (manual) {
            task.progress.cycleCount = 0;
            task.progress.localBatchCount = 0;
            task.progress.efficiency = {};
          }
          task.progress.conversationHistory = [];
          task.progress.resumeExistingProject = true;
          task.progress.localProjectPending = true;
        }
        task.status = 'pending';
        delete task.progress.pauseKind;
        this.queue.push(task);
        added.push(task);
      }
    }

    if (added.length > 0) {
      this.queue.sort((a, b) => b.priority - a.priority);
      if (this.logger) {
        this.logger.info(`Resuming ${added.length} unfinished task(s) from SQLite memory.`);
      }
      this._processNext();
    }
    return added;
  }

  pauseCurrentTask(reason = 'Paused', { resumeOnReconnect = false, pauseKind = null } = {}) {
    if (this.rerunTimer) {
      clearTimeout(this.rerunTimer);
      this.rerunTimer = null;
    }
    if (!this.activeTask || !this.activeAbortController) return false;
    this.activeTask.progress ||= {};
    this.activeTask.progress.pauseKind = pauseKind || (resumeOnReconnect ? 'disconnect' : 'manual');
    this.activeTask._pauseRequested = true;
    this.activeTask._pauseReason = reason;
    if (this.memoryManager) this.memoryManager.saveTask(this.activeTask);
    const bot = this.connectionManager?.getBot();
    if (bot) stopPathfinder(bot);
    this.activeAbortController.abort();
    return true;
  }

  async beginEmergency() {
    const taskId = this.activeTask?.id;
    if (!taskId || !this.activeAbortController) return null;
    const paused = new Promise(resolve => {
      const onPaused = task => {
        if (task.id !== taskId) return;
        clearTimeout(timer);
        this.off('task_paused', onPaused);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.off('task_paused', onPaused);
        resolve(false);
      }, 3000);
      this.on('task_paused', onPaused);
    });
    if (!this.pauseCurrentTask('Survival emergency', { pauseKind: 'emergency' })) return null;
    await paused;
    return taskId;
  }

  async pauseForMovementCommand() {
    this.emit('human_command');
    this.pendingModeHandoff = null;
    if (this.modeHandoffTimer) { clearTimeout(this.modeHandoffTimer); this.modeHandoffTimer = null; }
    for (const task of this.queue.splice(0)) {
      task.status = 'paused';
      task.progress ||= {};
      task.progress.pauseKind = 'manual';
      task.errorMessage = 'Paused for a player movement command.';
      this.memoryManager?.saveTask(task);
      this.emit('task_paused', task);
    }
    if (this.activeTask && this.activeAbortController) {
      this.activeTask.progress ||= {};
      this.activeTask.progress.directMovementHandoffPending = true;
      this.pauseCurrentTask('Paused for a player movement command.', { pauseKind: 'manual' });
      const finished = await this.activeExecution;
      if (finished?.status === 'paused') this.memoryManager?.saveTask(finished);
    }
    await this.survivalRoutine?.prepareForTask();
  }

  endEmergency(taskId, { safe = true } = {}) {
    if (!taskId || !safe) return;
    if (this.activeTask?.id === taskId) {
      this._emergencyResumeRequested = taskId;
      return;
    }
    this.resumePersistedTasks({ includeManual: false, includeEmergency: true, taskId });
  }

  cancelCurrentTask(reason = 'Cancelled by user') {
    let cancelled = false;
    if (this.activeTask && this.activeAbortController) {
      this.activeTask._pauseRequested = false;
      this.activeTask._pauseReason = reason;
      this.activeAbortController.abort();
      cancelled = true;
    }
    const bot = this.connectionManager?.getBot();
    if (bot) {
      try {
        stopPathfinder(bot);
        bot.clearControlStates?.();
        if (bot.pvp) bot.pvp.forceStop();
        if (typeof bot.stopDigging === 'function') bot.stopDigging();
      } catch (_err) {
        // Ignore
      }
    }
    this.emit('status_change', this.getStatusSnapshot());
    return cancelled;
  }

  cancelTask(taskId, reason = 'Cancelled') {
    if (this.activeTask?.id === taskId) return this.cancelCurrentTask(reason);
    const index = this.queue.findIndex(task => task.id === taskId);
    const task = index >= 0 ? this.queue.splice(index, 1)[0] : this.memoryManager?.getTask?.(taskId);
    if (!task || !['pending', 'paused', 'running'].includes(task.status)) return false;
    task.status = 'cancelled';
    task.errorMessage = reason;
    this.memoryManager?.saveTask(task);
    this.emit('task_cancelled', task);
    this.emit('status_change', this.getStatusSnapshot());
    return true;
  }

  cancelAllTasks(reason = 'All tasks cancelled', { keepAutonomy = false } = {}) {
    this.pendingModeHandoff = null;
    if (this.modeHandoffTimer) { clearTimeout(this.modeHandoffTimer); this.modeHandoffTimer = null; }
    if (!keepAutonomy) this.survivalRoutine?.suspend();
    if (this.rerunTimer) {
      clearTimeout(this.rerunTimer);
      this.rerunTimer = null;
    }
    for (const queued of this.queue) {
      queued.status = 'cancelled';
      queued.errorMessage = reason;
      if (this.memoryManager) this.memoryManager.saveTask(queued);
    }
    this.queue = [];
    this.cancelCurrentTask(reason);
  }

  getStatusSnapshot() {
    const recent = this.memoryManager ? this.memoryManager.getRecentTasks(8) : [];
    return {
      activeTask: this.activeTask
        ? {
            id: this.activeTask.id,
            instruction: this.activeTask.instruction,
            requestedBy: this.activeTask.requestedBy,
            status: this.activeTask.status,
            priority: this.activeTask.priority,
            currentStep: this.activeTask.currentStep,
            plan: this.activeTask.plan,
            progress: {
              cycleCount: this.activeTask.progress?.cycleCount || 0,
              lastTool: this.activeTask.progress?.lastTool || null,
              evidence: this.activeTask.progress?.evidence || [],
              lastToolOk: this.activeTask.progress?.lastToolOk ?? null,
              efficiency: this.activeTask.progress?.efficiency
                ? {
                    requests: this.activeTask.progress.efficiency.requests || 0,
                    observations: this.activeTask.progress.efficiency.observations || 0,
                    actionCalls: this.activeTask.progress.efficiency.actionCalls || 0,
                    repeatedObservations: this.activeTask.progress.efficiency.repeatedObservations || 0,
                    localBrainHits: this.activeTask.progress.efficiency.localBrainHits || 0,
                  }
                : null,
              localBrainUsed: Boolean(this.activeTask.progress?.localBrainUsed),
            },
            errorMessage: this.activeTask.errorMessage,
            resultSummary: this.activeTask.resultSummary,
            updatedAt: this.activeTask.updatedAt,
          }
        : null,
      queuedCount: this.queue.length,
      queue: this.queue.map((t) => ({
        id: t.id,
        instruction: t.instruction,
        requestedBy: t.requestedBy,
        priority: t.priority,
        status: t.status,
      })),
      recentTasks: recent.map((t) => ({
        id: t.id,
        instruction: t.instruction,
        requestedBy: t.requestedBy,
        status: t.status,
        resultSummary: t.resultSummary,
        errorMessage: t.errorMessage,
        updatedAt: t.updatedAt,
        completedAt: t.completedAt,
      })),
    };
  }

  async _processNext() {
    if (this.processing) return;
    if (this.queue.length === 0) return;
    if (this.survivalRoutine?.holdsTasks) return;

    const bot = this.connectionManager?.getBot();
    if (!bot || !bot.entity) {
      return; // Will be resumed when bot_ready fires
    }

    this.processing = true;
    try {
      while (this.queue.length > 0) {
        if (!this.prepareModeHandoff(this.connectionManager?.getBot())) break;
        if (this.survivalRoutine?.holdsTasks) break;
        if (this.survivalRoutine) await this.survivalRoutine.prepareForTask();
        if (this.survivalRoutine?.holdsTasks || this.queue.length === 0) break;
        const currentBot = this.connectionManager?.getBot();
        if (!currentBot || !currentBot.entity) break;

        const nextTask = this.queue.shift();
        this.activeTask = nextTask;
        this.activeAbortController = new AbortController();

        this.emit('task_started', nextTask);
        this.emit('status_change', this.getStatusSnapshot());

        this.activeExecution = this.executor.executeTask(nextTask, {
          getBot: () => this.connectionManager?.getBot(),
          abortController: this.activeAbortController,
          onThought: (info) => this.recordThought({ task: nextTask, ...info }),
        });
        const finishedTask = await this.activeExecution;
        this.activeExecution = null;

        this.activeTask = null;
        this.activeAbortController = null;

        if (this.pendingModeHandoff && this.pendingModeHandoff.task.id === finishedTask.id) {
          finishedTask.status = 'paused';
          finishedTask.progress.pauseKind = 'game_mode';
          this.pendingModeHandoff.task = finishedTask;
          this.memoryManager?.saveTask(finishedTask);
          this.queue.unshift(finishedTask);
          this.emit('task_paused', finishedTask);
          continue;
        }

        if (finishedTask.status === 'completed') {
          this.emit('task_completed', finishedTask);
        } else if (finishedTask.status === 'failed') {
          this.emit('task_failed', finishedTask);
          this._maybeAutoRerun(finishedTask);
        } else if (finishedTask.status === 'cancelled') {
          this.emit('task_cancelled', finishedTask);
        } else if (finishedTask.status === 'paused') {
          this.emit('task_paused', finishedTask);
          // Reconnect may arrive before the aborting tool has finished.
          // Queue the same persisted task once it is actually paused.
          const connected = this.connectionManager?.getBot();
          if (finishedTask.progress?.pauseKind === 'disconnect' && connected?.entity) {
            finishedTask.status = 'pending';
            delete finishedTask.progress.pauseKind;
            if (this.memoryManager) this.memoryManager.saveTask(finishedTask);
            this.queue.unshift(finishedTask);
            continue;
          }
          if (finishedTask.progress?.pauseKind === 'emergency' &&
              this._emergencyResumeRequested === finishedTask.id && connected?.entity) {
            this._emergencyResumeRequested = null;
            finishedTask.status = 'pending';
            delete finishedTask.progress.pauseKind;
            if (this.memoryManager) this.memoryManager.saveTask(finishedTask);
            this.queue.unshift(finishedTask);
            continue;
          }
          if (finishedTask.errorCode === 'PROVIDER_COOLDOWN_PAUSED') {
            const delay = Math.min(300000, Math.max(2000, Number(finishedTask.resumeAfterMs) || 60000));
            if (this.rerunTimer) clearTimeout(this.rerunTimer);
            this.rerunTimer = setTimeout(() => {
              this.rerunTimer = null;
              this.resumePersistedTasks({ includeManual: false, includeEmergency: true });
            }, delay);
          }
          break; // Wait for reconnect/resume
        }

        this.emit('status_change', this.getStatusSnapshot());
      }
    } finally {
      this.processing = false;
      if (this.queue.length > 0 && !this.survivalRoutine?.holdsTasks && !this.modeHandoffTimer) {
        setImmediate(() => this._processNext());
      }
    }
  }

  _maybeAutoRerun(failedTask) {
    // Do not turn one spawn into several fresh model-request budgets.
    if (failedTask.requestedBy === 'survival-starter') return;
    // A fresh build task loses its original footprint and can expand destructive work.
    if (/\b(build|building|house|repair|roof|walls?|flatten|structure|schematic)\b/i.test(failedTask.instruction || '')) return;
    const autoRerun = this.config?.ai?.autoRerunOnError ?? true;
    const maxReruns = this.config?.ai?.maxAutoReruns ?? 2;
    const delayMs = this.config?.ai?.rerunDelayMs ?? 3000;
    const nonRerunnable = new Set([
      'MISSING_API_KEY',
      'INVALID_API_KEY',
      'INSUFFICIENT_CREDITS',
      'MISSING_MODEL',
      'BAD_REQUEST',
      'INVALID_PROVIDER',
      'NO_PROGRESS',
      'TASK_REQUEST_LIMIT',
      'MODEL_OUTPUT_LIMIT',
      'MAX_PLANNING_CYCLES',
      'TASK_CONTEXT_CHANGED',
    ]);

    if (['QUANTITY_UNVERIFIED', 'CHECKLIST_INCOMPLETE'].includes(failedTask.errorCode)) return;
    if (!autoRerun || maxReruns <= 0) return;
    if (failedTask.errorCode && nonRerunnable.has(failedTask.errorCode)) return;

    const currentAttempt = failedTask.rerunAttempt || 0;
    if (currentAttempt >= maxReruns) return;

    const nextAttempt = currentAttempt + 1;
    if (this.logger) {
      this.logger.warn(
        `Auto-rerunning failed command "${failedTask.instruction}" (attempt ${nextAttempt}/${maxReruns}) in ${delayMs}ms...`
      );
    }

    this.emit('task_rerunning', {
      instruction: failedTask.instruction,
      attempt: nextAttempt,
      maxAttempts: maxReruns,
      delayMs,
      previousError: failedTask.errorMessage,
    });

    if (this.rerunTimer) {
      clearTimeout(this.rerunTimer);
    }
    this.rerunTimer = setTimeout(() => {
      this.rerunTimer = null;
      if (failedTask.progress?.executionContext && !sameContext(failedTask.progress.executionContext, liveContext(this.connectionManager?.getBot(), this.config))) return;
      this.enqueueTask({
        instruction: failedTask.instruction,
        requestedBy: failedTask.requestedBy,
        priority: failedTask.priority,
        rerunAttempt: nextAttempt,
      });
    }, delayMs);
  }
}

module.exports = {
  TaskManager,
};
