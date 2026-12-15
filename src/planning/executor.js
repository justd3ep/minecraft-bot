'use strict';

const { buildCompactPromptState } = require('../bot/events');
const { getStructureCompletionIssue, getTaskStructureObjective } = require('../ai/objective');
const { verifyAdditions } = require('./addition-verifier');
const { refreshProjectVerification, verificationSummary } = require('./construction-verifier');
const { assertTaskContext, liveContext } = require('../bot/runtime-context');

function summarizeToolResult(result) {
  if (!result || typeof result !== 'object') return null;
  const pickKeys = [
    'collected',
    'crafted',
    'smelted',
    'equipped',
    'unequipped',
    'droppedItem',
    'droppedCount',
    'dropped',
    'deposited',
    'withdrawn',
    'chestPosition',
    'template',
    'blocksPlaced',
    'placed',
    'placedCount',
    'totalPlanned',
    'verifiedCount',
    'failedCount',
    'remainingBlocks',
    'complete',
    'target',
    'outcome',
    'ate',
    'hunted',
  ];
  const out = {};
  for (const k of pickKeys) {
    if (result[k] !== undefined && result[k] !== null) {
      out[k] = result[k];
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function captureReviewSnapshot(bot, config) {
  if (!bot || !bot.entity) return null;
  const snap = buildCompactPromptState(bot, config);
  if (!snap) return null;
  return {
    position: snap.position ? { ...snap.position } : null,
    dimension: snap.dimension,
    gameMode: liveContext(bot, config).gameMode,
    health: snap.health,
    food: snap.food,
    inventoryCounts: { ...(snap.inventoryCounts || {}) },
    equipped: { ...(snap.equipped || {}) },
  };
}

function unresolvedToolFailures(executedTools) {
  const canonical = (value) =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]))
        : value;
  const argsKey = (value) => JSON.stringify(canonical(value || {}));
  const resolvedLater = (index, name, args) =>
    executedTools.slice(index + 1).some((next) =>
      next.name === name && next.result?.ok && argsKey(next.args) === argsKey(args)
    );
  return executedTools.filter((tool, index) => {
    if (tool.ignoredByChecklist || tool.result?.ok !== false) return false;
    if (resolvedLater(index, tool.name, tool.args)) return false;
    if (tool.name === 'run_checklist' && tool.result.stepResults) {
      const failures = tool.result.stepResults.filter((step) => step.ok === false);
      if (
        failures.length &&
        failures.every((step) => {
          const planned = tool.args?.steps?.[step.step - 1];
          return planned && resolvedLater(index, step.tool, planned.args);
        })
      ) {
        return false;
      }
    }
    return true;
  });
}

