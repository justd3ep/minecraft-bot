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

test('creative placement still requires adjacent support and actual server block confirmation', async () => {
  const { bot, config } = fixture();
  const place = createBuildingTools({ config }).find(t => t.name === 'place_block');
  let result = await place.execute({ blockType: 'stone', x: 2, y: 68, z: 0 }, { bot });
  assert.equal(result.errorCode, 'NO_REFERENCE_BLOCK');
  bot.placeBlock = async () => {};
  result = await place.execute({ blockType: 'stone', x: 2, y: 65, z: 0 }, { bot });
  assert.equal(result.ok, false); assert.equal(result.errorCode, 'PLACEMENT_NOT_VERIFIED');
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

test('clearBody detects 1.5-tall walls below feet and flyTo sends abilities + aborts fast on rubberband', async () => {
  const { bot } = fixture();
  const packets = [];
  bot.abilities = { mayFly: true, flying: false };
  bot._client = { write(name, payload) { packets.push({ name, payload }); } };
  const baseBlockAt = bot.blockAt.bind(bot);
  const wallPos = new Vec3(2, 65, 0);
  bot.blockAt = (p) => {
    const at = p.floored();
    if (at.equals(wallPos)) {
      return { name: 'stone_brick_wall', position: at, boundingBox: 'block', shapes: [[0.25, 0, 0.25, 0.75, 1.5, 0.75]], getProperties: () => ({}) };
    }
    return baseBlockAt(p);
  };
  assert.equal(clearBody(bot, new Vec3(2.5, 66, 0.5)), false, 'Position directly above 1.5-tall wall must be rejected');
  assert.equal(clearBody(bot, new Vec3(2.5, 67, 0.5)), true, 'Hovering 2 blocks above wall base is clear');

  const rubberbandBot = fixture().bot;
  rubberbandBot.abilities = { mayFly: true, flying: false };
  rubberbandBot._client = { write(name, payload) { packets.push({ name, payload }); } };
  const fixedPos = new Vec3(0.5, 65, 0.5);
  let blockedAt = Date.now();
  await assert.rejects(
    flyTo(
      Object.assign(rubberbandBot, {
        entity: {
          get position() { return fixedPos.clone(); },
          set position(_) {},
          velocity: new Vec3(0, 0, 0),
        },
      }),
      new Vec3(0.5, 72, 0.5),
      { timeoutMs: 25000 }
    ),
    { code: 'FLIGHT_BLOCKED' }
  );
  assert.ok(Date.now() - blockedAt < 4000, 'Rubber-banded flight must fail fast instead of burning full 25s timeout');
  assert.ok(packets.some((p) => p.name === 'abilities' && p.payload.flags === 2));
});

test('reachBuildTarget hovers above 1.5-tall walls and blueprint defers isolated unreachable blocks safely', async () => {
  const { reachBuildTarget } = require('../src/bot/creative');
  const { bot, world, config } = fixture();
  const baseBlockAt = bot.blockAt.bind(bot);
  const wallPos = new Vec3(10, 65, 0);
  // Surround (10, 65, 0) with 1.5-tall walls at all level-0 / +1 side offsets so only elevated >=67 offsets are clear
  for (const [dx, dz] of [[-2, 0], [2, 0], [0, 2], [0, -2]]) {
    world.set(new Vec3(wallPos.x + dx, 65, wallPos.z + dz).toString(), 'stone_brick_wall');
  }
  bot.blockAt = (p) => {
    const blk = baseBlockAt(p);
    if (blk.name === 'stone_brick_wall') {
      return { ...blk, shapes: [[0.25, 0, 0.25, 0.75, 1.5, 0.75]] };
    }
    return blk;
  };
  await reachBuildTarget(bot, wallPos, { config });
  assert.ok(bot.entity.position.y >= 67, `Expected elevated hover >= 67 above adjacent walls, got y=${bot.entity.position.y}`);

  // Also test BlueprintEngine defers an isolated unreachable block once to still place the reachable blocks
  const bpFixture = fixture();
  bpFixture.world.set(new Vec3(1, 64, 0).toString(), 'stone');
  bpFixture.world.set(new Vec3(3, 64, 0).toString(), 'stone');
  // Surrounded cell at (1, 65, 0) can't be stood at/reached if we mock clearBody-blocking enclosure via world blocks around all offsets of (1,65,0) except we test reachable block (3,65,0) first
  const bpBaseBlockAt = bpFixture.bot.blockAt.bind(bpFixture.bot);
  const blockedCenter = new Vec3(20, 65, 0);
  for (let dx = -3; dx <= 3; dx++) {
    for (let dy = 0; dy <= 3; dy++) {
      for (let dz = -3; dz <= 3; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        if (dy === -1) continue;
        bpFixture.world.set(new Vec3(blockedCenter.x + dx, blockedCenter.y + dy, blockedCenter.z + dz).toString(), 'stone');
      }
    }
  }
  const bpResult = await BlueprintEngine.executeBlueprint(
    bpFixture.bot,
    new Vec3(0, 65, 0),
    {
      name: 'defer_test',
      blocks: [
        { dx: blockedCenter.x, dy: 0, dz: 0, block: 'stone' },
        { dx: 3, dy: 0, dz: 0, block: 'bricks' },
      ],
    },
    { config: bpFixture.config }
  );
  assert.equal(bpResult.ok, false);
  assert.equal(bpResult.placed, 1, 'Reachable brick block should still be placed after deferring unreachable stone block');
  assert.equal(bpBaseBlockAt(new Vec3(3, 65, 0)).name, 'bricks');

  // Also check ToolRegistry reports explicit timeout duration instead of misleading world-context message
  const registry = new ToolRegistry({ config });
  registry.register({
    name: 'slow_test_tool',
    category: 'system',
    timeoutMs: 80,
    requiresBot: false,
    parameters: { type: 'object', properties: {} },
    execute: (_args, { abortSignal }) => new Promise((_, reject) => {
      abortSignal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'CANCELLED' })), { once: true });
    }),
  });
  const timedOut = await registry.executeTool('slow_test_tool', {}, {});
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.errorCode, 'TOOL_TIMEOUT');
  assert.match(timedOut.error, /timed out after 80ms/i);
});

