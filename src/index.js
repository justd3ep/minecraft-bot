'use strict';

const { defaultConfig, validateConfig } = require('./utils/config');

async function createApplication(customConfig = null) {
  const config = customConfig || defaultConfig;
  if (config.team && config.team.role !== 'standalone') {
    return require('./team/runtime').createTeamApplication(config);
  }
  return createStandaloneApplication(config);
}

/** Assemble the independent bot only after role selection. */
async function createStandaloneApplication(config) {
  const { createLogger } = require('./utils/logger');
  const { MemoryManager } = require('./memory/memory-manager');
  const { AutoLearner } = require('./memory/auto-learner');
  const { ExperienceBrain } = require('./memory/experience-brain');
  const { createDefaultSmartBrain } = require('./brain/sbl-behaviours');
  const { SkillLoader } = require('./skills/skill-loader');
  const { BotConnectionManager } = require('./bot/connection');
  const { OpenRouterClient } = require('./ai/openrouter');
  const { ToolCaller } = require('./ai/tool-caller');
  const { Planner } = require('./ai/planner');
  const { createDefaultToolRegistry } = require('./tools');
  const { RecoveryEngine } = require('./planning/recovery');
  const { SurvivalManager } = require('./survival/survival-manager');
  const { SurvivalRoutine } = require('./survival/survival-routine');
  const { SurvivalStarter } = require('./survival/survival-starter');
  const { TaskExecutor } = require('./planning/executor');
  const { TaskManager } = require('./planning/task-manager');
  const { ChatHandler } = require('./chat/chat-handler');
  const { TerminalPrompt } = require('./cli/terminal-prompt');

  const logger = createLogger({
    logDir: config.logging.dir,
    level: config.logging.level,
    apiKeyHints: [config.openrouter.apiKey, config.nous?.apiKey].filter(Boolean),
  });

  const validation = validateConfig(config);
  for (const warn of validation.warnings) {
    logger.warn(warn);
  }
  if (!validation.valid) {
    for (const err of validation.errors) {
      logger.error(`Configuration error: ${err}`);
    }
    throw new Error(`Invalid configuration: ${validation.errors.join('; ')}`);
  }

  const activeProvider = config.ai?.llmProvider === 'nous' ? 'nous' : 'openrouter';
  const activeModel = activeProvider === 'nous' ? config.nous?.model : config.openrouter.model;
  const secondaryStatus = config.nous?.apiKey ? ` | 2nd API (nous): "${config.nous.model}"` : '';
  logger.info(
    `Loaded config -> Server: ${config.minecraft.host}:${config.minecraft.port} | Username: "${config.minecraft.username}" | Active LLM: ${activeProvider} ("${activeModel}")${secondaryStatus}`
  );

  const memoryManager = new MemoryManager(config.storage.sqliteDbPath, logger.childModule('memory'));
  const openrouter = new OpenRouterClient(config, {
    logger: logger.childModule('openrouter'),
    memoryManager,
  });
  const autoLearner = new AutoLearner(config.storage.learningsMdPath, {
    memoryManager,
    enabled: config.ai.autoLearnEnabled,
    llmReflectEnabled: config.ai.autoLearnLlmReflect && !(config.learning?.enabled && config.learning.localOnly),
    openrouter,
    logger: logger.childModule('auto-learn'),
  });
  const skillLoader = new SkillLoader(config.storage.skillsDir, {
    enabled: config.ai.skillsEnabled,
    logger: logger.childModule('skills'),
  });
  if (config.ai.skillsEnabled) {
    logger.info(`Loaded ${skillLoader.listSkills().length} skill file(s) from ${config.storage.skillsDir}`);
  }

  let taskManager = null;
  let chatHandler = null;
  const registry = createDefaultToolRegistry({
    config,
    logger: logger.childModule('tools'),
    memoryManager,
    autoLearner,
    getTaskManager: () => taskManager,
    getChatHandler: () => chatHandler,
  });
  const experienceBrain = new ExperienceBrain({
    memoryManager,
    config,
    logger: logger.childModule('experience-brain'),
    getTask: () => taskManager?.activeTask || null,
  });
  registry.brain = experienceBrain;
  memoryManager.experienceBrain = experienceBrain;
  autoLearner.syncVerifiedProcedures();
  if (experienceBrain.enabled) {
    logger.info('Experience brain enabled: SQLite + CPU Q-learning; diamonds +10, health loss -100/HP, death -10000.');
  }

  const toolCaller = new ToolCaller({
    openrouter,
    memoryManager,
    autoLearner,
    skillLoader,
    registry,
    config,
    logger: logger.childModule('tool-caller'),
  });

  const planner = new Planner({
    openrouter,
    toolCaller,
    memoryManager,
    autoLearner,
    skillLoader,
    config,
    logger: logger.childModule('planner'),
  });
  const preloadInfo = planner.preload();
  logger.info(
    `Preloaded instructions & tool schemas (prompt=${preloadInfo.systemPromptLength} chars, skills=${preloadInfo.skillsLoaded}, fastMode=${config.ai.fastMode !== false}).`
  );

  const recovery = new RecoveryEngine({
    config,
    registry,
    logger: logger.childModule('recovery'),
  });

  const survivalManager = new SurvivalManager({
    config,
    registry,
    memoryManager,
    autoLearner,
    logger: logger.childModule('survival'),
  });

  const smartBrain = createDefaultSmartBrain({
    config,
    logger: logger.childModule('smart-brain'),
    survivalManager,
    getTask: () => taskManager?.activeTask || null,
  });
  experienceBrain.setSmartBrain(smartBrain);
  if (smartBrain.enabled) {
    logger.info('SmartBrainLib enabled: priority CORE/SURVIVAL/DEFEND/WORK/IDLE brain loop, sensors, and expirable working memory.');
  }

  const connectionManager = new BotConnectionManager({
    config,
    logger: logger.childModule('connection'),
    memoryManager,
  });

  const executor = new TaskExecutor({
    planner,
    recovery,
    memoryManager,
    config,
    logger: logger.childModule('executor'),
    onUpdate: (task) => {
      if (taskManager) {
        taskManager.emit('task_progress', task);
        taskManager.emit('status_change', taskManager.getStatusSnapshot());
      }
    },
  });

  taskManager = new TaskManager({
    executor,
    memoryManager,
    connectionManager,
    config,
    logger: logger.childModule('tasks'),
  });
  survivalManager.taskManager = taskManager;
  const survivalRoutine = new SurvivalRoutine({ config, registry, survivalManager, taskManager, memoryManager,
    requests: () => openrouter.sessionUsage.requests, logger: logger.childModule('survival') });
  survivalManager.routine = survivalRoutine;
  taskManager.survivalRoutine = survivalRoutine;
  const survivalStarter = new SurvivalStarter({ config, taskManager, skillLoader, logger: logger.childModule('survival') });

  chatHandler = new ChatHandler({
    config,
    logger: logger.childModule('chat'),
    taskManager,
    registry,
    connectionManager,
    memoryManager,
    openrouter,
    autoLearner,
    experienceBrain,
  });
  chatHandler.bindTaskUpdates();

  const reflexExperiences = new Map();
  connectionManager.on('reflex_action', (event) => experienceBrain._safe(() => {
    const bot = connectionManager.getBot();
    if (event.phase === 'start') {
      reflexExperiences.set(event.id, experienceBrain.beginAction(event.tool, event.args, { bot }));
    } else {
      experienceBrain.finishAction(reflexExperiences.get(event.id), event.result, { bot });
      reflexExperiences.delete(event.id);
    }
  }));
  connectionManager.on('bot_ready', ({ bot, isReconnect }) => {
    experienceBrain.attachBot(bot);
    chatHandler.attachToBot(bot);
    survivalRoutine.attach(bot);
    // Only auto-resume interrupted tasks on mid-session server reconnects (not fresh npm start)
    if (isReconnect && config.minecraft.resumeTasksOnReconnect) {
      const resumed = taskManager.resumePersistedTasks({ includeManual: false });
      if (resumed.length > 0) {
        logger.info(`Reconnected! Resuming ${resumed.length} unfinished task(s).`);
      }
    }
    survivalStarter.attach(bot, { isReconnect });
  });

  connectionManager.on('disconnected', () => {
    survivalStarter.detach();
    survivalRoutine.detach();
    experienceBrain.detachBot();
    taskManager.pauseCurrentTask('Server connection lost; waiting to reconnect.', { resumeOnReconnect: true });
  });

  connectionManager.on('survival_emergency', async (survival) => {
    const bot = connectionManager.getBot();
    if (!bot || !bot.entity) return;
    await survivalManager.handleCriticalHealth(bot, survival).catch(err => logger.debug(`Survival response: ${err.message}`));
  });

  connectionManager.on('bot_hurt', async ({ attacker, health }) => {
    const bot = connectionManager.getBot();
    if (!bot || !bot.entity) return;
    const response = survivalManager.handleAttacked(bot, { attacker });
    if (smartBrain?.enabled && smartBrain.bot === bot) {
      smartBrain.notifyHurt({ attacker, health });
    }
    await response.catch(err => logger.debug(`Damage response: ${err.message}`));
  });

  connectionManager.on('bot_death', ({ position }) => {
    const bot = connectionManager.getBot?.();
    autoLearner.observeSurvivalEvent({
      type: 'bot_death',
      position,
      gameMode: bot?.game?.gameMode,
      dimension: bot?.game?.dimension,
    });
  });

  taskManager.on('task_completed', (task) => {
    const reflection = autoLearner.observeTaskCompletion(task);
    experienceBrain._safe(() => experienceBrain.recordTaskOutcome(task));
    autoLearner.syncVerifiedProcedures();
    Promise.resolve(reflection).catch((err) => {
      logger.debug(`Post-task learning error: ${err.message}`);
    });
  });

  taskManager.on('task_failed', (task) => {
    autoLearner.observeTaskFailure(task);
    experienceBrain._safe(() => experienceBrain.recordTaskOutcome(task));
    autoLearner.syncVerifiedProcedures();
  });

  taskManager.on('task_cancelled', (task) => {
    experienceBrain._safe(() => experienceBrain.recordTaskOutcome(task));
  });

  const args = process.argv.slice(2);
  let terminalPrompt = null;
  const terminalEnabled =
    (config.cli?.terminalPrompt !== false || args.includes('--cli')) &&
    !args.includes('--no-cli') &&
    process.env.NODE_ENV !== 'test';

  let appInstance = null;
  appInstance = {
    config,
    logger,
    memoryManager,
    openrouter,
    autoLearner,
    experienceBrain,
    skillLoader,
    registry,
    planner,
    recovery,
    taskManager,
    survivalRoutine,
    survivalStarter,
    connectionManager,
    chatHandler,
    terminalPrompt: null,
    async start() {
      if (terminalEnabled) {
        terminalPrompt = new TerminalPrompt({
          config,
          connectionManager,
          taskManager,
          chatHandler,
          openrouter,
          memoryManager,
          autoLearner,
          experienceBrain,
          skillLoader,
          onExit: async () => {
            await appInstance.shutdown();
            process.exit(0);
          },
        });
        appInstance.terminalPrompt = terminalPrompt;
        terminalPrompt.start();
      }

      if (config.ai?.preloadWarmup !== false) {
        openrouter.warmup().catch(() => {});
      }

      try {
        await connectionManager.connect();
      } catch (err) {
        logger.warn(`Initial Minecraft connection failed (${err.message}). Reconnect backoff active.`);
      }
    },
    async shutdown() {
      logger.info('Shutting down Minecraft AI agent...');
      survivalStarter.detach();
      if (terminalPrompt) {
        terminalPrompt.stop();
      }
      taskManager.cancelAllTasks('Application shutting down');
      survivalRoutine.detach();
      await survivalRoutine.running;
      experienceBrain.close();
      connectionManager.disconnect();
      memoryManager.close();
    },
  };

  return appInstance;
}

if (require.main === module) {
  let appRef = null;
  createApplication()
    .then(async (app) => {
      appRef = app;
      await app.start();
    })
    .catch((err) => {
      console.error('Fatal startup error:', err.message);
      process.exit(1);
    });

  const handleSignal = async (signal) => {
    if (appRef) {
      await appRef.shutdown();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
}

module.exports = {
  createApplication,
};