function sleep(ms, abortSignal = null) {
  return new Promise((resolve) => {
    if (abortSignal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Finite-state machine (FSM) task executor:
 * IDLE -> PLANNING -> EXECUTING <-> RECOVERING -> COMPLETED | FAILED | PAUSED | CANCELLED
 */
class TaskExecutor {
  constructor({ planner, recovery, memoryManager, config, logger, onUpdate } = {}) {
    this.planner = planner;
    this.recovery = recovery;
    this.memoryManager = memoryManager;
    this.config = config;
    this.logger = logger;
    this.onUpdate = onUpdate || (() => {});
  }

  /**
   * Run a task from its current state until completion, failure, pause, or cancellation.
   */
  async executeTask(task, { getBot, abortController, onThought = null }) {
    const abortSignal = abortController.signal;
    const maxCycles = this.config.ai?.maxStepsPerTask || 25;
    const decisionDelayMs = this.config.ai?.decisionIntervalMs ?? 300;
    const retryCounts = {};

    const emitState = () => {
      if (this.memoryManager) {
        this.memoryManager.saveTask(task);
      }
      this.onUpdate(task);
    };

    try {
      task.progress ||= {};
      task.progress.executionContext ||= liveContext(getBot(), this.config);
      assertTaskContext(task, getBot(), this.config);
      // FSM State: PLANNING
      if (!Array.isArray(task.plan) || task.plan.length === 0) {
        task.status = 'planning';
        emitState();

        const bot = getBot();
        const snapshot = bot ? buildCompactPromptState(bot, this.config) : null;
        if (!task._startSnapshot && bot) {
          task._startSnapshot = captureReviewSnapshot(bot, this.config);
        }
        const memCtx = this.memoryManager
          ? this.memoryManager.getRelevantContext({
              query: task.instruction,
              position: snapshot?.position || null,
              dimension: snapshot?.dimension,
              stateSnapshot: snapshot,
            })
          : null;

        task.plan = task.progress.localProjectPending && task.progress.projectId
          ? [{ index: 0, title: 'Continue the exact saved project geometry at its original site', type: 'build', status: 'in_progress' }]
          : await this.planner.decomposeObjective({
          instruction: task.instruction,
          stateSnapshot: snapshot,
          memoryContext: memCtx,
          abortSignal,
        });
        assertTaskContext(task, getBot(), this.config);
        task.currentStep = 0;
        emitState();
      }

      // FSM State: EXECUTING
      task.status = 'running';
      emitState();

      if (!task._startSnapshot) {
        const startBot = getBot();
        task._startSnapshot = captureReviewSnapshot(startBot, this.config);
      }

      const conversationHistory = Array.isArray(task.progress?.conversationHistory)
        ? [...task.progress.conversationHistory]
        : [];
      let recoveryHint = null;
      let cycleCount = task.progress?.cycleCount || 0;
      let criticRetries = 0;

      while (cycleCount < maxCycles) {
        if (task.progress?.localProjectPending && (task.progress.localBatchCount || 0) >= (this.config.ai?.maxLocalProjectBatches || 64)) {
          task.status = 'paused'; task.errorCode = 'LOCAL_PROJECT_BATCH_LIMIT'; task.errorMessage = 'Local project batch budget reached. Progress is saved; resume the same project to continue.'; emitState(); return task;
        }
        if (abortSignal.aborted) {
          task.status = task._pauseRequested ? 'paused' : 'cancelled';
          task.errorMessage = task._pauseReason || 'Task cancelled.';
          emitState();
          return task;
        }

        const bot = getBot();
        if (!bot || !bot.entity) {
          task.status = 'paused';
          task.errorMessage = 'Bot disconnected while executing task; waiting to resume on reconnect.';
          emitState();
          return task;
        }

        cycleCount += 1;
        assertTaskContext(task, bot, this.config);
        const snapshot = buildCompactPromptState(bot, this.config);

        let cycleResult;
        try {
          cycleResult = await this.planner.runReasoningCycle({
            task,
            bot,
            stateSnapshot: snapshot,
            conversationHistory,
            recoveryHint,
            abortSignal,
            onThought,
            onChecklistUpdate: () => emitState(),
            onToolResult: ({ toolCall, result }) => {
              if (!Array.isArray(task._toolHistory)) {
                task._toolHistory = [];
              }
              task._toolHistory.push({
                name: toolCall.name,
                args: toolCall.arguments,
                ok: result.ok,
                errorCode: result.errorCode || null,
                error: result.error ? String(result.error).slice(0, 140) : null,
                summary: summarizeToolResult(result),
              });
              if (task._toolHistory.length > 25) {
                task._toolHistory.shift();
              }
              if (this.planner?.autoLearner) {
                this.planner.autoLearner.observeToolOutcome({
                  instruction: task.instruction,
                  toolName: toolCall.name,
                  args: toolCall.arguments,
                  result,
                });
              }
              Object.assign(task.progress ||= {}, {
                cycleCount,
                lastTool: toolCall.name,
                lastToolOk: result.ok,
                lastToolAt: new Date().toISOString(),
              });
              emitState();
            },
          });
        } catch (err) {
          if (err.code === 'CANCELLED' || err.code === 'TASK_CONTEXT_CHANGED' || abortSignal.aborted) {
            task.status = task._pauseRequested ? 'paused' : 'cancelled';
            task.errorMessage = task._pauseReason || 'Cancelled.';
            task.errorCode = err.code;
            emitState();
            return task;
          }
          // FSM State: RECOVERING from API/cycle exception
          if (this.logger && !['CANCELLED', 'TASK_CONTEXT_CHANGED'].includes(err?.code)) {
            this.logger.warn(`Task cycle error (${err?.code || err?.name || 'CYCLE_ERROR'}): ${err?.message || err}`);
          }
          task.status = 'recovering';
          const analysis = this.recovery.analyzeFailure({ error: err, retryCounts });
          retryCounts[err.code || 'API_ERROR'] = (retryCounts[err.code || 'API_ERROR'] || 0) + 1;

          if (!analysis.recoverable) {
            task.status = 'failed';
            task.errorCode = err.code || analysis.errorCode || 'TASK_ERROR';
            task.errorMessage = analysis.reason;
            emitState();
            return task;
          }

          recoveryHint = analysis.hint;
          emitState();
          await sleep(analysis.backoffMs || 2000, abortSignal);
          task.status = 'running';
          continue;
        }

        if (cycleResult.status === 'cancelled' || abortSignal.aborted) {
          task.status = task._pauseRequested ? 'paused' : 'cancelled';
          task.errorMessage = task._pauseReason || 'Cancelled.';
          emitState();
          return task;
        }
        const liveBot = getBot();
        if (!liveBot || !liveBot.entity) {
          task.status = 'paused';
          task.errorMessage = 'Bot disconnected while executing task; waiting to resume on reconnect.';
          emitState();
          return task;
        }
        assertTaskContext(task, liveBot, this.config);
        if (cycleResult.localContinuation) {
          cycleCount--;
          task.progress ||= {}; task.progress.localBatchCount = (task.progress.localBatchCount || 0) + 1;
        }
        // Persist trimmed history slice for resume continuity (ToolCaller trims safely)
        conversationHistory.splice(
          0,
          conversationHistory.length,
          ...cycleResult.messages.filter((m) => m.role !== 'system')
        );
        Object.assign(task.progress ||= {}, {
          cycleCount,
          conversationHistory,
        });

        if (cycleResult.status === 'blocked') {
          task.status = 'failed';
          task.errorCode = cycleResult.errorCode || 'NO_PROGRESS';
          task.errorMessage = cycleResult.finalText;
          emitState();
          return task;
        }

        // Check if any non-skipped unresolved tool failed in this cycle -> trigger recovery guidance
        const unresolvedFailures = unresolvedToolFailures(cycleResult.executedTools);
        const anyFailed = unresolvedFailures.length > 0;
        if (anyFailed) {
          const analysis = this.recovery.analyzeFailure({
            toolResults: unresolvedFailures,
            retryCounts,
          });
          if (analysis.errorCode) {
            retryCounts[analysis.errorCode] = (retryCounts[analysis.errorCode] || 0) + 1;
          }

          if (!analysis.recoverable) {
            task.status = 'failed';
            task.errorCode = analysis.errorCode || 'RECOVERY_EXHAUSTED';
            task.errorMessage = analysis.reason;
            emitState();
            return task;
          }

          if (analysis.action === 'unstuck_and_replan' || analysis.action === 'emergency_survive') {
            await this.recovery.executeLocalRecovery(analysis.action, {
              bot,
              memoryManager: this.memoryManager,
            });
          }
          recoveryHint = analysis.hint;
        } else {
          recoveryHint = null;
        }

        // LLM completed reasoning with no more tool calls
        if (cycleResult.status === 'completed' && !anyFailed) {
          const projectVerification = refreshProjectVerification(task, getBot(), this.memoryManager);
          if (getTaskStructureObjective(task) === 'modify') {
            task.progress ||= {};
            verifyAdditions(task, getBot());
          }
          const completionIssue = getStructureCompletionIssue(task);
          if (completionIssue) {
            task.status = 'failed';
            task.errorCode = 'NO_PROGRESS';
            task.errorMessage = completionIssue;
            emitState();
            return task;
          }
          const endBot = getBot();
          if (endBot) {
            task._endSnapshot = captureReviewSnapshot(endBot, this.config);
          }
          const voyagerCheck = this.memoryManager?.experienceBrain?.voyager?.checkMidExecutionCompletion?.(task);
          if (voyagerCheck && !voyagerCheck.verified && voyagerCheck.retrySuggested && criticRetries < 1) {
            criticRetries += 1;
            recoveryHint = `[VOYAGER CRITIC] ${voyagerCheck.critique}`;
            emitState();
            await sleep(decisionDelayMs, abortSignal);
            continue;
          }
          task.plan = (task.plan || []).map((step) => ({ ...step, status: 'done' }));
          task.currentStep = Math.max(0, task.plan.length - 1);
          task.status = 'completed';
          task.resultSummary = projectVerification?.complete
            ? verificationSummary(projectVerification)
            : cycleResult.finalText || 'Objective completed.';
          task.completedAt = new Date().toISOString();
          if (this.memoryManager?.saveCachedPromptPlan && !task.progress?.cacheAttempted) {
            const history = task._toolHistory || [];
            const hasFailures = history.some(t => t.ok === false);
            const actionTools = history.filter(t => t.name !== 'continue_project' && !['get_inventory', 'get_player_status', 'get_task_status', 'inspect_blocks', 'inspect_build_area', 'find_flat_build_site', 'scan_structure', 'recall_memory'].includes(t.name));
            const cacheCandidate = !hasFailures
              ? (actionTools.find(t => t.name === 'run_checklist' && t.ok) || (actionTools.length === 1 && actionTools[0].ok ? actionTools[0] : null))
              : null;
            if (cacheCandidate) {
              this.memoryManager.saveCachedPromptPlan({
                instruction: task.instruction,
                gameMode: task.progress?.executionContext?.gameMode || endBot?.game?.gameMode || 'survival',
                dimension: task.progress?.executionContext?.dimension || endBot?.game?.dimension || 'overworld',
                toolName: cacheCandidate.name,
                args: cacheCandidate.args,
              });
            }
          }
          emitState();
          return task;
        }

        // Advance visible checklist progress monotonically when cycles succeed (unless run_checklist manages plan live)
        if (task.plan.length > 0 && !anyFailed && !task._checklistManaged) {
          const nextStep = Math.min(task.plan.length - 1, task.currentStep + 1);
          task.plan = task.plan.map((step, idx) => ({
            ...step,
            status: idx < nextStep ? 'done' : idx === nextStep ? 'in_progress' : 'pending',
          }));
          task.currentStep = nextStep;
        }

        emitState();
        await sleep(decisionDelayMs, abortSignal);
      }

      task.status = task.progress?.projectId ? 'paused' : 'failed';
      task.errorCode = 'MAX_PLANNING_CYCLES';
      task.errorMessage = `Reached maximum planning cycles (${maxCycles}) without finishing objective. Saved project work can be resumed at its original coordinates.`;
      emitState();
      return task;
    } catch (unexpectedErr) {
      task.status = unexpectedErr.code === 'TASK_CONTEXT_CHANGED' || abortSignal.aborted ? 'cancelled' : 'failed';
      task.errorCode = unexpectedErr.code || 'TASK_ERROR';
      task.errorMessage = unexpectedErr.message || String(unexpectedErr);
      emitState();
      if (this.logger) {
        this.logger.error(`Unexpected TaskExecutor error: ${task.errorMessage}`);
      }
      return task;
    }
  }
}

module.exports = {
  TaskExecutor,
};
