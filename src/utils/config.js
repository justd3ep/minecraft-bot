'use strict';

const path = require('path');
const dotenv = require('dotenv');
const { buildTeamConfig, validateTeamConfig } = require('../team/config');

/**
 * Load environment variables from .env in project root without throwing if missing.
 */
function loadEnv(envPath) {
  const resolved = envPath || process.env.BOT_ENV_FILE || path.resolve(process.cwd(), '.env');
  const result = dotenv.config({ path: resolved });
  if (result.error && (envPath || process.env.BOT_ENV_FILE)) throw new Error('Cannot read the explicitly selected BOT_ENV_FILE; startup stopped.');
}

function parseBool(value, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  return defaultValue;
}

function parseNumber(value, defaultValue, { min = -Infinity, max = Infinity } = {}) {
  if (value === undefined || value === null || value === '') return defaultValue;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(max, Math.max(min, parsed));
}

function parseList(value, defaultList = []) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return [...defaultList];
  }
  return String(value)
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Build a fresh validated configuration snapshot from process.env + optional overrides.
 */
function buildConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };

  const botUsername = String(env.MC_USERNAME || 'AI_Bot').trim() || 'AI_Bot';
  const chatPrefix = String(env.BOT_CHAT_PREFIX || `@${botUsername}`).trim();

  let rawHost = String(env.MC_HOST || 'localhost').trim();
  let extractedPort = null;
  const hostPortMatch = rawHost.match(/^([^:\s]+):(\d{1,5})$/);
  if (hostPortMatch) {
    rawHost = hostPortMatch[1];
    extractedPort = Number(hostPortMatch[2]);
  }
  const explicitPort = env.MC_PORT !== undefined && String(env.MC_PORT).trim() !== ''
    ? env.MC_PORT
    : extractedPort;
  const port = parseNumber(explicitPort, 25565, { min: 1, max: 65535 });
  // Bind a temporary direct endpoint to a single world identity. Other profiles
  // still use their own address when they share this environment file.
  const [directFor, directAddress] = String(env.MC_DIRECT_ROUTE || '').split('=').map(part => part.trim());
  const direct = directFor.toLowerCase() === `${rawHost.toLowerCase()}:${port}`
    ? /^([a-z0-9.-]+):(\d{1,5})$/i.exec(directAddress || '') : null;
  const directPort = Number(direct?.[2]);

  const config = {
    team: buildTeamConfig(env),
    minecraft: {
      host: rawHost,
      port,
      ...(direct && directPort >= 1 && directPort <= 65535 ? { directEndpoint: { host: direct[1], port: directPort } } : {}),
      username: botUsername,
      version: env.MC_VERSION && String(env.MC_VERSION).trim() !== ''
        ? String(env.MC_VERSION).trim()
        : false, // false tells mineflayer to auto-negotiate server version
      auth: 'offline', // Enforced offline/cracked mode for Aternos (no Microsoft auth)
      connectTimeoutMs: parseNumber(env.MC_CONNECT_TIMEOUT_MS, 30000, { min: 3000 }),
      reconnectInitialDelayMs: parseNumber(env.MC_RECONNECT_INITIAL_DELAY_MS, 5000, { min: 1000 }),
      reconnectMaxDelayMs: parseNumber(env.MC_RECONNECT_MAX_DELAY_MS, 120000, { min: 5000 }),
      reconnectMaxAttempts: parseNumber(env.MC_RECONNECT_MAX_ATTEMPTS, 12, { min: 0, max: 100 }),
      resumeTasksOnReconnect: parseBool(env.MC_RESUME_TASKS_ON_RECONNECT, true),
    },
    openrouter: {
      apiKey: String(env.OPENROUTER_API_KEY || '').trim(),
      model: Object.prototype.hasOwnProperty.call(env, 'OPENROUTER_MODEL')
        ? String(env.OPENROUTER_MODEL || '').trim()
        : 'openai/gpt-4o-mini',
      baseUrl: String(env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
      timeoutMs: parseNumber(env.OPENROUTER_TIMEOUT_MS, 90000, { min: 5000, max: 180000 }),
      maxTokens: parseNumber(env.OPENROUTER_MAX_TOKENS, 1500, { min: 128, max: 16384 }),
      temperature: parseNumber(env.OPENROUTER_TEMPERATURE, 0.2, { min: 0, max: 2 }),
      reasoningEffort: ['default', 'minimal', 'low', 'medium', 'high'].includes(String(env.OPENROUTER_REASONING_EFFORT || 'low').trim())
        ? String(env.OPENROUTER_REASONING_EFFORT || 'low').trim() : 'low',
      maxRetries: parseNumber(env.OPENROUTER_MAX_RETRIES, 3, { min: 0, max: 10 }),
      requestsPerMinuteLimit: parseNumber(
        env.OPENROUTER_REQUESTS_PER_MINUTE_LIMIT,
        parseNumber(env.AI_REQUESTS_PER_MINUTE_LIMIT, 20, { min: 1, max: 120 }),
        { min: 1, max: 120 }
      ),
      minRequestIntervalMs: parseNumber(env.OPENROUTER_MIN_REQUEST_INTERVAL_MS, 0, { min: 0, max: 60000 }),
      appName: String(env.OPENROUTER_APP_NAME || 'Minecraft-AI-Player').trim(),
      siteUrl: String(env.OPENROUTER_SITE_URL || 'http://localhost:3001').trim(),
    },
    nous: {
      apiKey: String(env.NOUS_API_KEY || '').trim(),
      model: Object.prototype.hasOwnProperty.call(env, 'NOUS_MODEL')
        ? String(env.NOUS_MODEL || '').trim()
        : 'upstage/solar-mini-4-5:free',
      baseUrl: String(env.NOUS_BASE_URL || 'https://inference-api.nousresearch.com/v1').replace(/\/+$/, ''),
      timeoutMs: parseNumber(
        env.NOUS_TIMEOUT_MS,
        parseNumber(env.OPENROUTER_TIMEOUT_MS, 90000, { min: 5000, max: 180000 }),
        { min: 5000, max: 180000 }
      ),
      maxTokens: parseNumber(
        env.NOUS_MAX_TOKENS,
        parseNumber(env.OPENROUTER_MAX_TOKENS, 1500, { min: 128, max: 16384 }),
        { min: 128, max: 16384 }
      ),
      temperature: parseNumber(
        env.NOUS_TEMPERATURE,
        parseNumber(env.OPENROUTER_TEMPERATURE, 0.2, { min: 0, max: 2 }),
        { min: 0, max: 2 }
      ),
      maxRetries: parseNumber(
        env.NOUS_MAX_RETRIES,
        parseNumber(env.OPENROUTER_MAX_RETRIES, 3, { min: 0, max: 10 }),
        { min: 0, max: 10 }
      ),
      requestsPerMinuteLimit: parseNumber(env.NOUS_REQUESTS_PER_MINUTE_LIMIT, 14, { min: 1, max: 19 }),
      minRequestIntervalMs: parseNumber(env.NOUS_MIN_REQUEST_INTERVAL_MS, 4000, { min: 0, max: 60000 }),
    },
    ai: {
      llmProvider: String(env.LLM_PROVIDER || 'openrouter').trim().toLowerCase() === 'nous'
        ? 'nous'
        : 'openrouter',
      llmFallbackEnabled: parseBool(env.LLM_FALLBACK_ENABLED, false),
      maxToolCallsPerCycle: parseNumber(env.AI_MAX_TOOL_CALLS_PER_CYCLE, 10, { min: 1, max: 30 }),
      maxStepsPerTask: parseNumber(env.AI_MAX_STEPS_PER_TASK, 25, { min: 1, max: 100 }),
      maxRequestsPerTask: parseNumber(env.AI_MAX_REQUESTS_PER_TASK, 40, { min: 1, max: 200 }),
      maxDecisionTokens: parseNumber(env.AI_MAX_DECISION_TOKENS, 4096, { min: 128, max: 16384 }),
      maxOutputRecoveries: parseNumber(env.AI_MAX_OUTPUT_RECOVERIES, 2, { min: 0, max: 4 }),
      maxObservationCalls: parseNumber(env.AI_MAX_OBSERVATION_CALLS, 6, { min: 3, max: 30 }),
      noProgressTimeoutMs: parseNumber(env.AI_NO_PROGRESS_TIMEOUT_MS, 60000, { min: 15000, max: 300000 }),
      decisionIntervalMs: parseNumber(env.AI_DECISION_INTERVAL_MS, 300, { min: 0, max: 60000 }),
      contextHistoryLimit: parseNumber(env.AI_CONTEXT_HISTORY_LIMIT, 24, { min: 4, max: 100 }),
      requestsPerMinuteLimit: parseNumber(env.AI_REQUESTS_PER_MINUTE_LIMIT, 20, { min: 1, max: 120 }),
      llmDecompose: parseBool(env.AI_LLM_DECOMPOSE, false),
      maxLocalProjectBatches: parseNumber(env.AI_MAX_LOCAL_PROJECT_BATCHES, 64, { min: 1, max: 256 }),
      fastMode: parseBool(env.AI_FAST_MODE, true),
      preloadWarmup: parseBool(env.AI_PRELOAD_WARMUP, true),
      localThoughtCache: parseBool(env.AI_LOCAL_THOUGHT_CACHE, true),
      localFastThoughts: parseBool(env.AI_LOCAL_FAST_THOUGHTS, true),
      promptCacheEnabled: parseBool(env.AI_PROMPT_CACHE, true),
      enablePromptCache: parseBool(env.AI_PROMPT_CACHE, true),
      scopeToolsByIntent: parseBool(env.AI_SCOPE_TOOLS_BY_INTENT, true),
      autoLearnEnabled: parseBool(env.AUTO_LEARN_ENABLED, true),
      autoLearnLlmReflect: parseBool(env.AUTO_LEARN_LLM_REFLECT, true),
      skillsEnabled: parseBool(env.SKILLS_ENABLED, true),
      autoRerunOnError: parseBool(env.TASK_AUTO_RERUN_ON_ERROR, true),
      maxAutoReruns: parseNumber(env.TASK_MAX_AUTO_RERUNS, 2, { min: 0, max: 10 }),
      rerunDelayMs: parseNumber(env.TASK_RERUN_DELAY_MS, 3000, { min: 500, max: 30000 }),
    },
    chat: {
      authorizedPlayers: parseList(env.AUTHORIZED_PLAYERS, []),
      allowAllPlayers: parseBool(env.ALLOW_ALL_PLAYERS, false),
      prefix: chatPrefix,
      announceTasks: parseBool(env.CHAT_ANNOUNCE_TASKS, false),
      cooldownMs: parseNumber(env.CHAT_COOLDOWN_MS, 1500, { min: 0, max: 30000 }),
      maxMessageLength: parseNumber(env.CHAT_MAX_MESSAGE_LENGTH, 180, { min: 40, max: 256 }),
      conversationEnabled: parseBool(env.CHAT_CONVERSATION_ENABLED, true),
      publicConversation: parseBool(env.CHAT_PUBLIC_CONVERSATION, false),
      allowAutonomousChat: parseBool(env.CHAT_ALLOW_AUTONOMOUS_CHAT, true),
      autoAcceptTpa: parseBool(env.CHAT_AUTO_ACCEPT_TPA, true),
      aliases: parseList(env.CHAT_ALIASES, []),
      mentionAnywhere: parseBool(env.CHAT_MENTION_ANYWHERE, true),
      followUpWindowMs: parseNumber(env.CHAT_FOLLOWUP_WINDOW_MS, 45000, { min: 0, max: 300000 }),
      replyCooldownMs: parseNumber(env.CHAT_REPLY_COOLDOWN_MS, 2500, { min: 0, max: 60000 }),
      replyMaxTokens: parseNumber(env.CHAT_REPLY_MAX_TOKENS, 500, { min: 64, max: 2048 }),
      replyTemperature: parseNumber(env.CHAT_REPLY_TEMPERATURE, 0.65, { min: 0, max: 1.5 }),
      conversationHistoryTurns: parseNumber(env.CHAT_CONVERSATION_TURNS, 10, { min: 2, max: 30 }),
    },
    safety: {
      maxNavigationDistance: parseNumber(env.MAX_NAVIGATION_DISTANCE, 250, { min: 10, max: 2000 }),
      maxMiningDurationMs: parseNumber(env.MAX_MINING_DURATION_MS, 90000, { min: 5000, max: 600000 }),
      maxBuildBlocks: parseNumber(env.MAX_BUILD_BLOCKS, 4000, { min: 1, max: 10000 }),
      projectBatchPlacements: parseNumber(env.PROJECT_BATCH_PLACEMENTS, 512, { min: 1, max: 2048 }),
      maxClearVolume: parseNumber(env.MAX_CLEAR_VOLUME, 32768, { min: 1, max: 131072 }),
      creativeClearBatchDurationMs: parseNumber(env.CREATIVE_CLEAR_BATCH_DURATION_MS, 120000, { min: 1000, max: 150000 }),
      editBatchDurationMs: parseNumber(env.EDIT_BATCH_DURATION_MS, 120000, { min: 1000, max: 150000 }),
      creativeActionDelayMs: parseNumber(env.CREATIVE_ACTION_DELAY_MS, 25, { min: 0, max: 500 }),
      buildPlacementDelayMs: parseNumber(env.BUILD_PLACEMENT_DELAY_MS, 50, { min: 0, max: 2000 }),
      buildBatchDurationMs: parseNumber(env.BUILD_BATCH_DURATION_MS, 150000, { min: 1000, max: 150000 }),
      toolExecutionTimeoutMs: parseNumber(env.TOOL_EXECUTION_TIMEOUT_MS, 45000, { min: 2000, max: 300000 }),
      allowBlockBreaking: parseBool(env.ALLOW_BLOCK_BREAKING, true),
      allowPlayerStructureBreaking: parseBool(env.ALLOW_PLAYER_STRUCTURE_BREAKING, false),
      allowPvp: parseBool(env.ALLOW_PVP, false),
      allowHostileCombat: parseBool(env.ALLOW_HOSTILE_COMBAT, true),
      allowDropItems: parseBool(env.ALLOW_DROP_ITEMS, false),
      lowHealthThreshold: parseNumber(env.LOW_HEALTH_THRESHOLD, 8, { min: 1, max: 19 }),
      criticalHealthThreshold: parseNumber(env.CRITICAL_HEALTH_THRESHOLD, 5, { min: 1, max: 18 }),
      lowFoodThreshold: parseNumber(env.LOW_FOOD_THRESHOLD, 14, { min: 1, max: 19 }),
      autoEatEnabled: parseBool(env.AUTO_EAT_ENABLED, true),
      autoDefendEnabled: parseBool(env.AUTO_DEFEND_ENABLED, true),
      allowFoodHunting: parseBool(env.ALLOW_FOOD_HUNTING, true),
      survivalBootstrapEnabled: parseBool(env.SURVIVAL_BOOTSTRAP_ENABLED, true),
      survivalAutoStartEnabled: parseBool(env.SURVIVAL_AUTO_START_ENABLED, true),
      survivalLocalProgressionEnabled: parseBool(env.SURVIVAL_LOCAL_PROGRESSION_ENABLED, true),
      survivalVillageStartEnabled: parseBool(env.SURVIVAL_VILLAGE_START_ENABLED, true),
      survivalVillageSearchRadius: parseNumber(env.SURVIVAL_VILLAGE_SEARCH_RADIUS, 384, { min: 32, max: 640 }),
      survivalFoodReserve: parseNumber(env.SURVIVAL_FOOD_RESERVE, 24, { min: 8, max: 128 }),
      survivalCookedFoodReserve: parseNumber(env.SURVIVAL_COOKED_FOOD_RESERVE, 20, { min: 2, max: 64 }),
      survivalSearchRadius: parseNumber(env.SURVIVAL_SEARCH_RADIUS, 128, { min: 8, max: 256 }),
      survivalExploreRadius: parseNumber(env.SURVIVAL_EXPLORE_RADIUS, 512, { min: 8, max: 1024 }),
      survivalRoamEnabled: parseBool(env.SURVIVAL_ROAM_ENABLED, true),
      hostileDetectionRadius: parseNumber(env.HOSTILE_DETECTION_RADIUS, 32, { min: 16, max: 64 }),
      protectedItems: parseList(env.PROTECTED_ITEMS, [
        'diamond',
        'diamond_pickaxe',
        'diamond_sword',
        'iron_pickaxe',
        'iron_sword',
        'crafting_table',
        'furnace',
        'torch',
        'shield',
        'cooked_beef',
        'bread',
      ]),
    },
    learning: {
      enabled: parseBool(env.EXPERIENCE_BRAIN_ENABLED, true),
      smartBrainEnabled: parseBool(env.SMART_BRAIN_ENABLED, true),
      voyagerEnabled: parseBool(env.VOYAGER_LEARNING_ENABLED, true),
      voyagerCriticRetryEnabled: parseBool(env.VOYAGER_CRITIC_RETRY, true),
      writeSkills: parseBool(env.BRAIN_WRITE_SKILLS, true),
      dailyJournalEnabled: parseBool(env.BRAIN_DAILY_JOURNAL, true),
      localOnly: parseBool(env.BRAIN_LOCAL_ONLY, true),
    },
    storage: {
      sqliteDbPath: path.resolve(process.cwd(), String(env.SQLITE_DB_PATH || './data/memory.db')),
      learningsMdPath: path.resolve(process.cwd(), String(env.LEARNINGS_MD_PATH || './data/learnings.md')),
      skillsDir: path.resolve(process.cwd(), String(env.SKILLS_DIR || './skills')),
      brainSkillsDir: path.resolve(process.cwd(), String(env.BRAIN_SKILLS_DIR || './data/brain-skills')),
      dailyJournalDir: path.resolve(process.cwd(), String(env.BRAIN_JOURNAL_DIR ||
        path.join(path.dirname(path.resolve(process.cwd(), String(env.BRAIN_SKILLS_DIR || './data/brain-skills'))), 'journals'))),
      voyagerSkillsDir: path.resolve(
        process.cwd(),
        String(
          env.VOYAGER_SKILLS_DIR ||
            path.join(path.dirname(path.resolve(process.cwd(), String(env.BRAIN_SKILLS_DIR || './data/brain-skills'))), 'voyager-skills')
        )
      ),
    },
    logging: {
      level: String(env.LOG_LEVEL || 'info').trim().toLowerCase(),
      dir: path.resolve(process.cwd(), String(env.LOG_DIR || './logs')),
    },
    cli: {
      terminalPrompt: parseBool(env.TERMINAL_PROMPT, true),
    },
  };

  return config;
}

