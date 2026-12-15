'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { createBuildingTools } = require('../src/tools/building');
const { BlueprintEngine } = require('../src/planning/blueprint-engine');

test('In-progress build stays anchored to original site, avoids self-conflict, and counts only remaining materials on resume', async () => {
  const cfg = buildConfig({});
  const mem = new MemoryManager(':memory:');
  const tools = Object.fromEntries(createBuildingTools({ config: cfg, memoryManager: mem }).map((t) => [t.name, t]));

  const world = new Map();
  let oakPlanksCount = 2; // Enough for partial start (3-block custom build; 1 block missing until gathered)
  const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;

  const bot = {
    version: '1.21.4',
    game: { gameMode: 'survival', dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 3) },
    pathfinder: {
      setMovements: () => {},
      goto: async (goal) => {
        bot.entity.position = new Vec3(goal.x ?? 0, goal.y ?? 64, (goal.z ?? 0) + 2);
      },
    },
    inventory: {
      items: () => (oakPlanksCount > 0 ? [{ name: 'oak_planks', count: oakPlanksCount }] : []),
    },
    blockAt: (p) => {
      const k = key(p);
      if (world.has(k)) return { name: world.get(k), boundingBox: 'block', position: p };
      if (Math.floor(p.y) === 63) return { name: 'grass_block', boundingBox: 'block', position: p };
      return { name: 'air', boundingBox: 'empty', position: p };
    },
    equip: async () => {},
    placeBlock: async (ref, face) => {
      const target = ref.position.plus(face);
      if (oakPlanksCount <= 0) throw new Error('Out of planks');
      world.set(key(target), 'oak_planks');
      oakPlanksCount -= 1;
    },
  };

  const task = { instruction: 'build custom wall', progress: {} };
  const blocks = [
    { dx: 0, dy: 0, dz: 0, block: 'oak_planks' },
    { dx: 1, dy: 0, dz: 0, block: 'oak_planks' },
    { dx: 2, dy: 0, dz: 0, block: 'oak_planks' },
  ];

  // Pass 1: partial build places 2 of 3 blocks and pauses with 1 remaining
  const pass1 = await tools.build_blueprint.execute(
    { template: 'custom', name: 'wall3', originX: 0, originY: 64, originZ: 0, allowPartial: true, blocks },
    { bot, task }
  );
  assert.equal(pass1.verifiedCount, 2);
  assert.equal(pass1.remainingBlocks, 1);
  assert.deepEqual(task.progress.activeBuildSite.origin, { x: 0, y: 64, z: 0 });

  // Protected zone WAS registered for our partial build; bot walked away to chop trees
  bot.entity.position = new Vec3(40, 64, 40);
  oakPlanksCount = 1; // Only 1 plank left — enough ONLY because 2 blocks are already placed!

  // find_flat_build_site MUST lock onto the active in-progress site instead of picking (40, 64, 40)
  const siteCheck = await tools.find_flat_build_site.execute({}, { bot, task });
  assert.equal(siteCheck.resumedActiveBuild, true);
  assert.equal(siteCheck.bestSite.originX, 0);
  assert.equal(siteCheck.bestSite.originZ, 0);

  // Attempting to build at a DIFFERENT origin mid-progress is rejected
  const drifted = await tools.build_blueprint.execute(
    { template: 'custom', name: 'wall3', originX: 42, originY: 64, originZ: 42, blocks },
    { bot, task }
  );
  assert.equal(drifted.ok, false);
  assert.equal(drifted.errorCode, 'ACTIVE_BUILD_IN_PROGRESS');

  // Resuming without explicit origin re-anchors to (0,64,0), avoids PROTECTED_AREA_CONFLICT, and finishes with 1 plank!
  const pass2 = await tools.build_blueprint.execute(
    { template: 'custom', name: 'wall3', blocks },
    { bot, task }
  );
  assert.equal(pass2.ok, true);
  assert.equal(pass2.complete, true);
  assert.equal(pass2.verifiedCount, 3);
  assert.equal(task.progress.activeBuildSite, null);

  mem.close();
});

