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

test('creative material preflight ignores stack shortages but validates item catalog; survival still counts', () => {
  const { bot } = fixture(), blueprint = { blocks: Array.from({ length: 200 }, (_, dx) => ({ dx, dy: 0, dz: 0, block: 'stone' })) };
  const creative = BlueprintEngine.checkInventoryMaterials(blueprint, {}, bot);
  assert.equal(creative.hasAllMaterials, true); assert.deepEqual(creative.missing, {});
  assert.equal(creative.required.stone, 200); assert.equal(creative.available.stone, 0);
  assert.equal(creative.source, 'creative_inventory');
  bot.game.gameMode = 'survival';
  assert.equal(BlueprintEngine.checkInventoryMaterials(blueprint, { stone: 1 }, bot).missing.stone, 199);
  bot.game.gameMode = 'creative';
  assert.equal(BlueprintEngine.checkInventoryMaterials({ blocks: [{ block: 'imaginary_ore' }] }, {}, bot).hasAllMaterials, false);
});

test('creative uses one reusable scratch slot and preserves existing inventory', async () => {
  const { bot } = fixture(); bot.inventory.slots[36] = { name: 'diamond_sword', count: 1 };
  const stone = await ensureBuildItem(bot, 'stone');
  assert.equal(stone.slot, 37);
  const oak = await ensureBuildItem(bot, 'oak_planks');
  assert.equal(oak.slot, 37); assert.equal(bot.inventory.slots[36].name, 'diamond_sword');
  assert.equal(bot.inventory.items().length, 2);
  await assert.rejects(ensureBuildItem(bot, 'imaginary_ore'), { code: 'UNKNOWN_CREATIVE_ITEM' });
  bot.game.gameMode = 'survival';
  assert.equal(await ensureBuildItem(bot, 'bricks'), null); assert.equal(bot.granted, 2);
});

test('full inventory and server-rejected creative grants do not fake success or overwrite gear', async () => {
  const { bot } = fixture();
  for (let i = 9; i <= 44; i++) bot.inventory.slots[i] = { name: 'dirt', count: 64 };
  await assert.rejects(ensureBuildItem(bot, 'stone'), { code: 'CREATIVE_INVENTORY_FULL' });
  assert.equal(bot.granted, 0);
  bot.inventory.slots[36] = null; bot.creative.setInventorySlot = async () => {};
  await assert.rejects(ensureBuildItem(bot, 'stone'), { code: 'CREATIVE_ITEM_REJECTED' });
});

test('flight reaches an elevated destination without ground pathfinding', async () => {
  const { bot } = fixture(); await flyTo(bot, new Vec3(0.5, 70, 0.5));
  assert.ok(bot.entity.position.distanceTo(new Vec3(0.5, 70, 0.5)) < 0.1);
  assert.equal(bot.walked, 0); assert.equal(capabilities(bot).flying, true);
  bot.game.gameMode = 'survival'; bot.emit('game');
  assert.equal(bot.physics.gravity, 0.08); assert.equal(capabilities(bot).flying, false);
  await assert.rejects(flyTo(bot, new Vec3(0, 80, 0)), { code: 'CREATIVE_REQUIRED' });
});

test('flight detours around walls and refuses unloaded or occupied destinations', async () => {
  const { bot, world } = fixture();
  world.set(new Vec3(1, 65, 0).toString(), 'stone');
  world.set(new Vec3(1, 66, 0).toString(), 'stone');
  const route = flightRoute(bot, new Vec3(3.5, 65, 0.5)); assert.ok(route.length > 1);
  await flyTo(bot, new Vec3(3.5, 65, 0.5)); assert.ok(bot.entity.position.x > 3);
  await assert.rejects(flyTo(bot, new Vec3(1.5, 65, 0.5)), { code: 'FLIGHT_BLOCKED' });
  const original = bot.blockAt; bot.blockAt = p => p.x > 4 ? null : original(p);
  await assert.rejects(flyTo(bot, new Vec3(5.5, 70, 0.5)), { code: 'FLIGHT_BLOCKED' });
  assert.equal(clearBody(bot, new Vec3(0.5, 319, 0.5)), false);
});

test('flight cancellation stops further movement and mode loss restores normal physics', async () => {
  const { bot } = fixture(), controller = new AbortController();
  const pending = flyTo(bot, new Vec3(0.5, 80, 0.5), { abortSignal: controller.signal });
  setTimeout(() => controller.abort(), 70);
  await assert.rejects(pending, { code: 'CANCELLED' });
  const at = bot.entity.position.clone(); await new Promise(r => setTimeout(r, 120));
  assert.ok(bot.entity.position.equals(at));
  const second = flyTo(bot, new Vec3(0.5, 80, 0.5));
  setTimeout(() => { bot.game.gameMode = 'survival'; bot.emit('game'); }, 60);
  await assert.rejects(second, { code: 'GAME_MODE_CHANGED' }); assert.equal(bot.physics.gravity, 0.08);
});

