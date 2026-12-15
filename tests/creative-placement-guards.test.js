'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { isCreative, capabilities, ensureBuildItem, flyTo, flightRoute, clearBody } = require('../src/bot/creative');
const { BlueprintEngine } = require('../src/planning/blueprint-engine');
const { createBuildingTools } = require('../src/tools/building');
const { createInventoryTools } = require('../src/tools/inventory');
const { createMovementTools } = require('../src/tools/movement');
const { evaluateSurvivalState } = require('../src/utils/safety');
const { buildCompactPromptState } = require('../src/bot/events');
const { buildContextPrompt } = require('../src/ai/prompts');
const { Planner } = require('../src/ai/planner');
const { ToolRegistry } = require('../src/tools/registry');
const { createSchematicTools } = require('../src/tools/schematics');
const { createMiningTools, equipBestToolForBlock } = require('../src/tools/mining');

function fixture() {
  const bot = new EventEmitter(), world = new Map(), config = buildConfig();
  const slots = Array(46).fill(null), registry = require('minecraft-data')('1.21.11');
  Object.assign(bot, { registry, version: '1.21.11', username: 'Builder', game: { gameMode: 'creative', dimension: 'overworld' },
    entity: { position: new Vec3(0.5, 65, 0.5), velocity: new Vec3(0, 0, 0) }, health: 20, food: 20, entities: {},
    inventory: { slots, items: () => slots.slice(9, 45).filter(Boolean) }, physics: { gravity: 0.08 },
    creative: {
      async setInventorySlot(slot, item) { slots[slot] = item; item.slot = slot; bot.granted++; },
      startFlying() { bot.physics.gravity = 0; }, stopFlying() { bot.physics.gravity = 0.08; },
    }, granted: 0, walked: 0, sent: 0,
    blockAt(p) {
      const at = p.floored(), name = world.get(at.toString()) || (at.y <= 64 ? 'stone' : 'air');
      return { name, position: at, boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) };
    },
    async equip(item) { bot.heldItem = item; }, lookAt: async () => {},
    async placeBlock(ref, face) {
      bot.sent++; const p = ref.position.plus(face);
      assert.ok(bot.entity.position.offset(0, 1.62, 0).distanceTo(ref.position.offset(0.5, 0.5, 0.5).plus(face.scaled(0.5))) <= 4.5);
      world.set(p.toString(), bot.heldItem.name);
    },
    async dig(block) { world.set(block.position.toString(), 'air'); },
    clearControlStates() {},
    pathfinder: { setGoal() {}, async goto() { bot.walked++; throw Error('Ground access unavailable'); } },
  });
  return { bot, world, config };
}

test('survival repair checks replacement materials before clearing a structure', async () => {
  const { bot, world, config } = fixture();
  bot.game.gameMode = 'survival';
  world.set(new Vec3(3, 65, 0).toString(), 'dirt');
  const edit = createBuildingTools({ config }).find(t => t.name === 'edit_structure');
  const result = await edit.execute({ operations: [
    { op: 'clear', x: 3, y: 65, z: 0 },
    { op: 'place', block: 'oak_planks', x: 3, y: 65, z: 0 },
  ] }, { bot });
  assert.equal(result.errorCode, 'MISSING_BUILD_MATERIALS');
  assert.equal(result.clearedCount, 0);
  assert.equal(world.get(new Vec3(3, 65, 0).toString()), 'dirt');
});

test('inferred house repair previews broad fills without changing blocks', async () => {
  const { bot, world, config } = fixture();
  const edit = createBuildingTools({ config }).find(t => t.name === 'edit_structure');
  const operations = [{ op: 'roof', block: 'oak_planks', minX: 2, maxX: 4, minY: 65, maxY: 65, minZ: 0, maxZ: 2 }];
  const before = world.size;
  const result = await edit.execute({ operations }, { bot, task: { instruction: 'fix this house' } });
  assert.equal(result.errorCode, 'REPAIR_DESIGN_UNVERIFIED');
  assert.equal(result.preview.placeCount, 9);
  assert.equal(world.size, before);
  const preview = await edit.execute({ operations, previewOnly: true }, { bot, task: { instruction: 'fix this house' } });
  assert.equal(preview.ok, true);
  assert.equal(preview.preview.changeCount, 9);
  assert.equal(world.size, before);
});