test('BlueprintEngine defers a temporarily blocked cell and still places reachable blocks in the same run', async () => {
  const world = new Map();
  const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const bot = {
    entity: { position: new Vec3(1, 64, 2) },
    inventory: { items: () => [{ name: 'oak_planks', count: 64 }] },
    blockAt: (p) => {
      const k = key(p);
      if (world.has(k)) return { name: world.get(k), boundingBox: 'block', position: p };
      if (Math.floor(p.x) === 0 && Math.floor(p.y) === 64 && Math.floor(p.z) === 0) {
        return { name: 'cobblestone', boundingBox: 'block', position: p };
      }
      if (Math.floor(p.y) === 63) return { name: 'stone', boundingBox: 'block', position: p };
      return { name: 'air', boundingBox: 'empty', position: p };
    },
    equip: async () => {},
    placeBlock: async (ref, face) => {
      const t = ref.position.plus(face);
      world.set(key(t), 'oak_planks');
    },
  };

  // Block 0 is occupied by cobblestone; previously that broke the loop immediately leaving blocks 1 & 2 unplaced!
  const result = await BlueprintEngine.executeBlueprint(bot, new Vec3(0, 64, 0), {
    name: 'three_blocks',
    blocks: [
      { dx: 0, dy: 0, dz: 0, block: 'oak_planks' },
      { dx: 1, dy: 0, dz: 0, block: 'oak_planks' },
      { dx: 2, dy: 0, dz: 0, block: 'oak_planks' },
    ],
  });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'BUILD_INCOMPLETE');
  assert.equal(result.verifiedCount, 2, 'Blocks 1 and 2 must still be placed despite block 0 being occupied');
  assert.equal(result.failedCount, 1);
});

test('Pre-placement MISSING_BUILD_MATERIALS and persistent MemoryManager anchor lock site across tasks, walking away, and completion', async () => {
  const { buildContextPrompt } = require('../src/ai/prompts');
  const { hydrateTaskBuildAnchor } = require('../src/planning/build-site-anchor');

  const cfg = buildConfig({});
  const mem = new MemoryManager(':memory:');
  const tools = Object.fromEntries(createBuildingTools({ config: cfg, memoryManager: mem }).map((t) => [t.name, t]));

  const world = new Map();
  let oakPlanksCount = 0;
  const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const bot = {
    version: '1.21.4',
    game: { gameMode: 'survival', dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 3) },
    pathfinder: {
      setMovements: () => {},
      goto: async (goal) => {
        const tx = goal.x ?? 0;
        const tz = goal.z ?? 0;
        bot.entity.position = new Vec3(tx, 64, tz + 2);
      },
    },
    inventory: {
      items: () => (oakPlanksCount > 0 ? [{ name: 'oak_planks', count: oakPlanksCount }] : []),
    },
    blockAt: (p) => {
      const k = key(p);
      if (world.has(k)) return { name: world.get(k), boundingBox: 'block', position: p };
      if (Math.floor(p.y) === 63) return { name: 'grass_block', boundingBox: 'block', position: p };
      return { name: 'air', boundingBox: 'empty', position: p };
    },
    equip: async () => {},
    placeBlock: async (ref, face) => {
      const target = ref.position.plus(face);
      if (oakPlanksCount <= 0) throw new Error('Out of planks');
      world.set(key(target), 'oak_planks');
      oakPlanksCount -= 1;
    },
  };

  const task1 = { instruction: 'build wooden house', progress: {} };
  const blocks = [
    { dx: 0, dy: 0, dz: 0, block: 'oak_planks' },
    { dx: 1, dy: 0, dz: 0, block: 'oak_planks' },
  ];

  // Even BEFORE 1st block is placed, MISSING_BUILD_MATERIALS anchors the chosen origin
  const noMats = await tools.build_blueprint.execute(
    { template: 'custom', name: 'house_a', originX: 10, originY: 64, originZ: 10, blocks },
    { bot, task: task1 }
  );
  assert.equal(noMats.errorCode, 'MISSING_BUILD_MATERIALS');
  assert.deepEqual(task1.progress.activeBuildSite.origin, { x: 10, y: 64, z: 10 });

  // Bot walks 100 blocks away to chop trees -> find_flat_build_site MUST still point to (10, 64, 10)
  bot.entity.position = new Vec3(110, 64, 10);
  const anchoredSite = await tools.find_flat_build_site.execute({}, { bot, task: task1 });
  assert.equal(anchoredSite.resumedActiveBuild, true);
  assert.equal(anchoredSite.bestSite.originX, 10);

  // Place 1 block partially so build is committed into persistent SQLite MemoryManager
  oakPlanksCount = 1;
  const partial = await tools.build_blueprint.execute(
    { template: 'custom', name: 'house_a', originX: 10, originY: 64, originZ: 10, allowPartial: true, blocks },
    { bot, task: task1 }
  );
  assert.equal(partial.verifiedCount, 1);
  assert.equal(mem.getActiveBuildSite('overworld').committed, true);

  // Bot restarts / gets a NEW follow-up user task ("finish the house") while still 100 blocks away
  bot.entity.position = new Vec3(110, 64, 10);
  const task2 = { instruction: 'finish the house', progress: {} };
  const hydrated = hydrateTaskBuildAnchor({ task: task2, memoryManager: mem, dimension: 'overworld' });
  assert.deepEqual(hydrated.origin, { x: 10, y: 64, z: 10 });

  // MemoryManager + Prompt surface the active build anchor clearly to the brain
  const memCtx = mem.getRelevantContext({ query: task2.instruction, position: bot.entity.position, dimension: 'overworld' });
  assert.ok(memCtx.activeBuildSite);
  const promptText = buildContextPrompt({ instruction: task2.instruction, memoryContext: memCtx, activeBuildSite: hydrated });
  assert.match(promptText, /ACTIVE BUILD ANCHOR/);
  assert.match(promptText, /\(10, 64, 10\)/);

  // Resuming from 100 blocks away walks back automatically and completes cleanly
  oakPlanksCount = 1;
  const resumed = await tools.build_blueprint.execute(
    { template: 'custom', name: 'house_a', blocks },
    { bot, task: task2 }
  );
  assert.equal(resumed.complete, true);
  assert.equal(mem.getActiveBuildSite('overworld'), null);

  // Explicit relocation clears persisted build anchor if user wants a different spot
  mem.setActiveBuildSite({ template: 'house', blueprintName: 'house', origin: { x: 50, y: 64, z: 50 }, remainingBlocks: 10, committed: true });
  const task3 = { instruction: 'abandon the build and build a house somewhere else', progress: {} };
  assert.equal(hydrateTaskBuildAnchor({ task: task3, memoryManager: mem, dimension: 'overworld' }), null);
  assert.equal(mem.getActiveBuildSite('overworld'), null);

  mem.close();
});