test('creative blueprint builds high walls from an empty inventory and verifies every block', async () => {
  const { bot, config } = fixture();
  const build = createBuildingTools({ config }).find(t => t.name === 'build_blueprint');
  const result = await build.execute({ template: 'custom', originX: 3, originY: 65, originZ: 0,
    blocks: Array.from({ length: 9 }, (_, dy) => ({ dx: 0, dy, dz: 0, block: dy % 2 ? 'bricks' : 'stone' })) }, { bot });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(result.verifiedCount, 9);
  assert.equal(result.failedCount, 0); assert.equal(bot.walked, 0); assert.ok(bot.entity.position.y > 65);
});

test('creative repairs select matching materials from an empty inventory', async () => {
  const { bot, config } = fixture();
  const edit = createBuildingTools({ config }).find(t => t.name === 'edit_structure');
  const result = await edit.execute({ operations: [{ op: 'place', block: 'bricks', x: 3, y: 65, z: 0 }] }, { bot });
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.placedCount, 1);
  assert.deepEqual(result.missingMaterials, {}); assert.equal(bot.walked, 0);
});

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

test('creative placement still requires adjacent support and actual server block confirmation', async () => {
  const { bot, config } = fixture();
  const place = createBuildingTools({ config }).find(t => t.name === 'place_block');
  let result = await place.execute({ blockType: 'stone', x: 2, y: 68, z: 0 }, { bot });
  assert.equal(result.errorCode, 'NO_REFERENCE_BLOCK');
  bot.placeBlock = async () => {};
  result = await place.execute({ blockType: 'stone', x: 2, y: 65, z: 0 }, { bot });
  assert.equal(result.ok, false); assert.equal(result.errorCode, 'PLACEMENT_NOT_VERIFIED');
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

test('creative move_to and equip_item use mode-specific controls and explicit selection is survival-gated', async () => {
  const { bot, config } = fixture();
  await createMovementTools({ config }).find(t => t.name === 'move_to').execute({ x: 0.5, y: 68, z: 0.5 }, { bot });
  const tools = createInventoryTools({ config });
  assert.equal((await tools.find(t => t.name === 'equip_item').execute({ itemName: 'diamond_pickaxe' }, { bot })).ok, true);
  assert.equal(bot.heldItem.name, 'diamond_pickaxe'); assert.equal(bot.walked, 0);
  bot.game.gameMode = 'survival';
  assert.equal((await tools.find(t => t.name === 'creative_get_item').execute({ itemName: 'bricks' }, { bot })).errorCode, 'CREATIVE_REQUIRED');
});

test('live mode is visible to planning and creative tasks do not get survival gathering steps', async () => {
  const { bot, config } = fixture(); bot.health = 1; bot.food = 1;
  const state = buildCompactPromptState(bot, config);
  assert.equal(state.gameMode, 'creative'); assert.equal(state.capabilities.unlimitedMaterials, true);
  assert.equal(evaluateSurvivalState(bot, config).shouldRetreat, false);
  assert.equal(evaluateSurvivalState(bot, config).isLowFood, false);
  const planner = new Planner({ config });
  const plan = await planner.decomposeObjective({ instruction: 'build a tower', stateSnapshot: state });
  assert.ok(plan.some(s => s.type === 'build')); assert.ok(!plan.some(s => s.type === 'gather'));
  assert.match(buildContextPrompt({ instruction: 'build a tower', stateSnapshot: state }), /CURRENT MODE OVERRIDE: CREATIVE/);
  bot.game.gameMode = 'survival';
  assert.equal(evaluateSurvivalState(bot, config).shouldRetreat, true);
  assert.equal(isCreative(bot), false);
});

test('creative schematic auto mode supplies materials, supports floating builds and gates mode changes', async t => {
  const fs = require('node:fs/promises'), path = require('node:path'), nbt = require('prismarine-nbt');
  const { LIBRARY } = require('../src/builder/schematic-library');
  const filename = `test-creative-${process.pid}.schem`, file = path.join(LIBRARY, filename);
  await fs.writeFile(file, nbt.writeUncompressed({ type: 'compound', name: 'Schematic', value: {
    Version: { type: 'int', value: 2 }, DataVersion: { type: 'int', value: 4189 },
    Width: { type: 'short', value: 1 }, Height: { type: 'short', value: 2 }, Length: { type: 'short', value: 1 },
    Palette: { type: 'compound', value: { 'minecraft:stone': { type: 'int', value: 0 }, 'minecraft:bricks': { type: 'int', value: 1 } } },
    BlockData: { type: 'byteArray', value: [0, 1] },
  } }));
  t.after(() => fs.unlink(file));
  const { bot, config, world } = fixture();
  world.set(new Vec3(1, 70, 0).toString(), 'stone'); // Side anchor; no foundation below origin.
  const tools = createSchematicTools({ config }), inspect = tools.find(t => t.name === 'inspect_schematic'), build = tools.find(t => t.name === 'build_schematic');
  const preview = await inspect.execute({ filename, originX: 2, originY: 70, originZ: 0 }, { bot });
  assert.equal(preview.mode, 'creative'); assert.equal(preview.buildable, true);
  assert.equal(preview.area.airBelowCount, 1); assert.deepEqual(preview.materials.missing, {});
  const result = await build.execute({ planId: preview.planId }, { bot });
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.remainingBlocks, 0);
  bot.game.gameMode = 'survival'; bot.emit('game');
  assert.equal((await build.execute({ planId: preview.planId }, { bot })).errorCode, 'CREATIVE_REQUIRED');
});

test('creative placement does not claim a wrong directional state as verified', async () => {
  const { bot, config } = fixture();
  const result = await BlueprintEngine.executeBlueprint(bot, new Vec3(2, 65, 0), { name: 'stairs', blocks: [
    { dx: 0, dy: 0, dz: 0, block: 'oak_stairs', properties: { facing: 'east' } },
  ] }, { config });
  assert.equal(bot.sent, 1); assert.equal(result.complete, false); assert.equal(result.verifiedCount, 0);
});

test('the experience-brain emergency gate allows creative construction but still blocks low-health survival', async () => {
  const { bot, config } = fixture(); bot.health = 1;
  const brain = { enabled: true, dead: false, _safe: fn => fn(), beginAction() {}, finishAction() {} };
  const registry = new ToolRegistry({ config, brain });
  registry.registerMany(createBuildingTools({ config }));
  const args = { blockType: 'stone', x: 2, y: 65, z: 0 };
  assert.equal((await registry.executeTool('place_block', args, { bot })).ok, true);
  bot.game.gameMode = 'survival';
  assert.equal((await registry.executeTool('place_block', { ...args, x: 3 }, { bot })).errorCode, 'SURVIVAL_EMERGENCY');
});

test('creative can break ore bare-handed without harvest tiers or inventory drops', async () => {
  const { bot, world, config } = fixture(); const pos = new Vec3(2, 65, 0);
  world.set(pos.toString(), 'diamond_ore');
  const read = bot.blockAt;
  bot.blockAt = p => ({ ...read(p), canHarvest: () => false, digTime: () => Infinity });
  bot.tool = { equipForBlock: async () => { throw Error('Must not require a creative mining tool'); } };
  const mine = createMiningTools({ config }).find(t => t.name === 'mine_block');
  const result = await mine.execute({ x: 2, y: 65, z: 0 }, { bot });
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.dropsExpected, false);
  assert.equal(bot.blockAt(pos).name, 'air'); assert.equal(bot.inventory.items().length, 0);
  world.set(pos.toString(), 'diamond_ore'); bot.game.gameMode = 'survival';
  const survival = await mine.execute({ x: 2, y: 65, z: 0 }, { bot });
  assert.equal(survival.errorCode, 'INSUFFICIENT_TOOL_TIER');
});

