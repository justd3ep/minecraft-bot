'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { ToolRegistry } = require('../src/tools/registry');
const { ToolCaller } = require('../src/ai/tool-caller');
const { Planner } = require('../src/ai/planner');
const { RecoveryEngine } = require('../src/planning/recovery');
const { TaskExecutor } = require('../src/planning/executor');
const { TaskManager } = require('../src/planning/task-manager');
const { ChatHandler } = require('../src/chat/chat-handler');
const { BotConnectionManager } = require('../src/bot/connection');

test('RecoveryEngine recommends crafting pickaxe on INSUFFICIENT_TOOL_TIER and aborts on fatal API errors', () => {
  const recovery = new RecoveryEngine({ config: buildConfig() });

  const toolTierRec = recovery.analyzeFailure({
    toolResults: [{ name: 'collect_blocks', result: { ok: false, errorCode: 'INSUFFICIENT_TOOL_TIER', error: 'Need stone_pickaxe' } }],
    retryCounts: {},
  });
  assert.equal(toolTierRec.recoverable, true);
  assert.equal(toolTierRec.action, 'replan');
  assert.match(toolTierRec.hint, /pickaxe/i);

  const fatalRec = recovery.analyzeFailure({
    error: { code: 'INSUFFICIENT_CREDITS', message: 'Out of credits' },
  });
  assert.equal(fatalRec.recoverable, false);
  assert.equal(fatalRec.action, 'abort');
});

test('End-to-end simulated objective: "Collect 16 oak logs and return to the starting location."', async () => {
  const cfg = buildConfig({
    AI_DECISION_INTERVAL_MS: '10',
    AI_MAX_STEPS_PER_TASK: '8',
    AI_LLM_DECOMPOSE: 'true',
    OPENROUTER_API_KEY: 'test-key',
  });
  const mem = new MemoryManager(':memory:');
  mem.saveLocation({ name: 'base', category: 'base', x: 0, y: 64, z: 0 });

  // Simulated Mineflayer bot state
  const inventoryItems = [];
  const fakeBot = new EventEmitter();
  fakeBot.username = 'AI_Bot';
  fakeBot.version = '1.20.4';
  fakeBot.health = 20;
  fakeBot.food = 20;
  fakeBot.game = { dimension: 'overworld', gameMode: 'survival' };
  fakeBot.entity = { position: new Vec3(0, 64, 0) };
  fakeBot.inventory = {
    slots: new Array(46).fill(null),
    items: () => inventoryItems,
  };
  fakeBot.pathfinder = { stop: () => {}, isMoving: () => false };
  fakeBot.clearControlStates = () => {};

  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany([
    {
      name: 'collect_blocks',
      category: 'mining',
      parameters: {
        type: 'object',
        properties: { blockType: { type: 'string' }, count: { type: 'integer' } },
        required: ['blockType', 'count'],
      },
      async execute({ blockType, count }) {
        fakeBot.entity.position = new Vec3(24, 64, 12);
        inventoryItems.push({ name: blockType, displayName: 'Oak Log', count, slot: 9 });
        return { ok: true, blockType, minedCount: count, totalInInventory: count };
      },
    },
    {
      name: 'return_to_base',
      category: 'movement',
      parameters: { type: 'object', properties: {} },
      async execute() {
        const base = mem.getBaseLocation();
        fakeBot.entity.position = new Vec3(base.x, base.y, base.z);
        return { ok: true, arrivedAt: { x: base.x, y: base.y, z: base.z } };
      },
    },
  ]);

  // Simulated OpenRouter sequence: 1) decompose, 2) collect 16 oak_log, 3) return_to_base, 4) final summary
  let llmStep = 0;
  const fakeOpenRouter = {
    async chatCompletion() {
      llmStep += 1;
      if (llmStep === 1) {
        return {
          content: JSON.stringify({
            steps: [
              { title: 'Collect 16 oak logs', type: 'gather' },
              { title: 'Return to starting location', type: 'move' },
            ],
          }),
          toolCalls: [],
          rawAssistantMessage: { role: 'assistant', content: '{}' },
        };
      }
      if (llmStep === 2) {
        return {
          content: '',
          toolCalls: [{ id: 'tc_1', name: 'collect_blocks', arguments: { blockType: 'oak_log', count: 16 } }],
          rawAssistantMessage: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'collect_blocks', arguments: '{"blockType":"oak_log","count":16}' } }],
          },
        };
      }
      if (llmStep === 3) {
        return {
          content: '',
          toolCalls: [{ id: 'tc_2', name: 'return_to_base', arguments: {} }],
          rawAssistantMessage: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'tc_2', type: 'function', function: { name: 'return_to_base', arguments: '{}' } }],
          },
        };
      }
      return {
        content: 'Collected 16 oak logs and returned safely to starting location (0, 64, 0).',
        toolCalls: [],
        rawAssistantMessage: { role: 'assistant', content: 'Collected 16 oak logs and returned safely to starting location (0, 64, 0).' },
      };
    },
  };

  const toolCaller = new ToolCaller({ openrouter: fakeOpenRouter, registry, config: cfg });
  const planner = new Planner({ openrouter: fakeOpenRouter, toolCaller, memoryManager: mem, config: cfg });
  const recovery = new RecoveryEngine({ config: cfg, registry });
  const executor = new TaskExecutor({ planner, recovery, memoryManager: mem, config: cfg });
  const connectionManager = { getBot: () => fakeBot };
  const taskManager = new TaskManager({ executor, memoryManager: mem, connectionManager, config: cfg });

  const donePromise = new Promise((resolve) => {
    taskManager.once('task_completed', resolve);
  });

  taskManager.enqueueTask({
    instruction: 'Collect 16 oak logs and return to the starting location.',
    requestedBy: 'Steve',
  });

  const finished = await donePromise;
  assert.equal(finished.status, 'completed');
  assert.equal(inventoryItems[0].count, 16);
  assert.equal(fakeBot.entity.position.x, 0);
  assert.equal(fakeBot.entity.position.z, 0);
  mem.close();
});

