'use strict';

const { compileSchema, normalizeMinecraftName, parseToolArguments, validateWithSchema } = require('../utils/validation');
const { stopPathfinder } = require('../bot/plugins');
const { isNonSurvivalMode } = require('../utils/creative');
const { assertTaskContext, liveContext, sameContext, scopeFor } = require('../bot/runtime-context');
const { pendingComponents, intentScore } = require('../memory/project-state');
const { resumeRequest } = require('../memory/build-projects');
const { readyFoodPoints } = require('../survival/meal-reserve');
const { Vec3 } = require('vec3');

/**
 * Structured tool registry with JSON Schema validation, timeouts,
 * cancellation checks, and OpenAI/OpenRouter tool definition export.
 */
function compactText(text, maxLen) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  const withoutExample = s.length > maxLen ? s.replace(/\s*\(e\.g\.[^)]*\)/gi, '').trim() : s;
  const firstSentence = maxLen >= 100 ? withoutExample.match(/^.{20,}?[.!?](?=\s|$)/)?.[0] || withoutExample : withoutExample;
  if (firstSentence.length <= maxLen) return firstSentence;
  return firstSentence.slice(0, maxLen).replace(/\s+\S*$/, '').trim();
}

function compactSchemaNode(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
  const out = {};
  for (const [key, val] of Object.entries(node)) {
    if (key === 'description') {
      const shortened = compactText(val, 68);
      if (shortened) out.description = shortened;
    } else if (key === 'properties' && val && typeof val === 'object') {
      out.properties = {};
      for (const [pKey, pVal] of Object.entries(val)) {
        out.properties[pKey] = compactSchemaNode(pVal);
      }
    } else if (key === 'items') {
      out.items = compactSchemaNode(val);
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(val)) {
      out[key] = val.map(compactSchemaNode);
    } else {
      out[key] = val;
    }
  }
  return out;
}

class ToolRegistry {
  constructor({ config, logger, brain = null } = {}) {
    this.config = config;
    this.logger = logger;
    this.brain = brain;
    this.tools = new Map();
    this._openAIToolsCache = new Map();
  }

  register(toolDef) {
    if (!toolDef || !toolDef.name || typeof toolDef.execute !== 'function') {
      throw new Error('Tool definition requires a valid name and execute() function.');
    }
    if (!toolDef.parameters || toolDef.parameters.type !== 'object') {
      throw new Error(`Tool "${toolDef.name}" parameters must be a JSON Schema object.`);
    }

    // Validate/compile schema at registration time to catch schema bugs early
    compileSchema(toolDef.parameters);

    this.tools.set(toolDef.name, {
      name: toolDef.name,
      category: toolDef.category || 'general',
      description: toolDef.description || '',
      parameters: toolDef.parameters,
      timeoutMs: toolDef.timeoutMs || null,
      requiresBot: toolDef.requiresBot !== false,
      localOnly: toolDef.localOnly === true,
      execute: toolDef.execute,
    });
    this._openAIToolsCache.clear();
  }

  registerMany(toolDefs) {
    for (const def of toolDefs) {
      this.register(def);
    }
  }

  has(name) {
    return this.tools.has(name);
  }

  get(name) {
    return this.tools.get(name) || null;
  }

  list() {
    return Array.from(this.tools.values()).map((t) => ({
      name: t.name,
      category: t.category,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  /**
   * Export tools in OpenAI/OpenRouter chat-completions function calling format.
   */
  toOpenAITools(categories = null, { compact = false } = {}) {
    const baseKey = Array.isArray(categories) && categories.length > 0
      ? [...new Set(categories)].sort().join(',')
      : '__ALL__';
    const cacheKey = `${baseKey}|${compact ? 'c' : 'f'}`;
    if (this._openAIToolsCache.has(cacheKey)) {
      return this._openAIToolsCache.get(cacheKey);
    }

    const defs = Array.from(this.tools.values()).filter(tool => !tool.localOnly);
    const filtered = Array.isArray(categories) && categories.length > 0
      ? defs.filter((t) => categories.includes(t.category))
      : defs;

    const exported = filtered.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: compact ? compactText(t.description, 120) || t.name : t.description,
        parameters: compact ? compactSchemaNode(t.parameters) : t.parameters,
      },
    }));
    this._openAIToolsCache.set(cacheKey, exported);
    return exported;
  }

