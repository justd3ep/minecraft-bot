'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { clearCreativeTargets } = require('../src/planning/creative-clear');
const { createClearingTools } = require('../src/tools/clearing');
const { createBuildingTools } = require('../src/tools/building');
const { ToolRegistry } = require('../src/tools/registry');
const { getStructureCompletionIssue } = require('../src/ai/objective');

function setup(width = 5, length = 5, origin = new Vec3(0, 65, 0)) {
  const world = new Map(), targets = [], digs = [], moves = [], config = buildConfig();
  for (let z = 0; z < length; z++) for (let x = 0; x < width; x++) {
    const p = origin.offset(x, 0, z); world.set(p.toString(), 'stone'); targets.push(p);
  }
  const bot = Object.assign(new EventEmitter(), {
    username: 'Builder', version: '1.21.11', game: { gameMode: 'creative', dimension: 'overworld' },
    entity: { position: origin.offset(width / 2, 2, length / 2), velocity: new Vec3(0, 0, 0) },
    inventory: { slots: [], items: () => [] }, physics: { gravity: 0.08 },
    creative: { startFlying() { bot.physics.gravity = 0; }, stopFlying() { bot.physics.gravity = 0.08; } },
    pathfinder: { setGoal() {}, goto() { throw Error('Must not use walking for a creative sweep'); } },
    blockAt(p) {
      const at = p.floored(), name = world.get(at.toString()) || 'air';
      return { name, position: at, diggable: true, boundingBox: name === 'air' ? 'empty' : 'block' };
    },
    async dig(block) { assert.equal(bot.physics.gravity, 0, 'Sweep must hover before removing the supporting floor'); digs.push(block.position); world.delete(block.position.toString()); },
  });
  const moveIntoReach = async (bot, p) => {
    const at = p.offset(0.5, 2, 0.5);
    moves.push({ from: bot.entity.position.clone(), to: at }); bot.entity.position = at;
  };
  return { bot, world, targets, digs, moves, config, moveIntoReach };
}

test('clears blocks in every reachable direction before moving and ignores distant input order', async () => {
  const f = setup(1, 1), center = f.targets[0]; f.bot.entity.position = center.offset(0.5, 1, 0.5);
  const nearby = [center.offset(2, 0, 0), center.offset(-2, 0, 0), center.offset(0, 0, 2), center.offset(0, 0, -2)];
  const far = center.offset(12, 0, 0);
  for (const p of [...nearby, far]) f.world.set(p.toString(), 'stone');
  const result = await clearCreativeTargets(f.bot, [far, ...nearby, center], { ...f, maxBlocks: 20 });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(result.clearedCount, 6);
  assert.equal(f.digs.at(-1).toString(), far.toString()); assert.equal(result.movementCount, 1);
});

test('a 50x50 sweep covers exactly 2500 cells with local movement, not one move per block', async t => {
  const f = setup(50, 50); f.bot.entity.position = new Vec3(1.5, 67, 1.5);
  const untouched = new Vec3(50, 65, 25); f.world.set(untouched.toString(), 'bricks');
  const result = await clearCreativeTargets(f.bot, [...f.targets].reverse(), { ...f, maxBlocks: 3000 });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(result.clearedCount, 2500);
  assert.equal(new Set(f.digs.map(p => p.toString())).size, 2500);
  assert.equal(f.world.get(untouched.toString()), 'bricks');
  assert.ok(result.movementCount < 500, `Expected many blocks per position, got ${result.movementCount} moves`);
  const maxHop = Math.max(...f.moves.map(move => move.from.distanceTo(move.to)));
  assert.ok(maxHop < 12, `Should use short local hops, got ${maxHop}`);
  t.diagnostic(`50x50 simulation: ${result.clearedCount} verified removals, ${result.movementCount} hover changes, longest hop ${maxHop.toFixed(1)} blocks.`);
});

