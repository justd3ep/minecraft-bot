'use strict';

const { stopPathfinder } = require('../bot/plugins');
const { redactSecrets } = require('../utils/logger');

function createSystemTools({ config, memoryManager, autoLearner, skillLoader, getTaskManager, getChatHandler }) {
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
      async execute({ message }, { bot }) {
        const clean = redactSecrets(String(message || ''), [config?.openrouter?.apiKey || ''])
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
      name: 'get_recent_chat',
      category: 'perception',
      description: 'Read recent Minecraft server chat, whispers, and system/TPA messages.',
      requiresBot: false,
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
          channel: {
            type: 'string',
            enum: ['all', 'chat', 'whisper', 'system'],
            default: 'all',
          },
        },
        additionalProperties: false,
      },
      async execute({ limit = 15, channel = 'all' }) {
        const ch = typeof getChatHandler === 'function' ? getChatHandler() : null;
        if (!ch || typeof ch.getRecentMessages !== 'function') {
          return { ok: true, count: 0, messages: [], pendingTpa: null };
        }
        const all = ch.getRecentMessages(50);
        const filtered =
          channel === 'all' ? all : all.filter((m) => m.channel === channel);
        const slice = filtered.slice(-limit);
        return {
          ok: true,
          count: slice.length,
          pendingTpa: ch.pendingTpa || null,
          messages: slice,
        };
      },
    },
    {
      name: 'teleport_action',
      category: 'system',
      description: 'Handle teleport or TPA requests safely: accept (/tpaccept), deny (/tpdeny), request tpa (/tpa <player>), tpahere (/tpahere <player>), or tp (/tp <player> with automatic /tpa fallback).',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['accept', 'deny', 'tpa', 'tpahere', 'tp'],
            description: 'Teleport action to perform.',
          },
          targetPlayer: {
            type: 'string',
            pattern: '^[A-Za-z0-9_]{1,16}$',
            description: 'Target Minecraft player username (required for tpa, tpahere, tp).',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute({ action, targetPlayer }, { bot }) {
        if (['tpa', 'tpahere', 'tp'].includes(action) && !targetPlayer) {
          return {
            ok: false,
            errorCode: 'MISSING_TARGET_PLAYER',
            error: `targetPlayer is required for teleport action "${action}".`,
          };
        }

        const ch = typeof getChatHandler === 'function' ? getChatHandler() : null;
        if (ch && typeof ch.executeTeleportAction === 'function') {
          return ch.executeTeleportAction({ action, targetPlayer, bot });
        }

        const cmd =
          action === 'accept'
            ? '/tpaccept'
            : action === 'deny'
              ? '/tpdeny'
              : `/${action} ${targetPlayer}`;
        bot.chat(cmd);
        return { ok: true, action, commandSent: cmd };
      },
    },
    {
      name: 'save_skill',
      category: 'system',
      description: 'Add or update a permanent gameplay rule inside a Markdown skill file in skills/ (e.g. mining-and-ores, combat-and-survival, armor-and-offhand, builder-generators, social-chat-and-tp, or a new skill name). Always use this when the user asks to add/edit something in skills or skill files.',
      requiresBot: false,
      parameters: {
        type: 'object',
        properties: {
          skillName: {
            type: 'string',
            description: 'Existing skill name (mining-and-ores, combat-and-survival, armor-and-offhand, builder-generators, social-chat-and-tp) or new skill slug.',
          },
          rule: {
            type: 'string',
            minLength: 3,
            maxLength: 400,
            description: 'Concise actionable rule/workflow to append into the skill Markdown file.',
          },
          triggers: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional trigger keywords when creating a new skill file.',
          },
        },
        required: ['skillName', 'rule'],
        additionalProperties: false,
      },
      async execute({ skillName, rule, triggers = [] }) {
        if (!skillLoader || typeof skillLoader.saveSkillRule !== 'function') {
          return {
            ok: false,
            errorCode: 'SKILL_LOADER_UNAVAILABLE',
            error: 'SkillLoader is not configured or disabled.',
          };
        }
        const saved = skillLoader.saveSkillRule({ skillName, rule, triggers });
        if (autoLearner) {
          autoLearner.recordLesson({
            category: 'notes',
            key: `skill ${saved.skillName} ${saved.rule.slice(0, 40)}`,
            text: `Skill [${saved.skillName}]: ${saved.rule}`,
            emitLearned: false,
          });
        }
        return {
          ok: true,
          ...saved,
          message: `Saved rule into ${saved.relativePath} and reloaded skills immediately.`,
        };
      },
    },
  ];
}

module.exports = {
  createSystemTools,
};
