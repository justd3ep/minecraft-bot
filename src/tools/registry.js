'use strict';

const { compileSchema, parseToolArguments, validateWithSchema } = require('../utils/validation');
const { stopPathfinder } = require('../bot/plugins');
const { isNonSurvivalMode } = require('../utils/creative');

/**
 * Structured tool registry with JSON Schema validation, timeouts,
 * cancellation checks, and OpenAI/OpenRouter tool definition export.
 */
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
  toOpenAITools(categories = null) {
    const cacheKey = Array.isArray(categories) && categories.length > 0
      ? [...new Set(categories)].sort().join(',')
      : '__ALL__';
    if (this._openAIToolsCache.has(cacheKey)) {
      return this._openAIToolsCache.get(cacheKey);
    }

    const defs = Array.from(this.tools.values());
    const filtered = Array.isArray(categories) && categories.length > 0
      ? defs.filter((t) => categories.includes(t.category))
      : defs;

    const exported = filtered.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
    this._openAIToolsCache.set(cacheKey, exported);
    return exported;
  }

  /**
   * Validate and execute a single tool call with timeout and structured error handling.
   */
  async executeTool(name, rawArgs, context = {}) {
    if (!this.brain?.enabled) return this._executeTool(name, rawArgs, context);
    const token = this.brain._safe(() => this.brain.beginAction(name, rawArgs, context));
    let result;
    try {
      result = await this._executeTool(name, rawArgs, { ...context, _experienceParentId: token?.id });
    } catch (err) {
      this.brain._safe(() => this.brain.finishAction(token, { ok: false, errorCode: err.code || 'TOOL_EXCEPTION', error: err.message }, context));
      throw err;
    }
    const learning = this.brain._safe(() => this.brain.finishAction(token, result, context));
    return learning ? { ...result, learning } : result;
  }

  async _executeTool(name, rawArgs, context = {}) {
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
      ['mine_block', 'collect_blocks', 'excavate_pattern', 'place_block', 'edit_structure', 'build_blueprint', 'build_schematic', 'add_upper_floor'].includes(name)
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

    const validation = validateWithSchema(tool.parameters, parsed.value);
    if (!validation.valid) {
      return {
        ok: false,
        tool: name,
        errorCode: 'INVALID_ARGUMENTS',
        error: validation.message,
        validationErrors: validation.errors,
        elapsedMs: Date.now() - startTime,
      };
    }

    const timeoutMs =
      tool.timeoutMs ||
      this.config?.safety?.toolExecutionTimeoutMs ||
      45000;

    // Give each tool invocation its own AbortController so timeouts actively
    // cancel long-running loops (e.g. collect_blocks) instead of leaving zombies.
    const toolAbortController = new AbortController();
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
    try {
      const result = await Promise.race([
        Promise.resolve(tool.execute(validation.value, toolContext)),
        cancelled,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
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
            const err = new Error(`Tool "${name}" timed out after ${timeoutMs}ms.`);
            err.code = 'TOOL_TIMEOUT';
            reject(err);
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

      if (this.logger) {
        this.logger.warn(`Tool "${name}" failed (${errorCode}): ${err?.message || err}`);
      }

      return {
        ok: false,
        tool: name,
        errorCode,
        error: err?.message || String(err),
        elapsedMs,
      };
    } finally {
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
      toolAbortController.signal.removeEventListener('abort', onAbort);
    }
  }
}

module.exports = {
  ToolRegistry,
};
