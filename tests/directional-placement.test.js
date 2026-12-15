'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { toNotchianYaw } = require('mineflayer/lib/conversions');
const { placeWithState } = require('../src/builder/autobuild-policy');
const { matchesBlock } = require('../src/builder/schematic-library');
const { BlueprintEngine } = require('../src/planning/blueprint-engine');
const { runBlueprint } = require('../src/planning/project-runner');
const { buildConfig } = require('../src/utils/config');
const { ToolRegistry } = require('../src/tools/registry');
const { ToolCaller } = require('../src/ai/tool-caller');

function fixture({ connect = true, rejectFacing = false } = {}) {
  const config = buildConfig({ BUILD_PLACEMENT_DELAY_MS: '0' }), world = new Map(), slots = Array(46).fill(null), packets = [];
  let serverYaw = 0, localYaw = 0;
  const bot = {
    version: '1.21.11', registry: require('minecraft-data')('1.21.11'), game: { gameMode: 'creative', dimension: 'overworld' },
    entity: { position: new Vec3(0.5, 65, 2.5), velocity: new Vec3(0, 0, 0) },
    inventory: { slots, items: () => slots.filter(Boolean) },
    creative: { async setInventorySlot(index, item) { slots[index] = item; }, startFlying() {} },
    async equip(item) { bot.heldItem = item; },
    async look(yaw) { localYaw = yaw; packets.push('local-look'); },
    async waitForTicks() { await new Promise(resolve => setImmediate(resolve)); serverYaw = localYaw; packets.push('server-look'); },
    blockAt(p) {
      const position = p.floored(), saved = world.get(position.toString());
      return { name: saved?.name || (position.y === 64 ? 'stone' : 'air'), position,
        boundingBox: saved || position.y === 64 ? 'block' : 'empty', getProperties: () => saved?.properties || {} };
    },
    async _placeBlockWithOptions(ref, face, options) {
      assert.equal(packets.at(-1), 'server-look', 'rotation must reach server before placement');
      packets.push('place');
      const pos = ref.position.plus(face), quarter = ((Math.round(toNotchianYaw(serverYaw) / 90) % 4) + 4) % 4;
      const facing = rejectFacing ? 'east' : ['south', 'west', 'north', 'east'][quarter];
      world.set(pos.toString(), { name: bot.heldItem.name, properties: { facing, half: options.half || 'bottom', shape: 'straight', waterlogged: false } });
      const corner = world.get(new Vec3(2, 65, 1).toString()), neighbor = world.get(new Vec3(1, 65, 1).toString());
      if (connect && corner?.properties.facing === 'west' && neighbor?.properties.facing === 'south') corner.properties.shape = 'outer_left';
    },
    pathfinder: { setGoal() {} },
    dig() { throw Error('Correctly oriented stairs must not be mined'); },
  };
  const blueprint = { name: 'corner', dimensions: { width: 2, height: 1, length: 2 }, blocks: [
    { dx: 1, dy: 0, dz: 1, block: 'stone_brick_stairs', rawBlockState: 'stone_brick_stairs[facing=west,half=bottom,shape=outer_left]' },
    { dx: 0, dy: 0, dz: 1, block: 'stone_brick_stairs', rawBlockState: 'stone_brick_stairs[facing=south,half=bottom,shape=straight]' },
  ] };
  return { bot, config, world, packets, blueprint, data: { origin: { x: 1, y: 65, z: 0 }, blueprint } };
}

for (const facing of ['north', 'south', 'east', 'west']) test(`directional placement synchronizes ${facing} rotation before use-item packet`, async () => {
  const f = fixture(); f.bot.heldItem = { name: 'stone_brick_stairs' };
  await placeWithState(f.bot, f.bot.blockAt(new Vec3(2, 64, 1)), new Vec3(0, 1, 0), { block: 'stone_brick_stairs' }, { facing, half: 'bottom' });
  assert.equal(f.bot.blockAt(new Vec3(2, 65, 1)).getProperties().facing, facing);
});

test('cancelled rotation sends no placement packet', async () => {
  const f = fixture(), controller = new AbortController();
  f.bot.waitForTicks = async () => { controller.abort(); };
  await assert.rejects(placeWithState(f.bot, f.bot.blockAt(new Vec3(2, 64, 1)), new Vec3(0, 1, 0), { block: 'stone_brick_stairs' }, { facing: 'west' }, { abortSignal: controller.signal }), { code: 'CANCELLED' });
  assert.equal(f.packets.includes('place'), false);
});

test('corner shape is deferred until neighbors exist, then verified exactly without mining', async () => {
  const f = fixture(), result = await runBlueprint(f.bot, f.data, { config: f.config });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(result.placed, 2); assert.equal(result.verifiedCount, 2);
  assert.equal(f.packets.filter(p => p === 'place').length, 2);
});