test('blueprint auto-scaffolds floating corner stairs, cleans temp support, and place_block supports facing/half', async () => {
  const { bot, world, config } = fixture();
  const baseBlockAt = bot.blockAt.bind(bot);
  const propsMap = new Map();
  bot.look = async (yaw) => { bot.entity.yaw = yaw; };
  bot._placeBlockWithOptions = async (ref, face, opts = {}) => {
    const p = ref.position.plus(face);
    assert.ok(bot.entity.position.offset(0, 1.62, 0).distanceTo(ref.position.offset(0.5, 0.5, 0.5).plus(face.scaled(0.5))) <= 4.5);
    world.set(p.toString(), bot.heldItem.name);
    const yaw = bot.entity.yaw ?? 0;
    const facing = Math.abs(yaw - Math.PI) < 0.2 ? 'south' : Math.abs(yaw) < 0.2 ? 'north' : yaw < 0 ? 'east' : 'west';
    propsMap.set(p.toString(), { facing, half: opts.half || 'bottom' });
  };
  bot.blockAt = (p) => {
    const blk = baseBlockAt(p);
    const props = propsMap.get(blk.position.toString()) || {};
    return { ...blk, getProperties: () => props };
  };

  // Floating spiral stair at (3, 66, 5) with air at (3, 65, 5) above ground stone (3, 64, 5)
  const bp = await BlueprintEngine.executeBlueprint(
    bot,
    new Vec3(0, 65, 0),
    {
      name: 'floating_stair_test',
      blocks: [
        { dx: 4, dy: 0, dz: 4, block: 'stone_bricks' },
        { dx: 4, dy: 1, dz: 4, block: 'stone_bricks' },
        { dx: 3, dy: 1, dz: 5, block: 'stone_brick_stairs', properties: { facing: 'north', half: 'bottom' } },
      ],
    },
    { config }
  );
  assert.equal(bp.complete, true, JSON.stringify(bp));
  assert.equal(bp.verifiedCount, 3);
  assert.equal(world.get('(3, 66, 5)'), 'stone_brick_stairs');
  assert.equal(propsMap.get('(3, 66, 5)')?.facing, 'north');
  assert.equal(world.get('(3, 65, 5)'), 'air', 'Temporary scaffold must be removed cleanly');

  const placeTool = createBuildingTools({ config }).find(t => t.name === 'place_block');
  world.set('(2, 66, 2)', 'stone'); // A top stair needs a ceiling face or a side face.
  const manual = await placeTool.execute({ blockType: 'stone_brick_stairs', x: 2, y: 65, z: 2, facing: 'east', half: 'top' }, { bot });
  assert.equal(manual.ok, true);
  assert.equal(propsMap.get('(2, 65, 2)')?.facing, 'east');
  assert.equal(propsMap.get('(2, 65, 2)')?.half, 'top');
});