test('TaskManager auto-reruns failed tasks up to maxAutoReruns and supports rerunLastTask()', async () => {
  const cfg = buildConfig({
    TASK_AUTO_RERUN_ON_ERROR: 'true',
    TASK_MAX_AUTO_RERUNS: '1',
    TASK_RERUN_DELAY_MS: '50',
  });
  const mem = new MemoryManager(':memory:');
  let attempts = 0;

  const fakeExecutor = {
    async executeTask(task) {
      attempts += 1;
      if (attempts === 1) {
        task.status = 'failed';
        task.errorCode = 'PROVIDER_ERROR';
        task.errorMessage = 'Transient provider glitch';
      } else {
        task.status = 'completed';
        task.resultSummary = 'Succeeded on rerun';
      }
      mem.saveTask(task);
      return task;
    },
  };

  const tm = new TaskManager({
    executor: fakeExecutor,
    memoryManager: mem,
    connectionManager: { getBot: () => ({ entity: { position: new Vec3(0, 64, 0) } }) },
    config: cfg,
  });

  const completedPromise = new Promise((resolve) => {
    tm.once('task_completed', resolve);
  });

  tm.enqueueTask({ instruction: 'mine 4 diamonds', requestedBy: 'terminal' });
  const completed = await completedPromise;
  assert.equal(attempts, 2);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.rerunAttempt, 1);

  const manualDone = new Promise((resolve) => {
    tm.once('task_completed', resolve);
  });
  const manualRerun = tm.rerunLastTask({ requestedBy: 'terminal' });
  assert.equal(manualRerun.instruction, 'mine 4 diamonds');
  await manualDone;
  mem.close();
});

test('TaskManager immediately preempts active task when a new prompt arrives (bypassing queue)', async () => {
  const cfg = buildConfig();
  const mem = new MemoryManager(':memory:');
  const cancelled = [];
  const completed = [];

  const fakeExecutor = {
    async executeTask(task, { abortController }) {
      if (task.instruction === 'slow task') {
        await new Promise((resolve) => {
          abortController.signal.addEventListener('abort', resolve, { once: true });
        });
        task.status = 'cancelled';
        task.errorMessage = 'Preempted';
        mem.saveTask(task);
        return task;
      }
      task.status = 'completed';
      task.resultSummary = 'New prompt ran immediately';
      mem.saveTask(task);
      return task;
    },
  };

  const tm = new TaskManager({
    executor: fakeExecutor,
    memoryManager: mem,
    connectionManager: { getBot: () => ({ entity: { position: new Vec3(0, 64, 0) } }) },
    config: cfg,
  });

  tm.on('task_cancelled', (t) => cancelled.push(t.instruction));
  const secondDone = new Promise((resolve) => {
    tm.on('task_completed', (t) => {
      completed.push(t.instruction);
      resolve(t);
    });
  });

  tm.enqueueTask({ instruction: 'slow task', requestedBy: 'terminal' });
  // Immediately send a new prompt while the slow task is running
  tm.enqueueTask({ instruction: 'new urgent prompt', requestedBy: 'terminal' });

  await secondDone;
  assert.deepEqual(cancelled, ['slow task']);
  assert.deepEqual(completed, ['new urgent prompt']);
  mem.close();
});