test('house repair cannot clear an existing wall block through the edit tool', async () => {
  const { bot, world, config } = fixture();
  world.set(new Vec3(3, 65, 0).toString(), 'oak_planks');
  const edit = createBuildingTools({ config }).find(t => t.name === 'edit_structure');
  const result = await edit.execute({ operations: [{ op: 'clear', x: 3, y: 65, z: 0 }], authorizedStructureBreak: true },
    { bot, task: { instruction: 'fix this house' } });
  assert.equal(result.errorCode, 'REPAIR_DESIGN_UNVERIFIED');
  assert.equal(world.get(new Vec3(3, 65, 0).toString()), 'oak_planks');
});

test('blueprint builder reports unsupported cells before attempting placement', async () => {
  const { bot, config } = fixture();
  const result = await BlueprintEngine.executeBlueprint(bot, new Vec3(2, 68, 0), {
    name: 'floating_test', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }],
  }, { config });
  assert.equal(result.pauseReason, 'NO_REFERENCE_BLOCK');
  assert.equal(result.placed, 0);
  assert.equal(result.failedSample[0].reason, 'No adjacent support block');
});

test('flightRoute escapes edge-blocked starts cleanly and creative BlueprintEngine defers FLIGHT_BLOCKED cells without aborting the batch', async () => {
  const { bot, world, config } = fixture();
  // Wall blocks center-snap (0.5,65,0.5) when bot stands at (0.15,65,0.5) near edge & L-route around (2,65,0)
  world.set(new Vec3(1, 65, 0).toString(), 'stone');
  world.set(new Vec3(1, 66, 0).toString(), 'stone');
  bot.entity.position = new Vec3(0.15, 65, 0.5);
  const route = flightRoute(bot, new Vec3(3.5, 65, 0.5));
  assert.ok(route.length >= 1);

  // Encapsulate cell (10, 70, 10) inside solid stone casing except bottom so flight is unreachable,
  // while reachable block (2, 65, 0) must still be placed in the same executeBlueprint run!
  bot.entity.position = new Vec3(0.5, 65, 0.5);
  for (let dx = -3; dx <= 3; dx++) {
    for (let dy = -3; dy <= 3; dy++) {
      for (let dz = -3; dz <= 3; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        if (dx === 0 && dy === -1 && dz === 0) {
          world.set(new Vec3(10, 69, 10).toString(), 'stone'); // valid reference below
        } else {
          world.set(new Vec3(10 + dx, 70 + dy, 10 + dz).toString(), 'stone');
        }
      }
    }
  }
  const res = await BlueprintEngine.executeBlueprint(
    bot,
    new Vec3(2, 65, 0),
    {
      name: 'partial_flight_defer',
      dimensions: { width: 9, height: 6, length: 11 },
      blocks: [
        { dx: 8, dy: 5, dz: 10, block: 'bricks' }, // encapsulated -> unreachable flight
        { dx: 0, dy: 0, dz: 0, block: 'bricks' }, // completely reachable
      ],
    },
    { config }
  );
  assert.equal(res.placed, 1, 'Reachable blocks must still be placed when another cell hits FLIGHT_BLOCKED/BUILD_UNREACHABLE');
  assert.equal(bot.blockAt(new Vec3(2, 65, 0)).name, 'bricks');
});

test('move_to recovers from blocked exact point via nearby air offset and run_checklist ignores self-cancel stop_current_task', async () => {
  const { createSystemTools } = require('../src/tools/system');
  const { bot, world, config } = fixture();
  world.set(new Vec3(4, 65, 0).toString(), 'stone'); // exact target point occupied
  const moveTo = createMovementTools({ config }).find((t) => t.name === 'move_to');
  const moveRes = await moveTo.execute({ x: 4, y: 65, z: 0, range: 2 }, { bot });
  assert.equal(moveRes.ok, true);
  assert.ok(bot.entity.position.distanceTo(new Vec3(4, 65, 0)) <= 2.6);

  let step2Ran = false;
  let cancelled = false;
  const sysTools = createSystemTools({
    config,
    getTaskManager: () => ({ cancelCurrentTask: () => { cancelled = true; } }),
  });
  const runChecklist = sysTools.find((t) => t.name === 'run_checklist');
  const chkRes = await runChecklist.execute(
    {
      goal: 'Resume cleanly',
      steps: [
        { title: 'Reset controls', tool: 'stop_current_task', args: { reason: 'reset' } },
        { title: 'Next step', tool: 'mock_next', args: {} },
      ],
    },
    {
      bot,
      task: { plan: [] },
      executeTool: async (name) => {
        if (name === 'mock_next') step2Ran = true;
        return { ok: true };
      },
    }
  );
  assert.equal(cancelled, false);
  assert.equal(step2Ran, true);
  assert.equal(chkRes.ok, true);
});