test('creative move_to handles integer corners near walls, mine_block clears unprotected cover for buried targets, and scan_structure handles larger footprints', async () => {
  const { createPerceptionTools } = require('../src/tools/perception');
  const { bot, world, config } = fixture();
  // Real raycast so enclosed buried targets genuinely lack sightline until cover is broken
  bot.world = {
    raycast(eye, dir, maxDist) {
      for (let d = 0.2; d <= maxDist; d += 0.2) {
        const p = eye.plus(dir.scaled(d));
        const b = bot.blockAt(p);
        if (b && b.boundingBox === 'block') return b;
      }
      return null;
    },
  };
  // Place solid stone_bricks at (4, 65, 0) right next to open air (5, 65, 0)
  world.set(new Vec3(4, 65, 0).toString(), 'stone_bricks');
  const moveTool = createMovementTools({ config }).find(t => t.name === 'move_to');
  const moved = await moveTool.execute({ x: 5, y: 65, z: 0, range: 1.5 }, { bot });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.ok(bot.entity.position.distanceTo(new Vec3(5.5, 65, 0.5)) <= 1.5);

  // Underground buried dirt at (10, 64, 0): protected stone_bricks on top (10,65,0), grass_block on side (11,64,0)
  world.set(new Vec3(10, 64, 0).toString(), 'dirt');
  world.set(new Vec3(10, 65, 0).toString(), 'stone_bricks');
  world.set(new Vec3(11, 64, 0).toString(), 'grass_block');
  world.set(new Vec3(9, 64, 0).toString(), 'dirt');
  world.set(new Vec3(10, 64, 1).toString(), 'dirt');
  world.set(new Vec3(10, 64, -1).toString(), 'dirt');
  const memoryManager = {
    isProtectedPosition(p) {
      return p.floored().equals(new Vec3(10, 65, 0))
        ? { protected: true, reason: 'castle stair' }
        : { protected: false };
    },
  };
  const mineTool = createMiningTools({ config, memoryManager }).find(t => t.name === 'mine_block');
  const mined = await mineTool.execute({ x: 10, y: 64, z: 0 }, { bot });
  assert.equal(mined.ok, true, JSON.stringify(mined));
  assert.equal(bot.blockAt(new Vec3(10, 64, 0)).name, 'air', 'Original buried dirt should be cleared once');
  assert.equal(bot.blockAt(new Vec3(10, 65, 0)).name, 'stone_bricks', 'Protected structure above must remain untouched');

  // Verify scan_structure accepts 26x14x26 castle-sized bounds without INVALID_STRUCTURE_BOUNDS
  const scanTool = createPerceptionTools({ config }).find(t => t.name === 'scan_structure');
  const scan = await scanTool.execute({ minX: 0, maxX: 25, minY: 64, maxY: 77, minZ: 0, maxZ: 25, maxLayers: 14 }, { bot });
  assert.equal(scan.ok, true, JSON.stringify(scan));
});

