'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ToolRegistry } = require('../src/tools/registry');
const { ToolCaller } = require('../src/ai/tool-caller');
const { createPerceptionTools } = require('../src/tools/perception');
const { TaskManager } = require('../src/planning/task-manager');

test('observation cap persists across cycles and resets only on actual actions', async () => {
  const { OpenRouterClient } = require('../src/ai/openrouter');
  const { buildConfig } = require('../src/utils/config');
  const config = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test', AI_MAX_OBSERVATION_CALLS: '4' });
  const registry = new ToolRegistry({ config });
  let reads = 0;
  let calls = 0;
  registry.register({ name: 'scan_structure', category: 'perception', requiresBot: false,
    parameters: { type: 'object', properties: { scan: { type: 'integer' } } }, execute: async () => { reads++; return { ok: true }; } });
  registry.register({ name: 'edit_structure', category: 'building', requiresBot: false,
    parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true, placedCount: 1 }) });
  const caller = new ToolCaller({ config, registry, openrouter: new OpenRouterClient(config, {
    fetchImpl: async () => {
      calls++;
      const name = calls <= 3 || calls >= 5 ? 'scan_structure' : 'edit_structure';
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: {
        role: 'assistant', content: '', tool_calls: [{ id: String(calls), type: 'function', function: { name, arguments: name === 'scan_structure' ? JSON.stringify({ scan: calls }) : '{}' } }],
      } }] }) };
    },
  }) });
  const task = { instruction: 'now fix the house', progress: {} };
  await caller.runCycle({ systemPrompt: 'test', messages: [], toolContext: { task }, maxToolCalls: 3 });
  assert.equal(reads, 3);
  assert.equal(task.progress.efficiency.observations, 3);
  await caller.runCycle({ systemPrompt: 'test', messages: [], toolContext: { task }, maxToolCalls: 2 });
  assert.equal(reads, 4);
  assert.equal(task.progress.efficiency.observations, 1, 'Successful action resets observation counter');
});

test('observation limit blocks without another AI request and skips later batch actions', async () => {
  let requests = 0;
  let mutations = 0;
  const { buildConfig } = require('../src/utils/config');
  const config = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test', AI_MAX_OBSERVATION_CALLS: '3' });
  const registry = new ToolRegistry({ config });
  registry.register({ name: 'scan_structure', category: 'perception', requiresBot: false,
    parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) });
  registry.register({ name: 'edit_structure', category: 'building', requiresBot: false,
    parameters: { type: 'object', properties: {} }, execute: async () => { mutations++; return { ok: true }; } });
  const caller = new ToolCaller({ config, registry, openrouter: {
    chatCompletion: async () => {
      requests++;
      const toolCalls = ['scan_structure', 'scan_structure', 'scan_structure', 'scan_structure', 'edit_structure']
        .map((name, i) => ({ id: `${requests}_${i}`, name, arguments: {} }));
      return { toolCalls, rawAssistantMessage: { role: 'assistant', tool_calls: toolCalls } };
    },
  } });
  const result = await caller.runCycle({
    systemPrompt: 'test',
    messages: [],
    toolContext: { task: { instruction: 'fix this house', progress: {} } },
    maxToolCalls: 10,
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'NO_PROGRESS');
  assert.equal(requests, 1);
  assert.equal(mutations, 0);
});

test('batch inspection returns six coordinates in one call, including unloaded cells', async () => {
  const tool = createPerceptionTools({}).find(t => t.name === 'inspect_blocks');
  const positions = Array.from({ length: 6 }, (_, y) => ({ x: 1, y, z: 2 }));
  const result = await tool.execute({ positions }, { bot: { blockAt: p => p.y === 5 ? null : { name: 'oak_planks' } } });
  assert.equal(result.blocks.length, 6);
  assert.equal(result.unloadedCount, 1);
});

test('reconnect does not restart repairs awaiting a design', () => {
  const manager = { memoryManager: { getActiveOrResumableTasks: () => [{ id: 'repair', progress: { waitingForRepairDesign: true } }] }, queue: [] };
  assert.deepEqual(TaskManager.prototype.resumePersistedTasks.call(manager), []);
  assert.deepEqual(manager.queue, []);
});

