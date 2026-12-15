'use strict';

const { stopPathfinder } = require('../bot/plugins');
const { redactSecrets } = require('../utils/logger');
const { getTaskStructureObjective, getStructureCompletionIssue } = require('../ai/objective');
const { refreshProjectVerification, claimsCompletion, verificationSummary } = require('../planning/construction-verifier');

function compactStepResult(res) {
  if (!res || typeof res !== 'object') return res;
  const keepKeys = [
    'ok',
    'learning',
    'errorCode',
    'error',
    'collected',
    'crafted',
    'smelted',
    'equipped',
    'unequipped',
    'deposited',
    'withdrawn',
    'clearedCount',
    'totalCleared',
    'status',
    'pauseReason',
    'movementCount',
    'placedCount',
    'placed',
    'alreadyCorrect',
    'totalPlanned',
    'verifiedCount',
    'remainingBlocks',
    'complete',
    'planId',
    'projectId',
    'pendingComponents',
    'mode',
    'buildable',
    'conflictCount',
    'conflicts',
    'area',
    'materials',
    'bestSite',
    'alternatives',
    'survey',
    'schematics',
    'dimensions',
    'unsupported',
    'hint',
    'failedCount',
    'failedSample',
    'missingMaterials',
    'requiredMaterials',
    'origin',
    'bounds',
    'boundsSource',
    'inferredBounds',
    'rescanArgs',
    'dominantPalette',
    'damageReport',
    'stationsFound',
    'canCraftImmediately',
    'missingRawMaterials',
    'items',
    'counts',
    'countFound',
    'nearest',
    'placedBlock',
    'sentMessage',
  ];
  const out = {};
  for (const key of keepKeys) {
    if (res[key] !== undefined) out[key] = res[key];
  }
  if (Object.keys(out).length <= 1) {
    return res;
  }
  return out;
}