test('edit_structure batches large floors with continue_project and creative blueprint auto-clears natural dirt/ores', async () => {
  const { MemoryManager } = require('../src/memory/memory-manager');
  const { createProjectTools } = require('../src/tools/projects');
  const { bot, world, config } = fixture();
  config.safety.projectBatchPlacements = 4;
  const mem = new MemoryManager(':memory:');
  const editTool = createBuildingTools({ config, memoryManager: mem }).find(t => t.name === 'edit_structure');
  const contTool = createProjectTools({ config, memoryManager: mem }).find(t => t.name === 'continue_project');
  const task = { id: 'batch-edit', instruction: 'build stone floor', progress: {} };

  const b1 = await editTool.execute({
    operations: [{ op: 'floor', block: 'stone_bricks', minX: 0, maxX: 3, minY: 65, maxY: 65, minZ: 0, maxZ: 1 }],
  }, { bot, task });
  assert.equal(b1.ok, true, JSON.stringify(b1));
  assert.equal(b1.status, 'in_progress');
  assert.equal(b1.pauseReason, 'BATCH_LIMIT');
  assert.equal(b1.placedCount, 4);
  assert.equal(b1.remainingBlocks, 4);

  const b2 = await contTool.execute({ projectId: b1.projectId }, { bot, task });
  assert.equal(b2.complete, true, JSON.stringify(b2));
  assert.equal(b2.placedCount, 4);

  // Creative build_blueprint clears unprotected dirt, stone, and iron_ore in footprint automatically
  world.set(new Vec3(10, 65, 0).toString(), 'dirt');
  world.set(new Vec3(11, 65, 0).toString(), 'iron_ore');
  config.safety.projectBatchPlacements = 50;
  const buildTool = createBuildingTools({ config, memoryManager: mem }).find(t => t.name === 'build_blueprint');
  const res = await buildTool.execute({
    template: 'custom',
    originX: 10,
    originY: 65,
    originZ: 0,
    blocks: [
      { dx: 0, dy: 0, dz: 0, block: 'stone_bricks' },
      { dx: 1, dy: 0, dz: 0, block: 'stone_bricks' },
    ],
  }, { bot });
  assert.equal(res.complete, true, JSON.stringify(res));
  assert.equal(bot.blockAt(new Vec3(10, 65, 0)).name, 'stone_bricks');
  assert.equal(bot.blockAt(new Vec3(11, 65, 0)).name, 'stone_bricks');
  mem.close();
});