test('creative swaps blocking weapons for an ordinary item before breaking, including repair clearing', async () => {
  const { bot, world, config } = fixture(), pos = new Vec3(2, 65, 0);
  bot.inventory.slots[36] = { name: 'diamond_sword', count: 1 };
  bot.inventory.slots[37] = { name: 'dirt', count: 1 };
  bot.heldItem = bot.inventory.slots[36];
  await equipBestToolForBlock(bot, { name: 'obsidian', canHarvest: () => false });
  assert.equal(bot.heldItem.name, 'dirt'); assert.equal(bot.inventory.slots[36].name, 'diamond_sword');
  bot.heldItem = bot.inventory.slots[36]; world.set(pos.toString(), 'stone');
  bot.dig = async block => { assert.equal(bot.heldItem.name, 'dirt'); world.set(block.position.toString(), 'air'); };
  const result = await createBuildingTools({ config }).find(t => t.name === 'edit_structure')
    .execute({ operations: [{ op: 'clear', x: 2, y: 65, z: 0 }] }, { bot });
  assert.equal(result.clearedCount, 1); assert.equal(result.ok, true);
});

test('creative destruction does not pretend to collect drops or succeed without a changed block', async () => {
  const { bot, world, config } = fixture(); world.set(new Vec3(2, 65, 0).toString(), 'diamond_ore');
  const tools = createMiningTools({ config });
  const collection = await tools.find(t => t.name === 'collect_blocks').execute({ blockType: 'diamond_ore', count: 8 }, { bot });
  assert.equal(collection.errorCode, 'CREATIVE_NO_DROPS');
  assert.equal(bot.blockAt(new Vec3(2, 65, 0)).name, 'diamond_ore');
  bot.dig = async () => {};
  const rejected = await tools.find(t => t.name === 'mine_block').execute({ x: 2, y: 65, z: 0 }, { bot });
  assert.equal(rejected.ok, false); assert.equal(rejected.errorCode, 'DIG_FAILED');
});