test('a batch resume preserves the first straight stair while placing the missing corner neighbor', async () => {
  const f = fixture(); f.config.safety.projectBatchPlacements = 1;
  const first = await runBlueprint(f.bot, f.data, { config: f.config });
  assert.equal(first.status, 'in_progress'); assert.equal(first.complete, false); assert.equal(first.placed, 1);
  assert.equal(f.bot.blockAt(new Vec3(2, 65, 1)).getProperties().shape, 'straight');
  const second = await runBlueprint(f.bot, f.data, { config: f.config });
  assert.equal(second.complete, true, JSON.stringify(second)); assert.equal(second.placed, 1);
  assert.equal(f.packets.filter(p => p === 'place').length, 2);
});

test('unresolved final shapes and wrong facings remain failures with exact diagnostics', async () => {
  const f = fixture({ connect: false }), result = await runBlueprint(f.bot, f.data, { config: f.config });
  assert.equal(result.complete, false); assert.equal(result.pauseReason, 'NEIGHBOR_STATE_MISMATCH');
  assert.equal(result.failedSample[0].expected.shape, 'outer_left'); assert.equal(result.failedSample[0].actual.properties.shape, 'straight');
  const g = fixture({ rejectFacing: true }), wrong = await runBlueprint(g.bot, g.data, { config: g.config });
  assert.equal(wrong.complete, false); assert.equal(wrong.placed, 0); assert.equal(wrong.failedSample[0].expected.facing, 'west');
  assert.equal(wrong.failedSample[0].actual.properties.facing, 'east'); assert.equal(g.packets.filter(p => p === 'place').length, 1);
});

test('placement checks defer connection states but retain half/facing and strict final comparison', () => {
  const expected = { block: 'stone_brick_stairs', rawBlockState: 'stone_brick_stairs[facing=west,half=bottom,shape=outer_left]' };
  const actual = { name: expected.block, getProperties: () => ({ facing: 'west', half: 'bottom', shape: 'straight' }) };
  assert.equal(matchesBlock(actual, expected, { placement: true }), true); assert.equal(matchesBlock(actual, expected), false);
  assert.equal(matchesBlock(actual, { ...expected, rawBlockState: 'stone_brick_stairs[facing=east]' }, { placement: true }), false);
});

test('construction retries stop even with successful mine/move calls between failures', async () => {
  const config = buildConfig(), registry = new ToolRegistry({ config }), task = { instruction: 'build a castle', progress: {} };
  let requests = 0, builds = 0;
  const names = ['build_blueprint', 'mine_block', 'move_to'];
  registry.register({ name: 'build_blueprint', category: 'building', requiresBot: false, parameters: { type: 'object', properties: {} }, async execute() {
    builds++; return { ok: false, errorCode: 'BUILD_INCOMPLETE', pauseReason: 'PLACEMENT_NOT_VERIFIED', verifiedCount: 10,
      failedSample: [{ pos: { x: 112, y: 70, z: 208 }, block: 'stone_brick_stairs' }] };
  } });
  for (const name of names.slice(1)) registry.register({ name, category: name === 'move_to' ? 'movement' : 'mining', requiresBot: false, parameters: { type: 'object', properties: {} }, execute: () => ({ ok: true }) });
  const caller = new ToolCaller({ config, registry, openrouter: { async chatCompletion() {
    const name = names[requests++ % names.length]; return { rawAssistantMessage: { role: 'assistant', content: '' }, toolCalls: [{ id: String(requests), name, arguments: {} }] };
  } } });
  const result = await caller.runCycle({ systemPrompt: 'Build', messages: [], toolContext: { task }, maxToolCalls: 20 });
  assert.equal(result.status, 'blocked'); assert.equal(result.errorCode, 'NO_PROGRESS'); assert.equal(builds, 3); assert.equal(requests, 7);
});

