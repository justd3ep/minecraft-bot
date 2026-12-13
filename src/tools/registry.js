'use strict';

const { compileSchema, parseToolArguments, validateWithSchema } = require('../utils/validation');

/**
 * Structured tool registry with JSON Schema validation, timeouts,
 * cancellation checks, and OpenAI/OpenRouter tool definition export.
 */
class ToolRegistry {
  constructor({ config, logger } = {}) {
    this.config = config;
    this.logger = logger;
    this.tools = new Map();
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
    const defs = Array.from(this.tools.values());
    const filtered = Array.isArray(categories) && categories.length > 0
      ? defs.filter((t) => categories.includes(t.category))
      : defs;

    return filtered.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  /**
   * Validate and execute a single tool call with timeout and structured error handling.
   */
  async executeTool(name, rawArgs, context = {}) {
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

    let timer = null;
    try {
      const result = await Promise.race([
        Promise.resolve(tool.execute(validation.value, context)),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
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
    }
  }
}

module.exports = {
  ToolRegistry,
};
