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

test('run_checklist executes an entire checklist in one API round, handles skip/stop, and tracks live progress', async () => {
  const cfg = buildConfig({ AI_MAX_TOOL_CALLS_PER_CYCLE: '10', AI_DECISION_INTERVAL_MS: '0' });
  const { createDefaultToolRegistry } = require('../src/tools');
  const registry = createDefaultToolRegistry({
    config: cfg,
    memoryManager: new MemoryManager(':memory:'),
    getTaskManager: () => null,
  });

  // 1. Register lightweight mock steps via ToolCaller to measure exact LLM API call count
  let llmCalls = 0;
  const executedOrder = [];
  const subRegistry = new ToolRegistry({ config: cfg });
  for (const sysTool of registry.tools.values()) {
    if (sysTool.name === 'run_checklist') subRegistry.register(sysTool);
  }
  subRegistry.register({
    name: 'step_collect',
    category: 'mining',
    requiresBot: false,
    parameters: { type: 'object', properties: {} },
    async execute() {
      executedOrder.push('collect');
      return { ok: true, collected: 4 };
    },
  });
  subRegistry.register({
    name: 'step_optional_check',
    category: 'perception',
    requiresBot: false,
    parameters: { type: 'object', properties: {} },
    async execute() {
      executedOrder.push('optional_fail');
      return { ok: false, errorCode: 'NOT_FOUND', error: 'No optional chest nearby' };
    },
  });
  subRegistry.register({
    name: 'step_craft',
    category: 'crafting',
    requiresBot: false,
    parameters: { type: 'object', properties: {} },
    async execute() {
      executedOrder.push('craft');
      return { ok: true, crafted: 'oak_planks' };
    },
  });
  subRegistry.register({
    name: 'step_repair',
    category: 'building',
    requiresBot: false,
    parameters: { type: 'object', properties: {} },
    async execute() {
      executedOrder.push('repair');
      return { ok: true, placedCount: 16 };
    },
  });

  const fakeOpenRouter = {
    async chatCompletion() {
      llmCalls += 1;
      if (llmCalls === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'call_checklist_1',
              name: 'run_checklist',
              arguments: {
                goal: 'Gather, optionally check chest, craft planks, and repair house',
                steps: [
                  { title: 'Collect logs', tool: 'step_collect', args: {} },
                  { title: 'Check optional chest', tool: 'step_optional_check', args: {}, onError: 'skip' },
                  { title: 'Craft planks', tool: 'step_craft', args: {} },
                  { title: 'Repair wall', tool: 'step_repair', args: {} },
                ],
              },
            },
          ],
          rawAssistantMessage: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'call_checklist_1', type: 'function', function: { name: 'run_checklist', arguments: '{}' } }],
          },
        };
      }
      return {
        content: 'All checklist items finished.',
        toolCalls: [],
        rawAssistantMessage: { role: 'assistant', content: 'All checklist items finished.' },
      };
    },
  };

  const task = { id: 't_chk', instruction: 'gather and repair', plan: [], currentStep: 0 };
  let updateEmits = 0;
  const tc = new ToolCaller({ openrouter: fakeOpenRouter, registry: subRegistry, config: cfg });
  const cycleRes = await tc.runCycle({
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'do it' }],
    toolContext: {
      task,
      onChecklistUpdate: () => {
        updateEmits += 1;
      },
    },
    maxToolCalls: 10,
  });

  assert.equal(cycleRes.status, 'completed');
  // Executed all 4 steps with only 2 LLM API calls total (1 checklist plan + 1 final summary)!
  assert.equal(llmCalls, 2);
  assert.deepEqual(executedOrder, ['collect', 'optional_fail', 'craft', 'repair']);
  assert.equal(task._checklistManaged, true);
  assert.deepEqual(
    task.plan.map((p) => p.status),
    ['done', 'skipped', 'done', 'done']
  );
  assert.ok(updateEmits >= 4);
  // Optional skipped failure must be flagged ignoredByChecklist so TaskExecutor doesn't abort
  const optToolEntry = cycleRes.executedTools.find((t) => t.name === 'step_optional_check');
  assert.equal(optToolEntry.ignoredByChecklist, true);

  const partialTask = { plan: [] };
  const calls = [];
  const partial = await subRegistry.executeTool('run_checklist', { steps: [
    { title: 'Build', tool: 'build_schematic', args: { planId: 'fixed' } },
    { title: 'Furnish', tool: 'place_block', args: {} },
  ] }, { task: partialTask, bot: { entity: {} }, executeTool: async name => {
    calls.push(name);
    return { ok: true, complete: false, remainingBlocks: 7, planId: 'fixed' };
  } });
  assert.deepEqual(calls, ['build_schematic']);
  assert.equal(partial.checklistCompleted, false);
  assert.equal(partial.partialStep.remainingBlocks, 7);
  assert.deepEqual(partialTask.plan.map(step => step.status), ['partial', 'pending']);

  // 2. Test onError: "stop" stops immediately and leaves trailing steps pending
  const stopTask = { id: 't_stop', instruction: 'fail mid checklist', plan: [], currentStep: 0 };
  const stopRes = await subRegistry.executeTool(
    'run_checklist',
    {
      goal: 'Stop check',
      steps: [
        { title: 'Step 1 ok', tool: 'step_collect', args: {} },
        { title: 'Step 2 stop fail', tool: 'step_optional_check', args: {}, onError: 'stop' },
        { title: 'Step 3 unreached', tool: 'step_craft', args: {} },
      ],
    },
    {
      task: stopTask,
      executeTool: (name, args, ctx) => subRegistry.executeTool(name, args, ctx),
    }
  );
  assert.equal(stopRes.ok, false);
  assert.equal(stopRes.completedCount, 1);
  assert.deepEqual(
    stopTask.plan.map((p) => p.status),
    ['done', 'failed', 'pending']
  );
});