test('edit_structure aligns adjacent chests/furnaces outward, builds stone_brick_stairs with support, and preserves stairwell opening through upper floor', async () => {
  const { createBuildingTools } = require('../src/tools/building');
  const f = fixture();
  f.bot.entity.position = new Vec3(3.5, 65, 2.5);
  f.bot.creative.startFlying = () => {};
  f.bot.creative.stopFlying = () => {};
  // Backing stone wall at z=5 (south wall), open walkway at z=3 (north side)
  for (let x = 0; x <= 6; x++) {
    f.world.set(new Vec3(x, 65, 5).toString(), { name: 'stone_bricks', properties: {} });
  }
  // Override _placeBlockWithOptions to derive vanilla chest/stair facing properly from serverYaw
  f.bot._placeBlockWithOptions = async (ref, face, options) => {
    const pos = ref.position.plus(face);
    const quarter = ((Math.round(toNotchianYaw(f.bot.entity.yaw) / 90) % 4) + 4) % 4;
    const lookDir = ['south', 'west', 'north', 'east'][quarter];
    const flip = { north: 'south', south: 'north', east: 'west', west: 'east' };
    const name = f.bot.heldItem.name;
    const same = /_(stairs|door|fence_gate)$/.test(name);
    const facing = same ? lookDir : flip[lookDir];
    f.world.set(pos.toString(), { name, properties: { facing, half: options.half || 'bottom' } });
  };
  f.bot.look = async (yaw) => { f.bot.entity.yaw = yaw; };
  f.bot.waitForTicks = async () => {};

  const editTool = createBuildingTools({ config: f.config }).find(t => t.name === 'edit_structure');

  // 1. Placing two side-by-side chests & furnace against z=5 wall faces them all north (into open walkway), never sideways
  const furnRes = await editTool.execute({
    operations: [
      { op: 'place', block: 'chest', x: 2, y: 65, z: 4 },
      { op: 'place', block: 'chest', x: 3, y: 65, z: 4 },
      { op: 'place', block: 'furnace', x: 4, y: 65, z: 4 },
    ],
  }, { bot: f.bot });
  assert.equal(furnRes.ok, true, JSON.stringify(furnRes));
  assert.equal(f.bot.blockAt(new Vec3(2, 65, 4)).getProperties().facing, 'north');
  assert.equal(f.bot.blockAt(new Vec3(3, 65, 4)).getProperties().facing, 'north');
  assert.equal(f.bot.blockAt(new Vec3(4, 65, 4)).getProperties().facing, 'north');

  // 2. Supporting wall pillar at (0,65..69,6) + stairs from Y=65..69 heading south + upper floor at Y=70 preserves stairwell opening
  for (let y = 65; y <= 69; y++) {
    f.world.set(new Vec3(0, y, 6).toString(), { name: 'stone_bricks', properties: {} });
  }
  const stairRes = await editTool.execute({
    operations: [
      { op: 'stairs', block: 'stone_brick_stairs', x: 1, y: 65, z: 1, steps: 5, direction: 'south' },
      { op: 'floor', block: 'stone_bricks', minX: 0, maxX: 5, minY: 70, maxY: 70, minZ: 1, maxZ: 7 },
    ],
  }, { bot: f.bot });
  assert.equal(stairRes.ok, true, JSON.stringify(stairRes));
  assert.equal(stairRes.stairVerification.ok, true);
  assert.equal(f.bot.blockAt(new Vec3(1, 69, 5)).name, 'stone_brick_stairs');
  assert.equal(f.bot.blockAt(new Vec3(1, 69, 5)).getProperties().facing, 'south');
  assert.equal(f.bot.blockAt(new Vec3(1, 68, 5)).name, 'stone_bricks', 'Support under stairs must be solid stone_bricks');
  assert.equal(f.bot.blockAt(new Vec3(1, 70, 4)).name, 'air', 'Stairwell opening above upper step must stay open');
  assert.equal(f.bot.blockAt(new Vec3(1, 70, 5)).name, 'air', 'Stairwell opening above top step must stay open');
  assert.equal(f.bot.blockAt(new Vec3(1, 70, 6)).name, 'stone_bricks', 'Upper floor landing at top exit must be solid');
});

test('edit_structure leaves the component unfinished when an occupied cell prevents the requested replacement', async () => {
  const { MemoryManager } = require('../src/memory/memory-manager');
  const { createBuildingTools } = require('../src/tools/building');
  const f = fixture();
  f.bot.placeBlock = async (ref, face) => {
    const pos = ref.position.plus(face);
    f.world.set(pos.toString(), { name: f.bot.heldItem.name, properties: {} });
  };
  f.bot._placeBlockWithOptions = f.bot.placeBlock;
  f.world.set(new Vec3(1, 65, 1).toString(), { name: 'cobblestone', properties: {} });
  const mem = new MemoryManager(':memory:');
  const editTool = createBuildingTools({ config: f.config, memoryManager: mem }).find(t => t.name === 'edit_structure');
  const task = { id: 'edit-complete', instruction: 'fix castle floor', progress: {} };
  const res = await editTool.execute({
    operations: [{ op: 'floor', block: 'stone_bricks', minX: 1, maxX: 2, minY: 65, maxY: 65, minZ: 1, maxZ: 1 }],
  }, { bot: f.bot, task });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.occupiedSkipped, 1);
  assert.equal(res.complete, false);
  assert.equal(res.remainingBlocks, 1);
  assert.equal(res.placedCount, 1);
  assert.equal(task.progress.projectPendingComponents, 1);
  mem.close();
});