test('ChatHandler enforces authorization, ignores self, and routes commands', async () => {
  const cfg = buildConfig({
    MC_USERNAME: 'AI_Bot',
    BOT_CHAT_PREFIX: '@AI_Bot',
    AUTHORIZED_PLAYERS: 'OwnerUser',
    ALLOW_ALL_PLAYERS: 'false',
    CHAT_COOLDOWN_MS: '0',
  });

  const sentChats = [];
  const fakeBot = { username: 'AI_Bot', entity: { position: new Vec3(1, 64, 2) }, chat: (m) => sentChats.push(m) };
  const queued = [];
  const fakeTaskManager = {
    enqueueTask: (t) => {
      const task = { id: 't1', ...t };
      queued.push(task);
      return task;
    },
    cancelAllTasks: () => {},
    getStatusSnapshot: () => ({ activeTask: null, queuedCount: 0 }),
  };

  const handler = new ChatHandler({
    config: cfg,
    logger: { warn: () => {}, info: () => {} },
    taskManager: fakeTaskManager,
    connectionManager: { getBot: () => fakeBot },
  });

  // Ignore own message
  const selfRes = await handler.handleIncomingMessage({ username: 'AI_Bot', message: '@AI_Bot collect 64 oak logs' });
  assert.equal(selfRes.ignored, true);

  // Reject unauthorized player
  const unauthRes = await handler.handleIncomingMessage({ username: 'Stranger', message: '@AI_Bot collect 64 oak logs' });
  assert.equal(unauthRes.handled, false);
  assert.equal(unauthRes.reason, 'unauthorized');

  // Accept authorized natural language task
  const okRes = await handler.handleIncomingMessage({ username: 'OwnerUser', message: '@AI_Bot collect 64 oak logs' });
  assert.equal(okRes.handled, true);
  assert.equal(okRes.mode, 'autonomous_task');
  assert.equal(queued[0].instruction, 'collect 64 oak logs');
});

test('ChatHandler bindTaskUpdates never leaks terminal prompts to Minecraft chat', () => {
  const cfg = buildConfig({
    MC_USERNAME: 'Baboon1',
    CHAT_ANNOUNCE_TASKS: 'false',
    CHAT_COOLDOWN_MS: '0',
  });
  const sentChats = [];
  const fakeBot = { username: 'Baboon1', entity: { position: new Vec3(0, 64, 0) }, chat: (m) => sentChats.push(m) };
  const fakeTm = new EventEmitter();

  const handler = new ChatHandler({
    config: cfg,
    logger: { warn: () => {}, info: () => {} },
    taskManager: fakeTm,
    connectionManager: { getBot: () => fakeBot },
  });
  handler.bindTaskUpdates();

  fakeTm.emit('task_started', { instruction: 'secret terminal prompt', requestedBy: 'terminal' });
  fakeTm.emit('task_completed', { instruction: 'secret terminal prompt', requestedBy: 'terminal', resultSummary: 'done' });
  fakeTm.emit('task_failed', { instruction: 'secret terminal prompt', requestedBy: 'terminal', errorMessage: 'err' });

  assert.equal(sentChats.length, 0);
});

