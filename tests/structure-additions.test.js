'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { ToolRegistry } = require('../src/tools/registry');
const { createBuildingTools } = require('../src/tools/building');
const { recordAdditionTargets, verifyAdditions } = require('../src/planning/addition-verifier');
const { getStructureObjective, getStructureCompletionIssue } = require('../src/ai/objective');
const { Planner } = require('../src/ai/planner');
const { ToolCaller } = require('../src/ai/tool-caller');
const { OpenRouterClient } = require('../src/ai/openrouter');
const { TaskExecutor } = require('../src/planning/executor');
const { RecoveryEngine } = require('../src/planning/recovery');

const instruction = 'nice, now add stairs and make a floor above like first floor';
const operations = [
  { op: 'stairs', block: 'oak_planks', x: 0, y: 68, z: 0, steps: 5, direction: 'east' },
  { op: 'floor', block: 'oak_planks', minX: 4, maxX: 6, minY: 72, maxY: 72, minZ: 1, maxZ: 3 },
];

function worldFixture() {
  const world = new Map();
  const config = buildConfig();
  const bot = {
    entity: { position: new Vec3(0, 68, 2) }, inventory: { slots: [], items: () => [{ name: 'oak_planks', count: 64 }] },
    blockAt(p) {
      const name = world.get(`${p.x},${p.y},${p.z}`) || (p.y === 67 ? 'stone' : 'air');
      return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' };
    },
    equip: async () => {},
    placeBlock: async (ref, face) => { const p = ref.position.plus(face); world.set(`${p.x},${p.y},${p.z}`, 'oak_planks'); },
    pathfinder: { goto: async goal => { bot.entity.position = new Vec3(goal.x, goal.y, goal.z); }, setGoal: () => {} },
  };
  const registry = new ToolRegistry({ config });
  registry.registerMany(createBuildingTools({ config }));
  const task = { instruction, progress: { additionBaseY: 67 }, plan: [], currentStep: 0 };
  return { world, config, bot, registry, task };
}

test('add/make/install/extend structure instructions require modification evidence', () => {
  for (const text of [instruction, 'put stairs in the house', 'install a ladder', 'extend the upper floor',
    'make a balcony', 'check the house and add stairs']) assert.equal(getStructureObjective(text), 'modify', text);
  assert.equal(getStructureObjective('how can I add stairs?'), null);
  const planner = new Planner({ config: buildConfig() });
  assert.ok(planner._heuristicDecompose(instruction).some(step => /requested additions/.test(step.title)));
});

test('exact stairs/floor request cannot complete from scanning an already intact house', async () => {
  const s = worldFixture();
  let requests = 0;
  const openrouter = new OpenRouterClient(s.config, { fetchImpl: async () => {
    requests++;
    const message = requests === 1 ? { role: 'assistant', content: '', tool_calls: [{
      id: 'scan', type: 'function', function: { name: 'scan_structure', arguments: '{}' },
    }] } : { role: 'assistant', content: '', reasoning: 'Designing a five-step solid-block staircase with landing.' };
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message }] }) };
  } });
  s.registry.register({ name: 'scan_structure', category: 'perception', parameters: { type: 'object' },
    execute: async () => ({ ok: true, bounds: { min: { y: 67 } }, damageReport: { isIntact: true } }) });
  const caller = new ToolCaller({ config: s.config, registry: s.registry, openrouter });
  const planner = new Planner({ config: s.config, toolCaller: caller });
  const executor = new TaskExecutor({ config: s.config, planner, recovery: new RecoveryEngine({ config: s.config }) });
  const result = await executor.executeTask(s.task, { getBot: () => s.bot, abortController: new AbortController() });
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'NO_PROGRESS');
  assert.equal(result.resultSummary, undefined);
  assert.equal(s.world.size, 0);
  assert.equal(requests, 3);
});