test('one-shot inspect_schematic does not trip observation limit before build_schematic runs', async () => {
  const { buildConfig } = require('../src/utils/config');
  const config = buildConfig({
    OPENROUTER_API_KEY: 'test',
    OPENROUTER_MODEL: 'test',
    AI_MAX_OBSERVATION_CALLS: '2'
  });
  const registry = new ToolRegistry({ config });
  const executed = [];

  registry.register({
    name: 'get_inventory',
    description: 'Inspect inventory',
    category: 'perception',
    requiresBot: false,
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      executed.push('get_inventory');
      return { ok: true, items: [] };
    }
  });
  registry.register({
    name: 'list_schematics',
    description: 'List schematics',
    category: 'building',
    requiresBot: false,
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      executed.push('list_schematics');
      return { ok: true, schematics: [{ filename: 'tropica-3.schem' }] };
    }
  });
  registry.register({
    name: 'inspect_schematic',
    description: 'Inspect schematic',
    category: 'building',
    requiresBot: false,
    parameters: { type: 'object', properties: { filename: { type: 'string' } } },
    execute: async ({ filename }) => {
      executed.push(`inspect_schematic:${filename}`);
      return { ok: true, planId: 'plan-1', filename };
    }
  });
  registry.register({
    name: 'build_schematic',
    description: 'Build schematic',
    category: 'building',
    requiresBot: false,
    parameters: { type: 'object', properties: { planId: { type: 'string' } } },
    execute: async ({ planId }) => {
      executed.push(`build_schematic:${planId}`);
      return { ok: true, complete: true, planId };
    }
  });

  const turns = [
    { content: '', toolCalls: [{ id: 'c1', name: 'get_inventory', arguments: {} }] },
    { content: '', toolCalls: [{ id: 'c2', name: 'list_schematics', arguments: {} }] },
    { content: '', toolCalls: [{ id: 'c3', name: 'inspect_schematic', arguments: { filename: 'tropica-3.schem' } }] },
    { content: '', toolCalls: [{ id: 'c4', name: 'build_schematic', arguments: { planId: 'plan-1' } }] },
    { content: 'Started schematic build.', toolCalls: [] }
  ];
  let turnIndex = 0;

  const caller = new ToolCaller({
    config,
    registry,
    openrouter: {
      async chatCompletion() {
        return turns[turnIndex++] || { content: 'Done.', toolCalls: [] };
      }
    }
  });

  const result = await caller.runCycle({
    systemPrompt: 'test',
    messages: [{ role: 'user', content: 'build tropica schematic' }],
    toolContext: { bot: null },
    maxToolCalls: 8
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(executed, [
    'get_inventory',
    'list_schematics',
    'inspect_schematic:tropica-3.schem',
    'build_schematic:plan-1'
  ]);
});

test('construction repeat tracker extracts exact edit_structure failedSample coordinates instead of {}', async () => {
  const { buildConfig } = require('../src/utils/config');
  const config = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test' });
  const registry = new ToolRegistry({ config });
  registry.register({
    name: 'edit_structure',
    description: 'Mock failing edit',
    category: 'building',
    requiresBot: false,
    parameters: { type: 'object', properties: {} },
    async execute() {
      return {
        ok: false,
        errorCode: 'STRUCTURE_EDIT_INCOMPLETE',
        error: 'Cannot place spruce_door on cobblestone_stairs',
        failedSample: [{ x: 96, y: 73, z: 160, block: 'spruce_door', errorCode: 'DOOR_SUPPORT_INVALID', reason: 'cobblestone_stairs below' }],
      };
    }
  });
  let turns = 0;
  const caller = new ToolCaller({
    config,
    registry,
    openrouter: {
      async chatCompletion() {
        turns += 1;
        return { content: '', toolCalls: [{ id: `e${turns}`, name: 'edit_structure', arguments: { attempt: turns } }] };
      }
    }
  });
  const res = await caller.runCycle({
    systemPrompt: 'test',
    messages: [{ role: 'user', content: 'place door' }],
    toolContext: { bot: null, task: { id: 't_door', instruction: 'build door', progress: {} } },
    maxToolCalls: 10
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.errorCode, 'NO_PROGRESS');
  assert.match(res.finalText, /"x":96,"y":73,"z":160/);
  assert.doesNotMatch(res.finalText, /failure at \{\}/);
});

test('reconnect leaves manually paused tasks alone but resumes disconnect pauses', () => {
  const tasks = [
    { id: 'manual', status: 'paused', priority: 5, progress: { pauseKind: 'manual' } },
    { id: 'disconnect', status: 'paused', priority: 5, progress: { pauseKind: 'disconnect' } },
  ];
  const manager = {
    memoryManager: { getActiveOrResumableTasks: () => tasks },
    queue: [], activeTask: null, logger: null, _processNext() {},
  };
  const resumed = TaskManager.prototype.resumePersistedTasks.call(manager, { includeManual: false });
  assert.deepEqual(resumed.map(t => t.id), ['disconnect']);
  assert.equal(manager.queue[0].progress.pauseKind, undefined);
  assert.equal(tasks[0].status, 'paused');
});

test('survival emergency pauses an active task and resumes its saved plan', async () => {
  const saved = [];
  const manager = new TaskManager({
    memoryManager: { saveTask: task => saved.push({ status: task.status, pauseKind: task.progress?.pauseKind }) },
    connectionManager: { getBot: () => null },
  });
  manager.activeTask = { id: 'build', status: 'running', progress: {}, plan: [{ title: 'Roof', status: 'partial' }] };
  manager.activeAbortController = new AbortController();
  const pending = manager.beginEmergency();
  assert.equal(manager.activeAbortController.signal.aborted, true);
  manager.activeTask.status = 'paused';
  manager.emit('task_paused', manager.activeTask);
  assert.equal(await pending, 'build');
  assert.equal(manager.activeTask.progress.pauseKind, 'emergency');
  assert.equal(saved[0].pauseKind, 'emergency');
  manager.activeTask = null;
  manager.resumePersistedTasks = options => { assert.deepEqual(options, { includeManual: false, includeEmergency: true }); };
  manager.endEmergency('build');
});