test('clear_area keeps one immutable plan across batches, and partial clearing cannot complete a task', async () => {
  const f = setup(3, 3), task = { instruction: 'clear this area', progress: {} };
  const tool = createClearingTools(f).find(t => t.name === 'clear_area');
  const args = { minX: 0, maxX: 2, minY: 65, maxY: 65, minZ: 0, maxZ: 2, maxBlocks: 2 };
  const first = await tool.execute(args, { bot: f.bot, task });
  assert.equal(first.status, 'in_progress'); assert.equal(first.clearedCount, 2); assert.equal(first.remainingBlocks, 7);
  assert.match(getStructureCompletionIssue(task), /clearing is incomplete/);
  const modified = await tool.execute({ planId: first.planId, minX: 10 }, { bot: f.bot });
  assert.equal(modified.errorCode, 'CLEAR_PLAN_IMMUTABLE');
  let result = first;
  while (!result.complete) result = await tool.execute({ planId: first.planId, maxBlocks: 2 }, { bot: f.bot, task });
  assert.equal(result.totalCleared, 9); assert.equal(getStructureCompletionIssue(task), null);
  const repeated = await tool.execute({ planId: first.planId }, { bot: f.bot });
  assert.equal(repeated.clearedCount, 0); assert.equal(repeated.complete, true); assert.equal(f.digs.length, 9);
});

test('blocked targets are attempted once per batch; verified progress cannot hide server rejection', async () => {
  const f = setup(3, 1), rejected = f.targets[0].toString();
  f.bot.dig = async block => { f.digs.push(block.position); if (block.position.toString() !== rejected) f.world.delete(block.position.toString()); };
  const result = await clearCreativeTargets(f.bot, f.targets, f);
  assert.equal(result.complete, false); assert.equal(result.ok, false); assert.equal(result.clearedCount, 2);
  assert.equal(result.remainingBlocks, 1); assert.equal(result.failedCount, 1);
  assert.equal(f.digs.filter(p => p.toString() === rejected).length, 1);
});

test('protection, filters and unloaded cells remain visible blockers without destructive retries', async () => {
  const f = setup(3, 1); f.world.set(f.targets[2].toString(), 'bricks');
  f.memoryManager = { isProtectedPosition: p => ({ protected: p.x === 0, reason: 'existing house' }) };
  f.config.safety.allowPlayerStructureBreaking = false;
  const result = await clearCreativeTargets(f.bot, f.targets, { ...f, onlyBlocks: ['stone'] });
  assert.equal(result.remainingBlocks, 1); assert.equal(result.failedCount, 1); assert.equal(result.clearedCount, 1);
  assert.equal(f.world.get(f.targets[2].toString()), 'bricks');
  const read = f.bot.blockAt; f.bot.blockAt = p => p.x === 0 ? null : read(p);
  const unloaded = await clearCreativeTargets(f.bot, f.targets, { ...f, onlyBlocks: ['stone'] });
  assert.equal(unloaded.complete, false); assert.match(unloaded.failedSample[0].reason, /not loaded/);
});

test('cancellation and leaving creative stop the sweep before touching further targets', async () => {
  for (const mode of ['abort', 'survival']) {
    const f = setup(3, 1), controller = new AbortController();
    f.bot.dig = async block => { f.digs.push(block.position); f.world.delete(block.position.toString());
      if (mode === 'abort') controller.abort(); else f.bot.game.gameMode = 'survival'; };
    const result = await clearCreativeTargets(f.bot, f.targets, { ...f, abortSignal: controller.signal });
    assert.equal(result.complete, false); assert.equal(f.digs.length, 1);
    assert.equal(result.pauseReason, mode === 'abort' ? 'CANCELLED' : 'GAME_MODE_CHANGED');
  }
});