  /**
   * Validate and execute a single tool call with timeout and structured error handling.
   */
  async executeTool(name, rawArgs, context = {}) {
    if (context.task) {
      context.task.progress ||= {};
      context.task.progress.executionContext ||= liveContext(context.bot, this.config);
    }
    if (!this.brain?.enabled) return this._executeTool(name, rawArgs, context);
    const advice = this.brain._safe(() => this.brain.preflightAction?.(name, rawArgs, context));
    if (advice) return { ...advice, tool: name };
    const token = this.brain._safe(() => this.brain.beginAction(name, rawArgs, { ...context, toolCategory: this.tools.get(name)?.category }));
    let result;
    try {
      result = await this._executeTool(name, rawArgs, { ...context, _experienceParentId: token?.id });
    } catch (err) {
      this.brain._safe(() => this.brain.finishAction(token, { ok: false, errorCode: err.code || 'TOOL_EXCEPTION', error: err.message }, context));
      throw err;
    }
    const learning = this.brain._safe(() => this.brain.finishAction(token, result, context));
    return learning ? { ...result, ...(learning.rejectedSuccess ? { ok: false, ...learning.rejectedSuccess } : {}), learning } : result;
  }

  async _executeTool(name, rawArgs, context = {}) {
    if (this.config?.team?.role && this.config.team.role !== 'standalone') {
      return { ok: false, tool: name, errorCode: 'TEAM_EXECUTION_DISABLED', error: 'Team tools require the guarded assignment executor; standalone tool execution is disabled for team roles.' };
    }
    if (context.bot && liveContext(context.bot, this.config).scope !== scopeFor(this.config)) {
      return { ok: false, tool: name, errorCode: 'TASK_CONTEXT_CHANGED', error: 'Connection settings changed. Reconnect before executing work on the new server.' };
    }
    try {
      assertTaskContext(context.task, context.bot, this.config);
    } catch (error) {
      return { ok: false, tool: name, errorCode: error.code, error: error.message };
    }
    this.refreshWorld?.();
    const startTime = Date.now();
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        ok: false,
        tool: name,
        errorCode: 'UNKNOWN_TOOL',
        error: `Tool "${name}" is not registered.`,
        elapsedMs: Date.now() - startTime,
      };
    }
    if (tool.localOnly && context.task) {
      return { ok: false, tool: name, errorCode: 'LOCAL_ONLY_TOOL', error: 'This tool is only available to the local survival controller.' };
    }

    if (context.abortSignal?.aborted) {
      return {
        ok: false,
        tool: name,
        errorCode: 'CANCELLED',
        error: 'Task was cancelled before tool execution.',
        elapsedMs: Date.now() - startTime,
      };
    }

    if (tool.requiresBot && (!context.bot || !context.bot.entity)) {
      return {
        ok: false,
        tool: name,
        errorCode: 'BOT_NOT_SPAWNED',
        error: 'Bot is not currently spawned in the Minecraft world.',
        elapsedMs: Date.now() - startTime,
      };
    }

    if (
      this.brain?.enabled &&
      !isNonSurvivalMode(context.bot) &&
      (this.brain.dead || context.bot?.health <= (this.config?.safety?.criticalHealthThreshold ?? 5)) &&
      ['mine_block', 'collect_blocks', 'excavate_pattern', 'clear_area', 'place_block', 'edit_structure', 'build_blueprint', 'build_schematic', 'add_upper_floor', 'farm_crops'].includes(name)
    ) {
      return {
        ok: false,
        tool: name,
        errorCode: 'SURVIVAL_EMERGENCY',
        error: 'Critical health: flee, eat, or defend before resuming resource collection/construction.',
        elapsedMs: Date.now() - startTime,
      };
    }

    const parsed = parseToolArguments(rawArgs);
    if (!parsed.ok) {
      return {
        ok: false,
        tool: name,
        errorCode: 'INVALID_JSON_ARGUMENTS',
        error: parsed.error,
        elapsedMs: Date.now() - startTime,
      };
    }

    if (name === 'run_checklist' && parsed.value && Array.isArray(parsed.value.steps)) {
      const stepMetaKeys = new Set(['id', 'parentId', 'dependsOn', 'targetCount', 'title', 'tool', 'args', 'onError']);
      for (const step of parsed.value.steps) {
        if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
        const lifted = {};
        for (const key of Object.keys(step)) {
          if (!stepMetaKeys.has(key)) {
            lifted[key] = step[key];
            delete step[key];
          }
        }
        if (Object.keys(lifted).length > 0) {
          step.args = { ...lifted, ...(step.args && typeof step.args === 'object' ? step.args : {}) };
        }
      }
    }

    const validation = validateWithSchema(tool.parameters, parsed.value);
    if (!validation.valid) {
      const emptyRequired =
        parsed.value &&
        typeof parsed.value === 'object' &&
        Object.keys(parsed.value).length === 0 &&
        Array.isArray(tool.parameters?.required) &&
        tool.parameters.required.length > 0;
      const hint = emptyRequired
        ? (name === 'run_checklist'
            ? 'No arguments were generated for run_checklist. Call a single smaller tool directly (e.g. edit_structure, build_blueprint, or continue_project) instead of an empty checklist.'
            : context?._inChecklist
              ? `Checklist step omitted "args" for "${name}" (required: ${tool.parameters.required.join(', ')}). Put those keys inside step.args or call "${name}" directly without run_checklist.`
              : `No arguments were supplied for "${name}" (required: ${tool.parameters.required.join(', ')}). Reissue with compact valid JSON arguments.`)
        : undefined;
      return {
        ok: false,
        tool: name,
        errorCode: 'INVALID_ARGUMENTS',
        error: emptyRequired ? `${validation.message} (model sent empty "{}")` : validation.message,
        ...(hint ? { hint } : {}),
        validationErrors: validation.errors,
        elapsedMs: Date.now() - startTime,
      };
    }

    const savedProject = this.projectStore?.get(context.task?.progress?.projectId);
    if (context.task?.requestedBy === 'survival-starter' && context.bot && !isNonSurvivalMode(context.bot) &&
        ['mine_block', 'collect_blocks'].includes(name)) {
      const { x, y, z, blockType } = parsed.value;
      const block = [x, y, z].every(Number.isFinite) ? context.bot.blockAt?.(new Vec3(x, y, z))?.name : blockType;
      const reserve = this.config?.safety?.survivalFoodReserve ?? 24;
      if (/^(?:deepslate_)?(?:iron|diamond)_ore$/.test(normalizeMinecraftName(block || '')) && readyFoodPoints(context.bot) < reserve) {
        return { ok: false, tool: name, errorCode: 'MINING_FOOD_RESERVE',
          error: `Stock ready-to-eat food worth at least ${reserve} hunger points before automatic iron or diamond mining.` };
      }
    }
    if (context.task?.progress && savedProject) {
      // Only inherit the resume lock when the saved project actually matches the
      // task's requested structure. A project created by an unrelated inspection
      // must not lock a new house task to an old tower.
      const instruction = context.task.instruction || savedProject.instruction || '';
      if (Number.isFinite(intentScore(savedProject, instruction))) {
        if (pendingComponents(savedProject).some(c => ['blueprint', 'schematic'].includes(c.kind))) {
          context.task.progress.resumeExistingProject = true;
        }
      } else if (context.task.progress.projectId && !resumeRequest(instruction)) {
        // The saved geometry contradicts this prompt and the user did not ask to
        // resume anything (e.g. "make a medieval house here" after a polluted
        // tower project). Detach it so the site lock cannot block the new build.
        context.task.progress.projectId = null;
        context.task.progress.activeComponentId = null;
        context.task.progress.resumeExistingProject = false;
        context.task.progress.resumeRequest = null;
        context.task.progress.missingProjectMemory = false;
        context.task.progress.suggestedProjectId = null;
        context.task.progress.localProjectPending = false;
      }
    }
    if (context.task?.progress?.resumeExistingProject) {
      const project = this.projectStore?.get(context.task.progress.projectId);
      if (name === 'find_flat_build_site') {
        return { ok: false, tool: name, errorCode: 'PROJECT_SITE_LOCKED', error: 'This is a resume request. Use the saved project/site and continue_project; do not find a new house site.' };
      }
      if (!project && ['build_blueprint', 'build_schematic', 'inspect_schematic', 'clear_area'].includes(name)) {
        return { ok: false, tool: name, errorCode: 'PROJECT_MEMORY_MISSING', error: 'The original project could not be recovered. Inspect the original structure or obtain its coordinates; do not invent a new build site.' };
      }
      if (project && ['build_blueprint', 'inspect_schematic'].includes(name)) {
        const b = this.projectStore.bounds(project);
        const args = parsed.value;
        if (b && (!Number.isFinite(args.originX) || !Number.isFinite(args.originZ) || args.originX < b.minX || args.originX > b.maxX || args.originZ < b.minZ || args.originZ > b.maxZ)) {
          return { ok: false, tool: name, errorCode: 'PROJECT_SITE_LOCKED', error: 'Use the original project coordinates or continue_project.' };
        }
      }
      if (project && name === 'continue_project' && parsed.value.projectId && parsed.value.projectId !== project.id) {
        // A design-mismatch report may explicitly point at the correct saved
        // design; allow following that suggestion instead of dead-locking.
        if (parsed.value.projectId !== context.task?.progress?.suggestedProjectId) {
          return { ok: false, tool: name, errorCode: 'PROJECT_SWITCH_BLOCKED', error: 'Continue the project selected by this resume request.' };
        }
      }
    }

    const timeoutMs =
      tool.timeoutMs ||
      this.config?.safety?.toolExecutionTimeoutMs ||
      45000;

    // Give each tool invocation its own AbortController so timeouts actively
    // cancel long-running loops (e.g. collect_blocks) instead of leaving zombies.
    const toolAbortController = new AbortController();
    const invocationContext = liveContext(context.bot, this.config);
    const onGameChange = () => {
      if (!sameContext(invocationContext, liveContext(context.bot, this.config))) toolAbortController.abort();
    };
    context.bot?.on?.('game', onGameChange);
    const parentSignal = context.abortSignal || null;
    const onParentAbort = () => toolAbortController.abort();
    if (parentSignal) {
      if (parentSignal.aborted) toolAbortController.abort();
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    const toolContext = {
      ...context,
      abortSignal: toolAbortController.signal,
    };
    if (toolAbortController.signal.aborted) {
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
      return { ok: false, tool: name, errorCode: 'CANCELLED', error: 'Task was cancelled before tool execution.', elapsedMs: Date.now() - startTime };
    }

    const stopActiveControls = () => {
      if (!context.bot) return;
      stopPathfinder(context.bot);
      context.bot.pvp?.forceStop?.();
      context.bot.stopDigging?.();
    };
    let onAbort;
    let timedOut = false;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => {
        if (timedOut) return;
        try { stopActiveControls(); } catch (_err) { /* Best effort cleanup */ }
        const err = new Error(`Tool "${name}" cancelled.`);
        err.code = 'CANCELLED';
        reject(err);
      };
      toolAbortController.signal.addEventListener('abort', onAbort, { once: true });
      if (toolAbortController.signal.aborted) onAbort();
    });

    let timer = null;
    let execution = null;
    try {
      // Attach the cancellation race even when a tool throws synchronously.
      execution = Promise.resolve().then(() => {
        if (toolAbortController.signal.aborted) return { ok: false, errorCode: 'CANCELLED' };
        return tool.execute(validation.value, toolContext);
      });
      const result = await Promise.race([
        execution,
        cancelled,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            const err = new Error(`Tool "${name}" timed out after ${timeoutMs}ms.`);
            err.code = 'TOOL_TIMEOUT';
            reject(err);
            toolAbortController.abort();
            try {
              if (context.bot) {
                stopPathfinder(context.bot);
                if (typeof context.bot.stopDigging === 'function') {
                  context.bot.stopDigging();
                }
              }
            } catch (_err) {
              // Ignore cleanup failures during timeout
            }
          }, timeoutMs);
        }),
      ]);

      clearTimeout(timer);
      const elapsedMs = Date.now() - startTime;

      if (result && typeof result === 'object') {
        return {
          ok: result.ok !== false,
          tool: name,
          ...result,
          elapsedMs,
        };
      }

      return {
        ok: true,
        tool: name,
        result,
        elapsedMs,
      };
    } catch (err) {
      if (timer) clearTimeout(timer);
      toolAbortController.abort();
      const elapsedMs = Date.now() - startTime;
      const errorCode = err?.code || 'TOOL_EXECUTION_ERROR';

      const message = `Tool "${name}" failed (${errorCode}): ${err?.message || err}`;
      // tool-caller.js already logs a single blocked warning for task calls.
      if (context.backgroundSurvival || context.task || context.toolCallerReportsFailures) this.logger?.debug?.(message);
      else this.logger?.warn?.(message);

      return {
        ok: false,
        tool: name,
        errorCode,
        error: err?.message || String(err),
        elapsedMs,
      };
    } finally {
      context.bot?.removeListener?.('game', onGameChange);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
      toolAbortController.signal.removeEventListener('abort', onAbort);
      // Local background actions must drain before a new human task starts.
      // The normal cancellation race alone only stops waiting for the tool.
      if ((context.waitForToolSettlement || context.task?.progress?.modeHandoffPending || context.task?.progress?.directMovementHandoffPending) && toolAbortController.signal.aborted && execution) {
        await execution.catch(() => {});
      }
    }
  }
}

module.exports = {
  ToolRegistry,
};