test('Schematic inspections lowercase protected-zone self-check and keep active origin across tasks', async (t) => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const nbt = require('prismarine-nbt');
  const { LIBRARY } = require('../src/builder/schematic-library');
  const { createSchematicTools } = require('../src/tools/schematics');

  const filename = `Test-UpperCase-${process.pid}.schem`;
  const file = path.join(LIBRARY, filename);
  await fs.writeFile(
    file,
    nbt.writeUncompressed({
      type: 'compound',
      name: 'Schematic',
      value: {
        Version: { type: 'int', value: 2 },
        DataVersion: { type: 'int', value: 4189 },
        Width: { type: 'short', value: 2 },
        Height: { type: 'short', value: 1 },
        Length: { type: 'short', value: 1 },
        Palette: { type: 'compound', value: { 'minecraft:oak_planks': { type: 'int', value: 0 } } },
        BlockData: { type: 'byteArray', value: [0, 0] },
      },
    })
  );
  t.after(() => fs.unlink(file).catch(() => {}));

  const cfg = buildConfig({});
  const mem = new MemoryManager(':memory:');
  const tools = Object.fromEntries(createSchematicTools({ config: cfg, memoryManager: mem }).map((t) => [t.name, t]));
  const world = new Map();
  const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const bot = {
    version: '1.21.4',
    game: { gameMode: 'survival', dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 3) },
    pathfinder: { setMovements: () => {}, goto: async () => {} },
    inventory: { items: () => [{ name: 'oak_planks', count: 1 }] },
    blockAt: (p) => {
      const k = key(p);
      if (world.has(k)) return { name: world.get(k), boundingBox: 'block', position: p };
      if (Math.floor(p.y) === 63) return { name: 'grass_block', boundingBox: 'block', position: p };
      return { name: 'air', boundingBox: 'empty', position: p };
    },
    equip: async () => {},
    placeBlock: async (ref, face) => {
      world.set(key(ref.position.plus(face)), 'oak_planks');
    },
  };

  // Register our own lowercase protected zone for the uppercase schematic name, and place 1 of 2 blocks
  world.set('0,64,0', 'oak_planks');
  mem.addProtectedZone({
    name: `build_${filename}_0_64_0`,
    dimension: 'overworld',
    min: new Vec3(0, 64, 0),
    max: new Vec3(1, 64, 0),
    reason: 'Constructed schematic',
  });

  const task = { instruction: `build ${filename}`, progress: {} };
  const preview = await tools.inspect_schematic.execute({ filename, originX: 0, originY: 64, originZ: 0 }, { bot, task });
  assert.equal(preview.conflictCount, 0, 'Lowercased ownZonePrefix must not flag own placed schematic blocks as Protected');
  assert.equal(preview.missingCount, 1);

  const built = await tools.build_schematic.execute({ planId: preview.planId }, { bot, task });
  assert.equal(built.ok, true);
  assert.equal(mem.getActiveBuildSite('overworld'), null);

  mem.close();
});

