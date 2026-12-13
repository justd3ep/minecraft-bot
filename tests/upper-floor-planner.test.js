'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { ToolRegistry } = require('../src/tools/registry');
const { createBuildingTools } = require('../src/tools/building');
const { createPerceptionTools } = require('../src/tools/perception');
const { planUpperFloor } = require('../src/planning/upper-floor-planner');
const { Planner } = require('../src/ai/planner');
const { ToolCaller } = require('../src/ai/tool-caller');
const { OpenRouterClient } = require('../src/ai/openrouter');
const { TaskExecutor } = require('../src/planning/executor');
const { RecoveryEngine } = require('../src/planning/recovery');

const bounds = { minX: -165, maxX: -159, minY: 67, maxY: 78, minZ: -52, maxZ: -44 };
const instruction = 'now add another floor in this, add the stairs and mnake another floor';

function fixture({ emptyInventory = false, allFixtures = false } = {}) {
  const config = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test' });
  const world = new Map();
  const key = p => `${p.x},${p.y},${p.z}`;
  for (let x = -165; x <= -159; x++) for (let z = -52; z <= -44; z++) {
    world.set(`${x},67,${z}`, 'cobblestone');
    world.set(`${x},72,${z}`, z >= -46 ? 'oak_planks' : 'cobblestone');
    for (let y = 68; y <= 71; y++) {
      if (x === -165 || x === -159 || z === -52 || z === -44) world.set(`${x},${y},${z}`, 'oak_planks');
      else if (allFixtures && y === 68) world.set(`${x},${y},${z}`, 'chest');
    }
  }
  for (const [x, name] of [[-164, 'crafting_table'], [-163, 'furnace'], [-160, 'chest']]) world.set(`${x},68,-45`, name);
  for (const [z, count] of [[-50, 2], [-49, 2], [-48, 4], [-47, 5], [-46, 5]]) {
    for (let x = -164; x < -164 + count; x++) world.set(`${x},71,${z}`, 'oak_planks');
  }
  world.set('-162,68,-44', 'oak_door'); world.set('-162,69,-44', 'oak_door');
  const items = emptyInventory ? [] : [{ name: 'oak_planks', count: 26 }, { name: 'cobblestone', count: 59 }];
  const counts = { dig: 0, place: 0 };
  const bot = {
    version: '1.20.4', health: 20, food: 20, game: { dimension: 'overworld' },
    entity: { position: new Vec3(-161.3, 68, -45.5) }, inventory: { slots: [], items: () => items },
    blockAt(p) { const name = world.get(key(p)) || 'air'; return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' }; },
    equip: async item => { bot.heldItem = item; },
    dig: async block => { counts.dig++; world.delete(key(block.position)); },
    placeBlock: async (ref, face) => { counts.place++; world.set(key(ref.position.plus(face)), bot.heldItem.name); },
    pathfinder: { goto: async goal => { bot.entity.position = new Vec3(goal.x, goal.y, goal.z); }, setGoal: () => {} },
  };
  const registry = new ToolRegistry({ config });
  registry.registerMany([...createPerceptionTools({ config }), ...createBuildingTools({ config })]);
  const task = { instruction, progress: {}, plan: [], currentStep: 0 };
  return { config, world, bot, registry, task, counts };
}

test('local geometry uses the actual flat slab, preserving mixed materials and fixtures', async () => {
  const s = fixture();
  const plan = planUpperFloor(s.bot, bounds);
  assert.equal(plan.ok, true);
  assert.equal(plan.baseY, 67);
  assert.equal(plan.floorY, 72, 'empty scan layers up to Y78 must not move the floor');
  assert.equal(plan.steps, 5);
  assert.deepEqual(plan.missingMaterials, {});
  assert.ok(plan.clearCount >= 2);
  assert.ok(plan.newCount > 0);
  const fixtures = [...s.world].filter(([, name]) => ['crafting_table', 'furnace', 'chest', 'oak_door'].includes(name));
  const result = await s.registry.executeTool('add_upper_floor', bounds, { bot: s.bot, task: s.task });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verification.complete, true);
  assert.equal(result.verification.features.floor, true);
  assert.equal(result.verification.features.stairs, true);
  assert.ok(s.counts.place > 0);
  for (const [position, name] of fixtures) assert.equal(s.world.get(position), name);
  const again = planUpperFloor(s.bot, bounds);
  assert.equal(again.ok, false);
  assert.equal(again.errorCode, 'UPPER_FLOOR_ALREADY_ACCESSIBLE');
});