test('clear_area validates region size/mode, locks its world, and preserves stations by default', async () => {
  const f = setup(2, 1), tool = createClearingTools(f)[0];
  const args = { minX: 0, maxX: 1, minY: 65, maxY: 65, minZ: 0, maxZ: 0 };
  const huge = await tool.execute({ ...args, maxX: 100000 }, { bot: f.bot });
  assert.equal(huge.errorCode, 'CLEAR_AREA_TOO_LARGE'); assert.equal(f.digs.length, 0);
  f.world.set(f.targets[0].toString(), 'chest');
  const result = await tool.execute(args, { bot: f.bot });
  assert.equal(result.complete, false); assert.match(result.failedSample[0].reason, /station/);
  assert.equal(f.world.get(f.targets[0].toString()), 'chest');
  f.bot.game.dimension = 'the_nether';
  assert.equal((await tool.execute({ planId: result.planId }, { bot: f.bot })).errorCode, 'INVALID_CLEAR_PLAN');
  f.bot.game.gameMode = 'survival';
  assert.equal((await tool.execute(args, { bot: f.bot })).errorCode, 'CREATIVE_REQUIRED');
});

test('creative edit_structure clearing uses the local sweep rather than coordinate-order travel', async () => {
  const f = setup(3, 3);
  const result = await createBuildingTools(f).find(t => t.name === 'edit_structure').execute({ operations: [
    { op: 'clear', minX: 0, maxX: 2, minY: 65, maxY: 65, minZ: 0, maxZ: 2 },
  ] }, { bot: f.bot });
  assert.equal(result.ok, true); assert.equal(result.clearedCount, 9);
});

test('clear_area schema accepts explicit bounds or planId but refuses incomplete bounds', async () => {
  const f = setup(1, 1), registry = new ToolRegistry({ config: f.config });
  registry.registerMany(createClearingTools(f));
  const bad = await registry.executeTool('clear_area', { minX: 0, maxX: 1 }, { bot: f.bot });
  assert.equal(bad.errorCode, 'INVALID_ARGUMENTS');
  const good = await registry.executeTool('clear_area', { minX: 0, maxX: 0, minY: 65, maxY: 65, minZ: 0, maxZ: 0 }, { bot: f.bot });
  assert.equal(good.complete, true);
});

test('planner continues the same clearing plan across premature completion answers without restarting discovery', async () => {
  const { Planner } = require('../src/ai/planner');
  const f = setup(3, 3), tool = createClearingTools(f)[0], task = { instruction: 'clear this 3x3 area', progress: {}, plan: [], currentStep: 0 };
  let planId, calls = 0;
  const planner = new Planner({ config: f.config, toolCaller: { async runCycle({ onToolResult, messages }) {
    const args = planId ? { planId, maxBlocks: 2 } : { minX: 0, maxX: 2, minY: 65, maxY: 65, minZ: 0, maxZ: 2, maxBlocks: 2 };
    const result = await tool.execute(args, { bot: f.bot, task }); planId = result.planId; calls++;
    await onToolResult({ toolCall: { name: 'clear_area', arguments: args }, result });
    return { status: 'completed', finalText: 'Done', messages, executedTools: [{ name: 'clear_area', result }] };
  } } });
  for (let i = 0; i < 4; i++) {
    const result = await planner.runReasoningCycle({ task, bot: f.bot });
    assert.equal(result.status, 'budget_exhausted');
    assert.match(result.messages.at(-1).content, /SAME returned planId/);
  }
  assert.equal((await planner.runReasoningCycle({ task, bot: f.bot })).status, 'completed');
  assert.equal(calls, 5); assert.equal(f.digs.length, 9);
});

test('creative clearing paces packet bursts when connected to a server socket', async () => {
  const f = setup(4, 1);
  f.bot._client = { write() {} };
  f.config.safety.creativeActionDelayMs = 20;
  const started = Date.now();
  const res = await clearCreativeTargets(f.bot, f.targets, f);
  const elapsed = Date.now() - started;
  assert.equal(res.complete, true);
  assert.equal(res.clearedCount, 4);
  assert.ok(elapsed >= 50, `Expected paced clearing delay >= 50ms for 4 blocks, got ${elapsed}ms`);
});