/**
 * Return a sanitized copy of config safe to send to logs or chat.
 */
function getPublicConfig(config) {
  return {
    minecraft: { ...config.minecraft },
    openrouter: {
      hasApiKey: Boolean(config.openrouter.apiKey),
      model: config.openrouter.model,
      baseUrl: config.openrouter.baseUrl,
      timeoutMs: config.openrouter.timeoutMs,
      maxTokens: config.openrouter.maxTokens,
      temperature: config.openrouter.temperature,
      reasoningEffort: config.openrouter.reasoningEffort,
      maxRetries: config.openrouter.maxRetries,
      requestsPerMinuteLimit: config.openrouter.requestsPerMinuteLimit,
      minRequestIntervalMs: config.openrouter.minRequestIntervalMs,
    },
    nous: config.nous
      ? {
          hasApiKey: Boolean(config.nous.apiKey),
          model: config.nous.model,
          baseUrl: config.nous.baseUrl,
          timeoutMs: config.nous.timeoutMs,
          maxTokens: config.nous.maxTokens,
          temperature: config.nous.temperature,
          maxRetries: config.nous.maxRetries,
          requestsPerMinuteLimit: config.nous.requestsPerMinuteLimit,
          minRequestIntervalMs: config.nous.minRequestIntervalMs,
        }
      : null,
    ai: { ...config.ai },
    learning: { ...config.learning },
    chat: { ...config.chat },
    safety: { ...config.safety },
  };
}