test('ChatHandler autonomously accepts TPA requests, falls back /tp -> /tpa, and replies to unprefixed chat without cancelling active tasks', async () => {
  const cfg = buildConfig({
    MC_USERNAME: 'suzuu',
    CHAT_COOLDOWN_MS: '0',
    CHAT_AUTO_REPLY: 'true',
    CHAT_AUTO_REPLY_COOLDOWN_MS: '500',
    AUTO_ACCEPT_TPA: 'true',
    CHAT_AUTO_TP_REQUESTS: 'true',
  });

  const sentRaw = [];
  let cancelCalled = false;
  const fakeBot = new EventEmitter();
  fakeBot.username = 'suzuu';
  fakeBot.health = 18;
  fakeBot.food = 19;
  fakeBot.entity = { position: new Vec3(4, 64, -7) };
  fakeBot.players = { suzuu: {}, FriendAlex: {} };
  fakeBot.inventory = { slots: new Array(46).fill(null), items: () => [{ name: 'oak_log', count: 12, slot: 9 }] };
  fakeBot.chat = (msg) => {
    sentRaw.push(msg);
    if (msg === '/tp FriendAlex') {
      setTimeout(() => {
        fakeBot.emit('messagestr', 'You do not have permission to use /tp', 'system');
      }, 20);
    }
  };

  let promptSeen = null;
  const fakeOpenRouter = {
    async chatCompletion({ messages }) {
      promptSeen = messages[1].content;
      return { content: 'Doing great at (4, 64, -7), currently mining oak logs!' };
    },
  };

  const handler = new ChatHandler({
    config: cfg,
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
    taskManager: {
      cancelAllTasks: () => {
        cancelCalled = true;
      },
      enqueueTask: () => ({ id: 't_none' }),
      getStatusSnapshot: () => ({ activeTask: { instruction: 'collect 16 oak logs' }, queuedCount: 0 }),
    },
    connectionManager: { getBot: () => fakeBot },
    openrouter: fakeOpenRouter,
  });

  // 1. Incoming EssentialsX TPA system message -> auto /tpaccept
  const tpaRes = await handler.handleSystemMessage('FriendAlex has requested to teleport to you.', 'system');
  assert.equal(tpaRes.handled, true);
  assert.equal(tpaRes.mode, 'auto_tpa_accept');
  assert.ok(sentRaw.includes('/tpaccept'));

  // 2. Unprefixed conversational chat mentioning the bot -> reads chat and replies without interrupting task
  const replyRes = await handler.handleIncomingMessage({
    username: 'FriendAlex',
    message: 'hey suzuu what are you doing?',
    channel: 'chat',
  });
  assert.equal(replyRes.handled, true);
  assert.equal(replyRes.mode, 'auto_reply');
  assert.equal(cancelCalled, false);
  assert.ok(promptSeen.includes('FriendAlex'));
  assert.ok(handler.getRecentMessages(10).some((m) => m.message.includes('Mining oak logs') || m.message.includes('Doing great')));

  // 3. Unprefixed teleport request -> tries /tp FriendAlex and auto-falls back to /tpa FriendAlex
  const tpRes = await handler.handleIncomingMessage({
    username: 'FriendAlex',
    message: 'can you tp to me?',
    channel: 'chat',
  });
  assert.equal(tpRes.handled, true);
  assert.equal(tpRes.mode, 'auto_tp');
  assert.ok(sentRaw.includes('/tp FriendAlex'));
  assert.ok(sentRaw.includes('/tpa FriendAlex'));
});

test('ToolCaller always uses toolChoice="auto" and stops cleanly at tool limit without sending "none"', async () => {
  const cfg = buildConfig({ AI_MAX_TOOL_CALLS_PER_CYCLE: '1' });
  const observedChoices = [];

  const fakeOpenRouter = {
    async chatCompletion({ toolChoice }) {
      observedChoices.push(toolChoice);
      return {
        content: '',
        toolCalls: [{ id: 'c1', name: 'get_inventory', arguments: {} }],
        rawAssistantMessage: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_inventory', arguments: '{}' } }],
        },
      };
    },
  };

  const registry = new ToolRegistry({ config: cfg });
  registry.register({
    name: 'get_inventory',
    category: 'perception',
    requiresBot: false,
    parameters: { type: 'object', properties: {} },
    async execute() {
      return { ok: true, items: [] };
    },
  });

  const tc = new ToolCaller({ openrouter: fakeOpenRouter, registry, config: cfg });
  const res = await tc.runCycle({
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'check' }],
    toolContext: {},
    maxToolCalls: 1,
  });

  assert.equal(res.status, 'budget_exhausted');
  assert.deepEqual(observedChoices, ['auto']);
});

test('BotConnectionManager enforces offline auth for Aternos and backs off without spamming', async () => {
  const cfg = buildConfig({
    MC_HOST: 'demo.aternos.me',
    MC_PORT: '25565',
    MC_USERNAME: 'AI_Bot',
    MC_RECONNECT_INITIAL_DELAY_MS: '100',
    MC_RECONNECT_MAX_ATTEMPTS: '2',
  });

  let capturedOptions = null;
  const fakeCreateBot = (opts) => {
    capturedOptions = opts;
    const b = new EventEmitter();
    b.version = '1.20.4';
    b.game = { dimension: 'overworld' };
    b.entity = { position: new Vec3(0, 64, 0) };
    b.loadPlugin = () => {};
    b.pathfinder = { setMovements: () => {}, stop: () => {} };
    b.pvp = { forceStop: () => {} };
    b.end = () => {};
    b.quit = () => {};
    setImmediate(() => b.emit('spawn'));
    return b;
  };

  const mgr = new BotConnectionManager({
    config: cfg,
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    createBotImpl: fakeCreateBot,
  });

  await mgr.connect();
  assert.equal(capturedOptions.auth, 'offline');
  assert.equal(capturedOptions.host, 'demo.aternos.me');
  assert.equal(mgr.isConnected(), true);
  mgr.disconnect();
  assert.equal(mgr.getStatus().status, 'stopped');
});