test('walls safety cap checks perimeter shell blocks instead of interior volume, and creative schematics auto-clear dirt/ores', async t => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const zlib = require('node:zlib');
  const nbt = require('prismarine-nbt');
  const { LIBRARY } = require('../src/builder/schematic-library');
  const { expandEditOperations } = require('../src/planning/structure-inspector');
  const { bot, world, config } = fixture();

  // 20x6x20 bounding volume is 2400 (> 1500), but actual perimeter shell is only 456 blocks
  const wallPlan = expandEditOperations(bot, [{
    op: 'walls', block: 'stone_bricks', pillarMaterial: 'dark_oak_log',
    minX: 0, maxX: 19, minY: 65, maxY: 70, minZ: 0, maxZ: 19,
  }], { maxOpBlocks: 1500 });
  assert.equal(wallPlan.placeTargets.length, 456);
  assert.equal(wallPlan.warnings.some(w => /exceeds/.test(w)), false);

  const hugeSolid = expandEditOperations(bot, [{
    op: 'floor', block: 'stone_bricks', minX: 0, maxX: 49, minY: 65, maxY: 65, minZ: 0, maxZ: 49,
  }], { maxOpBlocks: 1500 });
  assert.equal(hugeSolid.placeTargets.length, 0);
  assert.equal(hugeSolid.warnings.some(w => /2500 blocks.*exceeds 1500/.test(w)), true);

  // Creative inspect_schematic + build_schematic auto-clear natural dirt and iron_ore in footprint
  const filename = `test-creative-clear-${process.pid}.schem`;
  const file = path.join(LIBRARY, filename);
  await fs.writeFile(file, zlib.gzipSync(nbt.writeUncompressed({ type: 'compound', name: 'Schematic', value: {
    Version: { type: 'int', value: 2 },
    Width: { type: 'short', value: 2 },
    Height: { type: 'short', value: 1 },
    Length: { type: 'short', value: 1 },
    Palette: { type: 'compound', value: { 'minecraft:oak_planks': { type: 'int', value: 0 } } },
    BlockData: { type: 'byteArray', value: [0, 0] },
  } })));
  t.after(() => fs.unlink(file).catch(() => {}));

  world.set(new Vec3(10, 65, 0).toString(), 'dirt');
  world.set(new Vec3(11, 65, 0).toString(), 'iron_ore');
  const tools = createSchematicTools({ config });
  const inspect = tools.find(tool => tool.name === 'inspect_schematic');
  const build = tools.find(tool => tool.name === 'build_schematic');
  const preview = await inspect.execute({ filename, originX: 10, originY: 65, originZ: 0 }, { bot });
  assert.equal(preview.buildable, true, JSON.stringify(preview));
  const res = await build.execute({ planId: preview.planId }, { bot });
  assert.equal(res.complete, true, JSON.stringify(res));
  assert.equal(bot.blockAt(new Vec3(10, 65, 0)).name, 'oak_planks');
  assert.equal(bot.blockAt(new Vec3(11, 65, 0)).name, 'oak_planks');
});

test('doors require solid full support below and refuse stairs fast; single blueprint refusal defers without aborting valid blocks', async () => {
  const { bot, world, config } = fixture();
  const readDoor = bot.blockAt, placeDoor = bot.placeBlock;
  bot.blockAt = p => { const block = readDoor(p); return block.name.endsWith('_door') ? { ...block, getProperties: () => ({ facing: 'south', half: p.y === 67 ? 'upper' : 'lower' }) } : block; };
  bot.placeBlock = async (ref, face) => { await placeDoor(ref, face); if (bot.heldItem.name.endsWith('_door')) world.set(ref.position.plus(face).offset(0, 1, 0).toString(), bot.heldItem.name); };
  bot.look = async () => {};
  bot.waitForTicks = async () => {};
  world.set(new Vec3(2, 65, 0).toString(), 'cobblestone_stairs');
  const buildingTools = createBuildingTools({ config });
  const placeTool = buildingTools.find(tool => tool.name === 'place_block');
  const editTool = buildingTools.find(tool => tool.name === 'edit_structure');

  const badPlace = await placeTool.execute({ blockType: 'spruce_door', x: 2, y: 66, z: 0, facing: 'south' }, { bot });
  assert.equal(badPlace.ok, false);
  assert.equal(badPlace.errorCode, 'DOOR_SUPPORT_INVALID');
  assert.match(badPlace.error, /cobblestone_stairs/);
  assert.equal(bot.sent, 0);

  const badEdit = await editTool.execute({
    operations: [{ op: 'place', block: 'spruce_door', x: 2, y: 66, z: 0, facing: 'south' }],
  }, { bot });
  assert.equal(badEdit.ok, false);
  assert.equal(badEdit.errorCode, 'STRUCTURE_EDIT_INCOMPLETE');
  assert.equal(badEdit.failedSample[0].errorCode, 'DOOR_SUPPORT_INVALID');
  assert.equal(bot.sent, 0);

  // Valid full-block support places door cleanly
  const okPlace = await placeTool.execute({ blockType: 'spruce_door', x: 3, y: 66, z: 0, facing: 'south' }, { bot });
  // (3, 65, 0) is air by default, place support at (3, 65, 0) first
  assert.equal(okPlace.errorCode, 'DOOR_SUPPORT_INVALID');
  world.set(new Vec3(3, 65, 0).toString(), 'stone_bricks');
  const validPlace = await placeTool.execute({ blockType: 'spruce_door', x: 3, y: 66, z: 0, facing: 'south' }, { bot });
  assert.equal(validPlace.ok, true, JSON.stringify(validPlace));

  // Single cell server refusal in blueprint must defer instead of aborting remaining valid blocks
  const origPlace = bot.placeBlock.bind(bot);
  bot.placeBlock = async (ref, face) => {
    const dest = ref.position.plus(face);
    if (dest.x === 5 && dest.y === 65 && dest.z === 0) {
      throw new Error('Server refused to place stripped_spruce_log at (5, 65, 0): the block is still air');
    }
    return origPlace(ref, face);
  };
  const bpRes = await BlueprintEngine.executeBlueprint(bot, new Vec3(5, 65, 0), {
    name: 'defer_single_refusal',
    blocks: [
      { dx: 0, dy: 0, dz: 0, block: 'stripped_spruce_log' },
      { dx: 1, dy: 0, dz: 0, block: 'stone_bricks' },
      { dx: 2, dy: 0, dz: 0, block: 'stone_bricks' },
    ],
  }, { config });
  assert.equal(bpRes.ok, false);
  assert.equal(bpRes.placed, 2, 'Remaining valid blocks must still be placed when 1 block refuses');
  assert.equal(bpRes.verifiedCount, 2);
  assert.equal(bpRes.failedCount, 1);
});