test('creative mining flies to high blocks, keeps break protections, and stops when cancelled', async () => {
  const { bot, world, config } = fixture(), pos = new Vec3(2, 74, 0);
  world.set(pos.toString(), 'stone');
  const tool = createMiningTools({ config }).find(t => t.name === 'mine_block');
  assert.equal((await tool.execute({ x: 2, y: 74, z: 0 }, { bot })).ok, true);
  assert.ok(bot.entity.position.y > 65); assert.equal(bot.walked, 0);
  world.set(pos.toString(), 'stone'); config.safety.allowBlockBreaking = false;
  assert.equal((await tool.execute({ x: 2, y: 74, z: 0 }, { bot })).errorCode, 'BREAK_NOT_PERMITTED');
  config.safety.allowBlockBreaking = true;
  const controller = new AbortController(); controller.abort();
  assert.equal((await tool.execute({ x: 2, y: 74, z: 0 }, { bot, abortSignal: controller.signal })).errorCode, 'CANCELLED');
  assert.equal(bot.blockAt(pos).name, 'stone');
});

test('creative batch excavation clears a vein without tools, ground travel or claimed item gains', async () => {
  const { bot, world, config } = fixture();
  for (const x of [2, 3]) world.set(new Vec3(x, 65, 0).toString(), 'diamond_ore');
  bot.findBlock = () => bot.blockAt(new Vec3(2, 65, 0));
  bot.tool = { equipForBlock: async () => { throw Error('Creative must not ask for a mining tool'); } };
  const result = await createMiningTools({ config }).find(t => t.name === 'excavate_pattern')
    .execute({ pattern: 'vein', blockType: 'diamond_ore', maxBlocks: 2 }, { bot });
  assert.equal(result.ok, true); assert.equal(result.minedCount, 2);
  assert.equal(bot.inventory.items().length, 0); assert.equal(bot.walked, 0);
});

test('creative repair clearing cannot succeed if the server keeps the block', async () => {
  const { bot, world, config } = fixture(); world.set(new Vec3(2, 65, 0).toString(), 'stone');
  bot.dig = async () => {};
  const result = await createBuildingTools({ config }).find(t => t.name === 'edit_structure')
    .execute({ operations: [{ op: 'clear', x: 2, y: 65, z: 0 }] }, { bot });
  assert.equal(result.ok, false); assert.equal(result.clearedCount, 0); assert.equal(result.failedCount, 1);
});

test('creative background reflexes leave building work alone despite hunger, low health and threats', async () => {
  const { createDefaultSmartBrain } = require('../src/brain/sbl-behaviours');
  const { ACTIVITIES } = require('../src/brain/smart-brain');
  const { bot, config } = fixture(); let emergency = 0, changedControls = 0;
  bot.health = 1; bot.food = 1; bot.entity.isInWater = true; bot.entity.isInLava = true;
  bot.entities = { 2: { id: 2, name: 'creeper', type: 'hostile', position: bot.entity.position.offset(2, 0, 0) } };
  bot.setControlState = () => { changedControls++; };
  const brain = createDefaultSmartBrain({ config, getTask: () => ({ instruction: 'build a tower' }),
    survivalManager: { handleCriticalHealth: async () => { emergency++; } }, now: () => 10000 });
  brain.attachBot(bot);
  assert.equal(brain.tick(10000, { force: true }).activity, ACTIVITIES.WORK);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(emergency, 0); assert.equal(changedControls, 0);
  bot.game.gameMode = 'survival';
  assert.equal(brain.tick(11000, { force: true }).activity, ACTIVITIES.SURVIVAL);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(emergency, 1);
});

test('creative background paths cannot dig blocks or place access scaffolding; survival restores settings', () => {
  const { configureBotMovements } = require('../src/bot/plugins');
  const { bot, config } = fixture(); bot.pathfinder.setMovements = value => { bot.pathfinder.movements = value; };
  const movements = configureBotMovements(bot, { config });
  assert.equal(movements.canDig, false); assert.equal(movements.allow1by1towers, false);
  assert.deepEqual(movements.scafoldingBlocks, []);
  bot.game.gameMode = 'survival'; bot.emit('game');
  assert.equal(movements.canDig, config.safety.allowBlockBreaking); assert.equal(movements.allow1by1towers, true);
  assert.ok(movements.scafoldingBlocks.length > 0);
  bot.game.gameMode = 'creative'; bot.emit('game');
  assert.equal(movements.canDig, false); assert.deepEqual(movements.scafoldingBlocks, []);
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