function createSystemTools({ config, memoryManager, autoLearner, getTaskManager, getChatHandler, getRegistry }) {
  return [
    {
      name: 'stop_current_task',
      category: 'system',
      description: 'Stop current movement/combat/mining and cancel the active task.',
      requiresBot: false,
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', default: 'Stopped via AI tool call' },
        },
        additionalProperties: false,
      },
      async execute({ reason = 'Stopped via AI tool call' }, { bot }) {
        if (bot) {
          stopPathfinder(bot);
          if (bot.pvp) bot.pvp.forceStop();
        }
        const tm = typeof getTaskManager === 'function' ? getTaskManager() : null;
        if (tm) {
          tm.cancelCurrentTask(reason);
        }
        return {
          ok: true,
          stopped: true,
          reason,
        };
      },
    },
    {
      name: 'get_task_status',
      category: 'system',
      description: 'Get the currently active objective, step progress, and queued tasks.',
      requiresBot: false,
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute() {
        const tm = typeof getTaskManager === 'function' ? getTaskManager() : null;
        if (!tm) {
          return { ok: true, activeTask: null, queuedCount: 0 };
        }
        return {
          ok: true,
          ...tm.getStatusSnapshot(),
        };
      },
    },
    {
      name: 'save_location',
      category: 'system',
      description: 'Save named coordinates (e.g. "base", "iron_mine", "oak_forest") to persistent SQLite memory.',
      requiresBot: false,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Unique location name (e.g. base, mine, village).' },
          category: {
            type: 'string',
            enum: ['base', 'storage', 'mine', 'landmark', 'structure', 'hazard'],
            default: 'landmark',
          },
          x: { type: 'number', description: 'Optional X coordinate (defaults to current bot X).' },
          y: { type: 'number', description: 'Optional Y coordinate (defaults to current bot Y).' },
          z: { type: 'number', description: 'Optional Z coordinate (defaults to current bot Z).' },
          notes: { type: 'string', default: '' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      async execute({ name, category = 'landmark', x, y, z, notes = '' }, { bot }) {
        const pos = bot?.entity?.position;
        const resolvedX = x !== undefined ? x : pos?.x;
        const resolvedY = y !== undefined ? y : pos?.y;
        const resolvedZ = z !== undefined ? z : pos?.z;

        if (resolvedX === undefined || resolvedY === undefined || resolvedZ === undefined) {
          return {
            ok: false,
            errorCode: 'MISSING_COORDINATES',
            error: 'Provide x, y, z coordinates or ensure bot is spawned.',
          };
        }

        const saved = memoryManager.saveLocation({
          name,
          category,
          dimension: bot?.game?.dimension || 'overworld',
          x: resolvedX,
          y: resolvedY,
          z: resolvedZ,
          notes,
        });

        return {
          ok: true,
          savedLocation: saved,
        };
      },
    },
    {
      name: 'remember_fact',
      category: 'system',
      description: 'Store an important world fact, player preference, or strategy note in persistent SQLite memory.',
      requiresBot: false,
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Unique identifier key for this fact.' },
          content: { type: 'string', description: 'Fact or preference content to remember.' },
          topic: {
            type: 'string',
            enum: ['world', 'preference', 'strategy', 'base', 'general'],
            default: 'general',
          },
          importance: { type: 'integer', minimum: 1, maximum: 10, default: 6 },
        },
        required: ['key', 'content'],
        additionalProperties: false,
      },
      async execute({ key, content, topic = 'general', importance = 6 }) {
        const saved = memoryManager.rememberFact({ key, content, topic, importance });
        if (autoLearner && importance >= 5) {
          const cat = topic === 'strategy' ? 'shortcuts' : 'notes';
          autoLearner.recordLesson({ category: cat, key, text: content });
        }
        return {
          ok: true,
          savedFact: saved,
        };
      },
    },
    {
      name: 'recall_memory',
      category: 'system',
      description: 'Retrieve relevant saved locations, chests, resource deposits, and facts matching a query.',
      requiresBot: false,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', default: '' },
        },
        additionalProperties: false,
      },
      async execute({ query = '' }, { bot }) {
        const context = memoryManager.getRelevantContext({
          query,
          position: bot?.entity?.position || null,
          dimension: bot?.game?.dimension || 'overworld',
          stateSnapshot: bot ? { gameMode: bot.game?.gameMode } : null,
        });
        return {
          ok: true,
          memory: context,
        };
      },
    },
    {
      name: 'send_chat',
      category: 'system',
      description: 'Write a message in public Minecraft server chat so players in-game can see it.',
      parameters: {
        type: 'object',
        properties: {
          message: {
            type: 'string',
            minLength: 1,
            maxLength: 200,
            description: 'The chat message to send in Minecraft.',
          },
        },
        required: ['message'],
        additionalProperties: false,
      },
      async execute({ message }, { bot, task }) {
        let approvedMessage = message;
        if (task && claimsCompletion(message) && (getTaskStructureObjective(task) || task.progress?.projectId)) {
          const verification = refreshProjectVerification(task, bot, memoryManager);
          const issue = getStructureCompletionIssue(task);
          if (issue) return { ok: false, errorCode: 'UNVERIFIED_COMPLETION_CLAIM', error: `Completion message withheld: ${issue}` };
          approvedMessage = verification?.complete
            ? verificationSummary(verification, { compact: true })
            : 'The scanned structure passed the recorded verification. Further features require their own block checks.';
        }
        const clean = redactSecrets(
          String(approvedMessage || ''),
          [config?.openrouter?.apiKey, config?.nous?.apiKey].filter(Boolean)
        )
          .replace(/[\r\n]+/g, ' ')
          .trim();
        if (!clean) {
          return { ok: false, errorCode: 'EMPTY_MESSAGE', error: 'Chat message cannot be empty.' };
        }
        const ch = typeof getChatHandler === 'function' ? getChatHandler() : null;
        if (ch && typeof ch.sendChat === 'function') {
          ch.sendChat(clean);
        } else {
          bot.chat(clean.slice(0, config?.chat?.maxMessageLength || 180));
        }
        return {
          ok: true,
          sentMessage: clean,
        };
      },
    },
    {
      name: 'run_checklist',
      category: 'system',
      requiresBot: false,
      timeoutMs: 300000,
      description:
        'Execute an ordered multi-step checklist of tool calls in ONE API turn without stopping to re-think between steps. Marks each step done/failed live and moves directly to the next step.',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'Short label for this checklist batch.' },
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: 12,
            description: 'Ordered checklist steps to run sequentially in one go.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Optional permanent step identifier preserved across replans.' },
                parentId: { type: 'string', description: 'Optional parent group/subtask identifier.' },
                dependsOn: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Step IDs that must already be done before running this step.',
                },
                targetCount: { type: 'integer', minimum: 1, description: 'Optional target block/item count for progress tracking.' },
                title: { type: 'string', description: 'Short step description.' },
                tool: { type: 'string', description: 'Tool name to execute (must not be run_checklist).' },
                args: { type: 'object', additionalProperties: true, description: 'Arguments passed to the tool.' },
                onError: {
                  type: 'string',
                  enum: ['stop', 'skip'],
                  default: 'stop',
                  description: 'Stop checklist on failure ("stop") or continue to next item ("skip").',
                },
              },
              required: ['title', 'tool'],
              additionalProperties: false,
            },
          },
        },
        required: ['steps'],
        additionalProperties: false,
      },
      async execute({ goal = '', steps = [] }, context) {
        if (context?._inChecklist) {
          return {
            ok: false,
            errorCode: 'NESTED_CHECKLIST_FORBIDDEN',
            error: 'Cannot invoke run_checklist inside another checklist step.',
          };
        }

        const runner =
          typeof context?.executeTool === 'function'
            ? context.executeTool
            : (() => {
                const reg = typeof getRegistry === 'function' ? getRegistry() : null;
                return reg
                  ? (toolName, toolArgs, subCtx) => reg.executeTool(toolName, toolArgs, subCtx)
                  : null;
              })();

        if (!runner) {
          return {
            ok: false,
            errorCode: 'NO_TOOL_RUNNER',
            error: 'Checklist executor is unavailable in this context.',
          };
        }

        const task = context?.task || null;
        const previousPlan = Array.isArray(task?.plan) ? task.plan : [];
        const stepId = (s) => (s.id && String(s.id).trim()) ||
          require('crypto').createHash('sha256')
            .update(JSON.stringify([String(s.title || ''), String(s.tool || ''), s.args || {}]))
            .digest('hex').slice(0, 16);
        const oldDone = new Map(previousPlan.filter(p => p.status === 'done' && p.id).map(p => [p.id, p]));
        const planItems = steps.map((s, idx) => {
          const id = stepId(s);
          const prev = oldDone.get(id);
          return {
            id,
            parentId: s.parentId ? String(s.parentId) : null,
            dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn.map(String) : [],
            targetCount: Number.isFinite(s.targetCount) ? s.targetCount : null,
            currentCount: prev?.currentCount ?? 0,
            index: idx,
            title: String(s.title || `Step ${idx + 1}`).slice(0, 120),
            tool: String(s.tool || '').trim(),
            status: prev ? 'done' : idx === 0 ? 'in_progress' : 'pending',
          };
        });
        const currentIds = new Set(planItems.map(p => p.id));
        const retainedSteps = previousPlan
          .filter(p => p.id && !currentIds.has(p.id))
          .map(p => p.status === 'in_progress' ? { ...p, status: 'pending' } : p);
        const publishPlan = () => {
          if (!task) return;
          task.plan = [...retainedSteps, ...planItems.map(p => ({ ...p }))];
          if (typeof context?.onChecklistUpdate === 'function') context.onChecklistUpdate(task);
        };

        if (task) {
          task._checklistManaged = true;
          publishPlan();
          task.currentStep = retainedSteps.length;
        }

        const stepResults = [];
        let completedCount = 0;
        let failedStep = null;
        let pausedStep = null;
        let partialStep = null;

        for (let i = 0; i < steps.length; i++) {
          if (context?.abortSignal?.aborted) {
            return {
              ok: false,
              errorCode: 'CANCELLED',
              error: 'Checklist cancelled.',
              goal,
              completedCount,
              totalSteps: steps.length,
              stepResults,
            };
          }

          const step = steps[i];
          const toolName = String(step.tool || '').trim();
          const toolArgs = step.args && typeof step.args === 'object' ? step.args : {};
          const onError = step.onError === 'skip' ? 'skip' : 'stop';

          if (oldDone.has(planItems[i].id)) {
            completedCount += 1;
            stepResults.push({ step: i + 1, title: planItems[i].title, tool: toolName, ok: true, reused: true });
            publishPlan();
            continue;
          }

          const unmetDep = (planItems[i].dependsOn || []).find((depId) => {
            const match = [...retainedSteps, ...planItems].find((p) => p.id === depId);
            return !match || match.status !== 'done';
          });
          if (unmetDep) {
            const depErr = {
              ok: false,
              errorCode: 'DEPENDENCY_UNMET',
              error: `Step "${planItems[i].title}" requires "${unmetDep}" to be done first.`,
            };
            planItems[i].status = 'failed';
            stepResults.push({ step: i + 1, title: planItems[i].title, tool: toolName, ...depErr });
            if (onError === 'stop') {
              failedStep = stepResults[stepResults.length - 1];
              break;
            }
            continue;
          }

          planItems[i].status = 'in_progress';
          if (task) {
            task.currentStep = retainedSteps.length + i;
            publishPlan();
          }

          if (toolName === 'stop_current_task') {
            if (context?.bot) {
              stopPathfinder(context.bot);
              context.bot.clearControlStates?.();
              if (context.bot.pvp) context.bot.pvp.forceStop();
            }
            planItems[i].status = 'done';
            completedCount += 1;
            stepResults.push({
              step: i + 1,
              title: planItems[i].title,
              tool: toolName,
              ok: true,
              resetControlsOnly: true,
              note: 'Reset movement/combat controls without cancelling active checklist task.',
            });
            publishPlan();
            continue;
          }

          if (toolName === 'run_checklist') {
            const nestedErr = {
              ok: false,
              errorCode: 'NESTED_CHECKLIST_FORBIDDEN',
              error: 'Nested run_checklist is not allowed.',
            };
            planItems[i].status = 'failed';
            stepResults.push({ step: i + 1, title: planItems[i].title, tool: toolName, ...nestedErr });
            if (onError === 'stop') {
              failedStep = stepResults[stepResults.length - 1];
              break;
            }
            continue;
          }

          const subResult = await runner(toolName, toolArgs, { ...context, _inChecklist: true });

          if (typeof context?.onSubStepResult === 'function') {
            await context.onSubStepResult({
              toolCall: { name: toolName, arguments: toolArgs },
              result: subResult,
              stepIndex: i,
              stepTitle: planItems[i].title,
              ignoredByChecklist: Boolean(subResult && subResult.ok === false && onError === 'skip'),
            });
          }

          const compact = compactStepResult(subResult);
          stepResults.push({
            step: i + 1,
            title: planItems[i].title,
            tool: toolName,
            ...compact,
          });

          const observedCount =
            subResult?.verifiedCount ??
            subResult?.placedCount ??
            subResult?.minedCount ??
            subResult?.craftedCount ??
            subResult?.smeltedCount ??
            subResult?.totalCollected ??
            null;
          if (Number.isFinite(observedCount)) {
            planItems[i].currentCount = observedCount;
          }

          if (subResult?.ok && (subResult.partial || subResult.complete === false ||
            (['build_schematic', 'build_blueprint'].includes(toolName) && subResult.remainingBlocks > 0))) {
            planItems[i].status = 'partial';
            planItems[i].planId = subResult.planId;
            partialStep = { tool: toolName, step: i + 1, remainingBlocks: subResult.remainingBlocks, planId: subResult.planId, pauseReason: subResult.pauseReason };
            if (subResult.status === 'in_progress' || subResult.pauseReason === 'BATCH_LIMIT') {
              pausedStep = { ...partialStep, projectId: subResult.projectId, pauseReason: subResult.pauseReason || 'BATCH_LIMIT' };
            }
            break;
          }
          if (subResult && subResult.ok === false) {
            planItems[i].status = onError === 'skip' ? 'skipped' : 'failed';
            if (onError === 'stop') {
              failedStep = stepResults[stepResults.length - 1];
              break;
            }
          } else if (subResult && (subResult.status === 'in_progress' || (subResult.complete === false && subResult.pauseReason === 'BATCH_LIMIT'))) {
            planItems[i].status = 'in_progress';
            pausedStep = {
              step: i + 1,
              pauseReason: subResult.pauseReason || 'BATCH_LIMIT',
              projectId: subResult.projectId,
              remainingBlocks: subResult.remainingBlocks,
            };
            if (task) {
              task.plan = planItems.map((p) => ({ ...p }));
              task.currentStep = i;
              if (typeof context?.onChecklistUpdate === 'function') {
                context.onChecklistUpdate(task);
              }
            }
            break;
          } else {
            planItems[i].status = 'done';
            completedCount += 1;
          }

          if (task) {
            task.currentStep = retainedSteps.length + Math.min(steps.length - 1, i + 1);
            publishPlan();
          }
        }

        if (task) {
          publishPlan();
        }

        if (pausedStep) {
          return {
            ok: true,
            complete: false,
            status: 'in_progress',
            pauseReason: pausedStep.pauseReason,
            pausedAtStep: pausedStep.step,
            ...(pausedStep.projectId ? { projectId: pausedStep.projectId } : {}),
            ...(pausedStep.remainingBlocks !== undefined ? { remainingBlocks: pausedStep.remainingBlocks } : {}),
            goal: goal || null,
            checklistCompleted: false,
            completedCount,
            totalSteps: steps.length,
            checklist: planItems.map((p) => `${p.index + 1}. [${p.status}] ${p.title}`),
            stepResults,
          };
        }

        const allDone = !failedStep;
        return {
          ok: allDone,
          ...(failedStep ? { errorCode: failedStep.errorCode || 'CHECKLIST_STEP_FAILED', error: `Checklist stopped at step ${failedStep.step} ("${failedStep.title}"): ${failedStep.error || failedStep.errorCode || 'failed'}` } : {}),
          goal: goal || null,
          checklistCompleted: allDone && !partialStep && completedCount === steps.length,
          ...(partialStep ? { partial: true, partialStep } : {}),
          completedCount,
          totalSteps: steps.length,
          checklist: planItems.map((p) => `${p.index + 1}. [${p.status}] ${p.title}`),
          stepResults,
        };
      },
    },
  ];
}

module.exports = {
  createSystemTools,
};