test('run_checklist pauses on BATCH_LIMIT in_progress step instead of marking done, and repeated empty run_checklist stops', async () => {
  const { createSystemTools } = require('../src/tools/system');
  const { createProjectTools } = require('../src/tools/projects');
  const { createBuildingTools } = require('../src/tools/building');
  const cfg = buildConfig({ MAX_BUILD_BLOCKS: '2500', PROJECT_BATCH_PLACEMENTS: '2', AI_DECISION_INTERVAL_MS: '0' });
  const mem = new MemoryManager(':memory:');
  const world = new Map();
  const slots = Array(46).fill(null);
  const bot = {
    version: '1.21.11',
    registry: require('minecraft-data')('1.21.11'),
    username: 'Builder',
    game: { gameMode: 'creative', dimension: 'overworld' },
    entity: { position: new Vec3(0.5, 65, 2.5), velocity: new Vec3(0, 0, 0) },
    inventory: { slots, items: () => slots.filter(Boolean) },
    creative: { async setInventorySlot(s, item) { slots[s] = item; }, startFlying() {}, stopFlying() {} },
    blockAt(p) {
      const pos = p.floored();
      const name = world.get(pos.toString()) || (pos.y <= 64 ? 'stone' : 'air');
      return { name, position: pos, boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) };
    },
    async equip(item) { bot.heldItem = item; },
    async lookAt() {},
    async placeBlock(ref, face) { world.set(ref.position.plus(face).toString(), bot.heldItem.name); },
    pathfinder: { setGoal() {} },
  };

  const registry = new ToolRegistry({ config: cfg, memoryManager: mem });
  let wallCalls = 0;
  registry.registerMany(createBuildingTools({ config: cfg, memoryManager: mem }));
  registry.registerMany(createProjectTools({ config: cfg, memoryManager: mem }));
  registry.registerMany(createSystemTools({ config: cfg, memoryManager: mem, getRegistry: () => registry }));
  registry.register({
    name: 'step_walls_sentinel',
    description: 'Should not run while step 1 is still in_progress',
    category: 'building',
    requiresBot: false,
    parameters: { type: 'object', properties: {} },
    async execute() {
      wallCalls += 1;
      return { ok: true };
    },
  });

  const task = { id: 'chk_batch', instruction: 'build floor and walls', status: 'running', plan: [], currentStep: 0, progress: {} };
  const chkRes = await registry.executeTool(
    'run_checklist',
    {
      goal: 'Floor then walls',
      steps: [
        { title: 'Build floor', tool: 'edit_structure', args: { operations: [{ op: 'floor', block: 'stone_bricks', minX: 0, maxX: 3, minY: 65, maxY: 65, minZ: 0, maxZ: 0 }] } },
        { title: 'Build walls', tool: 'step_walls_sentinel', args: {} },
      ],
    },
    { bot, task, executeTool: (name, args, ctx) => registry.executeTool(name, args, ctx) }
  );

  assert.equal(chkRes.ok, true);
  assert.equal(chkRes.status, 'in_progress');
  assert.equal(chkRes.pausedAtStep, 1);
  assert.equal(wallCalls, 0, 'Step 2 must not execute while Step 1 is still BATCH_LIMIT in_progress');
  assert.deepEqual(task.plan.map(p => p.status), ['partial', 'pending']);

  const cont = await registry.executeTool('continue_project', { projectId: chkRes.projectId }, { bot, task });
  assert.equal(cont.complete, true, JSON.stringify(cont));
  assert.deepEqual(task.plan.map(p => p.status), ['done', 'pending']);

  // Repeated empty run_checklist({}) receives helpful hint and trips 3x identical failure guard
  let emptyCalls = 0;
  const emptyCaller = new ToolCaller({
    config: cfg,
    registry,
    openrouter: {
      async chatCompletion() {
        emptyCalls += 1;
        return {
          content: '',
          toolCalls: [{ id: `empty_${emptyCalls}`, name: 'run_checklist', arguments: {} }],
          rawAssistantMessage: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: `empty_${emptyCalls}`, type: 'function', function: { name: 'run_checklist', arguments: '{}' } }],
          },
        };
      },
    },
  });
  const emptyRes = await emptyCaller.runCycle({
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'build house' }],
    toolContext: { bot, task: { id: 't_empty', instruction: 'build house', progress: {} } },
    maxToolCalls: 10,
  });
  assert.equal(emptyRes.status, 'blocked');
  assert.equal(emptyRes.errorCode, 'NO_PROGRESS');
  assert.equal(emptyCalls, 3);
  assert.match(emptyRes.executedTools[0].result.hint || '', /edit_structure|continue_project/i);
  mem.close();
});