test('material shortage, fixtures, and unloaded cells stop before any roof opening', async () => {
  for (const options of [{ emptyInventory: true }, { allFixtures: true }, { unloaded: true }]) {
    const s = fixture(options);
    if (options.unloaded) { const read = s.bot.blockAt; s.bot.blockAt = p => p.x === -164 && p.y === 70 && p.z === -51 ? null : read(p); }
    const before = [...s.world];
    const result = await s.registry.executeTool('add_upper_floor', bounds, { bot: s.bot, task: s.task });
    assert.equal(result.ok, false);
    assert.equal(s.counts.dig, 0);
    assert.equal(s.counts.place, 0);
    assert.deepEqual([...s.world], before);
    if (options.emptyInventory) assert.equal(result.errorCode, 'MISSING_BUILD_MATERIALS');
  }
});

test('local layout does not cut pitched roofs', async () => {
  const s = fixture();
  s.world.set('-162,73,-48', 'oak_planks');
  const before = [...s.world];
  const result = await s.registry.executeTool('add_upper_floor', bounds, { bot: s.bot, task: s.task });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'UPPER_FLOOR_LAYOUT_UNSUPPORTED');
  assert.deepEqual([...s.world], before);
});

test('the model can explicitly choose the upper-floor helper after inspecting the site', async () => {
  const s = fixture();
  let requests = 0;
  const client = new OpenRouterClient(s.config, { fetchImpl: async () => {
    requests++;
    const message = requests <= 2 ? {
      role: 'assistant', content: '', tool_calls: [{ id: `call_${requests}`, type: 'function',
        function: { name: requests === 1 ? 'scan_structure' : 'add_upper_floor', arguments: JSON.stringify(bounds) } }],
    } : { role: 'assistant', content: 'Added access to the upper floor at Y=72.' };
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message }] }) };
  } });
  const caller = new ToolCaller({ config: s.config, registry: s.registry, openrouter: client });
  const planner = new Planner({ config: s.config, toolCaller: caller });
  const executor = new TaskExecutor({ config: s.config, planner, recovery: new RecoveryEngine({ config: s.config }) });
  await executor.executeTask(s.task, { getBot: () => s.bot, abortController: new AbortController() });
  assert.equal(s.task.status, 'completed', s.task.errorMessage);
  assert.equal(requests, 3);
  assert.equal(s.task.progress.additionVerification.complete, true);
  assert.ok(s.task._toolHistory.some(t => t.name === 'add_upper_floor' && t.ok));
  assert.match(s.task.resultSummary, /Y=72/);
});

test('model-selected construction continues across one-tool planning cycles', async () => {
  const s = fixture();
  s.config.ai.maxToolCallsPerCycle = 1;
  s.config.ai.decisionIntervalMs = 0;
  let requests = 0;
  const caller = new ToolCaller({ config: s.config, registry: s.registry, openrouter: {
    chatCompletion: async () => {
      requests++;
      if (requests > 2) return { content: 'Verified the floor and stairs.', toolCalls: [], rawAssistantMessage: { role: 'assistant', content: 'Verified' } };
      const name = requests === 1 ? 'scan_structure' : 'add_upper_floor';
      return { content: '', toolCalls: [{ id: `call_${requests}`, name, arguments: bounds }],
        rawAssistantMessage: { role: 'assistant', content: '', tool_calls: [{ id: `call_${requests}`, type: 'function',
          function: { name, arguments: JSON.stringify(bounds) } }] } };
    },
  } });
  const planner = new Planner({ config: s.config, toolCaller: caller });
  const executor = new TaskExecutor({ config: s.config, planner, recovery: new RecoveryEngine({ config: s.config }) });
  await executor.executeTask(s.task, { getBot: () => s.bot, abortController: new AbortController() });
  assert.equal(s.task.status, 'completed', s.task.errorMessage);
  assert.equal(requests, 3);
  assert.equal(s.task.progress.cycleCount, 3);
});

test('a confirmed scan never automatically selects a structure-specific construction routine', async () => {
  const s = fixture();
  let requests = 0;
  const caller = new ToolCaller({ config: s.config, registry: s.registry, openrouter: {
    chatCompletion: async () => {
      requests++;
      if (requests > 1) return { content: 'Planning', toolCalls: [], rawAssistantMessage: { role: 'assistant', content: 'Planning' } };
      return { content: '', toolCalls: [{ id: 'scan', name: 'scan_structure', arguments: bounds }],
        rawAssistantMessage: { role: 'assistant', content: '', tool_calls: [{ id: 'scan', type: 'function',
          function: { name: 'scan_structure', arguments: JSON.stringify(bounds) } }] } };
    },
  } });
  const planner = new Planner({ config: s.config, toolCaller: caller });
  const result = await planner.runReasoningCycle({ task: s.task, bot: s.bot });
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'NO_PROGRESS');
  assert.equal(requests, 3);
  assert.ok(!result.executedTools.some(tool => tool.name === 'add_upper_floor'));
  assert.deepEqual(s.counts, { dig: 0, place: 0 });
});
