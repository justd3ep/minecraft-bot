'use strict';

const { stopPathfinder } = require('../bot/plugins');

const FATAL_API_CODES = new Set([
  'MISSING_API_KEY',
  'INVALID_API_KEY',
  'INSUFFICIENT_CREDITS',
  'BAD_REQUEST',
]);

/**
 * Classifies runtime failures and provides actionable recovery strategies
 * or immediate local emergency actions without looping indefinitely.
 */
class RecoveryEngine {
  constructor({ config, registry, logger } = {}) {
    this.config = config;
    this.registry = registry;
    this.logger = logger;
  }

  /**
   * Analyze a tool result or exception and produce a structured recovery plan.
   */
  analyzeFailure({ error, toolResults = [], retryCounts = {} }) {
    // 1. Check OpenRouter fatal errors
    if (error && FATAL_API_CODES.has(error.code)) {
      return {
        recoverable: false,
        action: 'abort',
        reason: error.message,
        hint: null,
      };
    }

    if (
      error &&
      (error.code === 'RATE_LIMITED' ||
        error.code === 'TIMEOUT' ||
        error.code === 'NETWORK_ERROR' ||
        error.code === 'PROVIDER_ERROR')
    ) {
      const count = (retryCounts[error.code] || 0) + 1;
      return {
        recoverable: count <= 3,
        action: count <= 3 ? 'backoff_retry' : 'abort',
        backoffMs: Math.min(15000, 2000 * count),
        errorCode: error.code,
        reason: error.message,
        hint: 'Transient AI API error; retrying after brief delay.',
      };
    }

    // 2. Inspect failed tool calls from the cycle
    const failedTools = toolResults.filter((t) => t.result && t.result.ok === false);
    if (failedTools.length === 0) {
      return {
        recoverable: true,
        action: 'continue',
        hint: null,
      };
    }

    const lastFail = failedTools[failedTools.length - 1];
    const code = lastFail.result.errorCode || 'UNKNOWN_ERROR';
    const nextRetry = (retryCounts[code] || 0) + 1;

    if (nextRetry > 4) {
      return {
        recoverable: false,
        action: 'abort',
        errorCode: code,
        reason: `Exceeded max recovery attempts for "${code}": ${lastFail.result.error}`,
      };
    }

    switch (code) {
      case 'INSUFFICIENT_TOOL_TIER':
        return {
          recoverable: true,
          action: 'replan',
          errorCode: code,
          hint: `${lastFail.result.error}. Use plan_crafting_dependencies and craft the required pickaxe tier (wood -> stone -> iron) before mining again.`,
        };

      case 'RESOURCE_NOT_FOUND':
      case 'BLOCK_NOT_FOUND':
        return {
          recoverable: true,
          action: 'replan',
          errorCode: code,
          hint: `${lastFail.result.error}. Use explore_area in a different direction or dig safely downward (staircase) if searching underground ores.`,
        };

      case 'INVENTORY_FULL':
        return {
          recoverable: true,
          action: 'replan',
          errorCode: code,
          hint: 'Inventory is full. Locate or craft a chest and call store_items for excess blocks before continuing.',
        };

      case 'CRAFTING_TABLE_REQUIRED':
        return {
          recoverable: true,
          action: 'replan',
          errorCode: code,
          hint: 'A crafting_table is required. Craft one from 4 planks (gather 1-2 logs if needed) and retry craft_item.',
        };

      case 'FURNACE_REQUIRED':
        return {
          recoverable: true,
          action: 'replan',
          errorCode: code,
          hint: 'A furnace is required. Collect 8 cobblestone, craft a furnace, and retry smelt_item.',
        };

      case 'MISSING_FUEL':
        return {
          recoverable: true,
          action: 'replan',
          errorCode: code,
          hint: 'Furnace fuel is missing. Mine coal_ore or collect logs/craft planks to use as fuel.',
        };

      case 'MISSING_BUILD_MATERIALS':
        return {
          recoverable: true,
          action: 'replan',
          errorCode: code,
          hint: `${lastFail.result.error}. Missing: ${JSON.stringify(lastFail.result.missingMaterials)}. Gather or craft missing materials, then call build_blueprint again.`,
        };

      case 'BOT_STUCK':
      case 'NO_PATH':
      case 'NAVIGATION_TIMEOUT':
        return {
          recoverable: true,
          action: 'unstuck_and_replan',
          errorCode: code,
          hint: `Navigation issue (${code}): ${lastFail.result.error}. Try moving to an intermediate waypoint or exploring around obstacles.`,
        };

      case 'RETREATED_LOW_HEALTH':
      case 'CRITICAL_HEALTH':
      case 'SURVIVAL_EMERGENCY':
        return {
          recoverable: true,
          action: 'emergency_survive',
          errorCode: code,
          hint: 'Bot health was critically low. Flee to safety and eat food to regenerate before continuing.',
        };

      case 'BREAK_NOT_PERMITTED':
      case 'COMBAT_NOT_PERMITTED':
      case 'DROP_NOT_PERMITTED':
        return {
          recoverable: true,
          action: 'replan',
          errorCode: code,
          hint: `Safety policy blocked action (${lastFail.result.error}). Choose a safe, permitted alternative.`,
        };

      default:
        return {
          recoverable: true,
          action: 'replan',
          errorCode: code,
          hint: `Previous tool "${lastFail.name}" failed (${code}): ${lastFail.result.error}. Adjust approach and continue.`,
        };
    }
  }

  /**
   * Perform immediate local physical recovery actions (unstuck / flee / eat)
   * without spending LLM tokens.
   */
  async executeLocalRecovery(action, { bot, memoryManager }) {
    if (!bot || !bot.entity) return;

    if (action === 'unstuck_and_replan') {
      try {
        stopPathfinder(bot);
        bot.setControlState('jump', true);
        bot.setControlState('back', true);
        await new Promise((r) => setTimeout(r, 400));
        bot.clearControlStates();
      } catch (_err) {
        // Best effort
      }
      return;
    }

    if (action === 'emergency_survive' && this.registry) {
      if (this.logger) {
        this.logger.warn('Running local emergency survival recovery (flee + eat_food)...');
      }
      await this.registry.executeTool('flee', { distance: 24, preferBase: true }, { bot, memoryManager });
      await this.registry.executeTool('eat_food', {}, { bot, memoryManager });
    }
  }
}

module.exports = {
  RecoveryEngine,
  FATAL_API_CODES,
};