/**
 * Validate required runtime settings and return warnings/errors without crashing tests.
 */
function validateConfig(config) {
  const errors = config.team ? validateTeamConfig(config.team) : [];
  const warnings = [];

  // Team roles never create the standalone LLM/task/survival runtime. Stage 1
  // only enrolls workers; no Minecraft login or copied task restoration occurs.
  if (config.team && config.team.role !== 'standalone') {
    if (!config.minecraft.host) errors.push('MC_HOST must be configured.');
    if (config.minecraft.auth !== 'offline') errors.push('Team mode currently requires offline Minecraft authentication.');
    if (config.team.role === 'worker' && config.team.usernameMode === 'manual' && !/^[A-Za-z0-9_]{1,16}$/.test(config.minecraft.username)) errors.push('Manual worker MC_USERNAME is invalid.');
    if (config.team.role === 'boss' && config.team.executionEnabled && !config.minecraft.version) errors.push('Set MC_VERSION explicitly before enabling team execution.');
    return { valid: errors.length === 0, errors, warnings };
  }

  if (!config.minecraft.host) {
    errors.push('MC_HOST must be configured.');
  }
  if (!config.minecraft.username || config.minecraft.username.length > 16) {
    errors.push('MC_USERNAME must be between 1 and 16 characters.');
  }
  if (config.minecraft.auth !== 'offline') {
    errors.push('MC_AUTH must remain "offline" for Aternos cracked servers.');
  }
  const activeProvider = config.ai?.llmProvider === 'nous' ? 'nous' : 'openrouter';
  if (activeProvider === 'nous') {
    if (!config.nous?.apiKey) {
      warnings.push('NOUS_API_KEY is empty. LLM planning calls will fail until configured in .env.');
    }
    if (!config.nous?.model) {
      errors.push('NOUS_MODEL must be specified when LLM_PROVIDER=nous.');
    }
  } else {
    if (!config.openrouter.apiKey) {
      warnings.push('OPENROUTER_API_KEY is empty. LLM planning calls will fail until configured in .env.');
    }
    if (!config.openrouter.model) {
      errors.push('OPENROUTER_MODEL must be specified.');
    }
  }
  if (config.chat.authorizedPlayers.length === 0 && !config.chat.allowAllPlayers) {
    warnings.push(
      'AUTHORIZED_PLAYERS is empty and ALLOW_ALL_PLAYERS=false. No in-game player can command the bot via chat until authorized.'
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

loadEnv();
const defaultConfig = buildConfig();

module.exports = {
  loadEnv,
  buildConfig,
  getPublicConfig,
  validateConfig,
  defaultConfig,
};