test('batch stairs and upper floor place real blocks and verify both features plus access', async () => {
  const s = worldFixture();
  const result = await s.registry.executeTool('edit_structure', { operations }, { bot: s.bot });
  assert.equal(result.ok, true);
  assert.equal(result.placedCount, 24);
  recordAdditionTargets(s.task, { name: 'edit_structure', arguments: { operations } }, result, s.bot);
  const verification = verifyAdditions(s.task, s.bot);
  assert.equal(verification.complete, true);
  assert.deepEqual(verification.features, { floor: true, stairs: true });
  assert.equal(getStructureCompletionIssue(s.task), null);

  s.world.set('2,72,0', 'cobblestone'); // Blocks headroom over the middle tread.
  assert.equal(verifyAdditions(s.task, s.bot).complete, false);
  s.world.delete('2,72,0');
  s.world.delete('6,72,3');
  assert.equal(verifyAdditions(s.task, s.bot).complete, false, 'all target blocks must still exist');
});

test('a floor alone or a staircase alone cannot complete a request for both', async () => {
  for (const op of operations) {
    const s = worldFixture();
    if (op.op === 'floor') s.world.set('4,72,0', 'oak_planks'); // Existing adjacent support, not a new staircase.
    const result = await s.registry.executeTool('edit_structure', { operations: [op] }, { bot: s.bot });
    assert.equal(result.ok, true);
    recordAdditionTargets(s.task, { name: 'edit_structure', arguments: { operations: [op] } }, result, s.bot);
    assert.equal(verifyAdditions(s.task, s.bot).complete, false);
    assert.match(getStructureCompletionIssue(s.task), /stairs, floor/);
  }
});

test('executor rechecks the new blocks instead of trusting cached addition success', async () => {
  const s = worldFixture();
  const result = await s.registry.executeTool('edit_structure', { operations }, { bot: s.bot });
  recordAdditionTargets(s.task, { name: 'edit_structure', arguments: { operations } }, result, s.bot);
  verifyAdditions(s.task, s.bot);
  s.task.plan = [{ title: 'Verify additions' }];
  const executor = new TaskExecutor({ config: s.config, planner: {
    runReasoningCycle: async () => ({ status: 'completed', finalText: 'Added stairs and floor', messages: [], executedTools: [] }),
  }, recovery: new RecoveryEngine({ config: s.config }) });
  await executor.executeTask(s.task, { getBot: () => s.bot, abortController: new AbortController() });
  assert.equal(s.task.status, 'completed');
  s.world.delete('6,72,3');
  const retry = { ...s.task, status: 'running', completedAt: null, resultSummary: null };
  await executor.executeTask(retry, { getBot: () => s.bot, abortController: new AbortController() });
  assert.equal(retry.status, 'failed');
  assert.equal(retry.errorCode, 'NO_PROGRESS');
});

test('planner tracks addition coordinates across separate tool calls and cycles', async () => {
  const s = worldFixture();
  let index = 0;
  const planner = new Planner({ config: s.config, toolCaller: { runCycle: async ({ onToolResult }) => {
    const args = { operations: [operations[index++]] };
    const result = await s.registry.executeTool('edit_structure', args, { bot: s.bot });
    await onToolResult({ toolCall: { name: 'edit_structure', arguments: args }, result });
    return { status: 'completed', finalText: 'Done', messages: [], executedTools: [{ name: 'edit_structure', result }] };
  } } });
  assert.equal((await planner.runReasoningCycle({ task: s.task, bot: s.bot })).status, 'budget_exhausted');
  assert.equal((await planner.runReasoningCycle({ task: s.task, bot: s.bot })).status, 'completed');
  assert.equal(s.task.progress.additionVerification.complete, true);
});

test('stair parameters are validated and single placements cannot succeed without the block', async () => {
  const s = worldFixture();
  const invalid = await s.registry.executeTool('edit_structure', { operations: [{ op: 'stairs', block: 'oak_planks' }] }, { bot: s.bot });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errorCode, 'INVALID_ARGUMENTS');
  s.bot.placeBlock = async () => {};
  const ghost = await s.registry.executeTool('place_block', { blockType: 'oak_planks', x: 0, y: 68, z: 0 }, { bot: s.bot });
  assert.equal(ghost.ok, false);
  assert.equal(ghost.errorCode, 'PLACEMENT_NOT_VERIFIED');
});