test('reachBuildTarget descends from high above to close eye-level placement reach', async () => {
  const { reachBuildTarget } = require('../src/bot/creative');
  const { bot, config } = fixture();
  const target = new Vec3(5, 65, 0);
  const referenceBlock = bot.blockAt(new Vec3(5, 64, 0));
  const faceVector = new Vec3(0, 1, 0);
  bot.entity.position = new Vec3(5.5, 68, 0.5); // Hovering 3 blocks directly above target (eye at 69.62)

  await reachBuildTarget(bot, target, { referenceBlock, faceVector, config });
  const eye = bot.entity.position.offset(0, 1.62, 0);
  const hit = referenceBlock.position.offset(0.5, 0.5, 0.5).plus(faceVector.scaled(0.5));
  assert.ok(bot.entity.position.y <= 66, `Expected bot to descend to chest/step level (<= 66), got y=${bot.entity.position.y}`);
  assert.ok(eye.distanceTo(hit) <= 3.9, `Expected eye distance <= 3.9, got ${eye.distanceTo(hit)}`);
});

test('follow_player falls back to Creative flight on indoor NO_PATH while Survival preserves NO_PATH', async () => {
  const { bot, config } = fixture();
  bot.creative.flyTo = async (dest) => { bot.entity.position = dest.clone(); };
  bot.players = {
    Hero: { username: 'Hero', entity: { position: new Vec3(6.5, 70, 0.5) } },
  };
  bot.pathfinder.isMoving = () => false;
  bot.pathfinder.setGoal = () => {
    queueMicrotask(() => bot.emit('path_update', { status: 'noPath' }));
  };
  const followTool = createMovementTools({ config }).find((t) => t.name === 'follow_player');

  const creativeRes = await followTool.execute({ username: 'Hero', distance: 2.5, comeOnce: true }, { bot });
  assert.equal(creativeRes.ok, true);
  assert.equal(creativeRes.mode, 'arrived');
  assert.ok(bot.entity.position.distanceTo(bot.players.Hero.entity.position) <= 3);

  bot.game.gameMode = 'survival';
  await assert.rejects(
    () => followTool.execute({ username: 'Hero', distance: 2.5, comeOnce: true }, { bot }),
    (err) => err?.code === 'NO_PATH' || /safe route/i.test(err?.message || '')
  );
});
