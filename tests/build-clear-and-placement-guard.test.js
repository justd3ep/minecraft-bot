'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');

const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { createBuildingTools } = require('../src/tools/building');
const { createSchematicTools } = require('../src/tools/schematics');
const { ToolRegistry } = require('../src/tools/registry');
const { ToolCaller } = require('../src/ai/tool-caller');

function createWorldHarness({ withDig = true } = {}) {
  const world = new Map();
  const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const set = (x, y, z, name) => {
    const k = `${x},${y},${z}`;
    if (!name || name === 'air') world.delete(k);
    else world.set(k, name);
  };
  for (let x = -10; x <= 14; x++) {
    for (let z = -10; z <= 14; z++) {
      set(x, 63, z, 'grass_block');
    }
  }

  const inventory = [
    { name: 'oak_planks', count: 128 },
    { name: 'cobblestone', count: 128 },
    { name: 'dirt', count: 32 },
    { name: 'sugar_cane', count: 16 },
    { name: 'oak_log', count: 32 },
    { name: 'spruce_planks', count: 64 },
    { name: 'glass_pane', count: 32 },
    { name: 'glass', count: 16 },
    { name: 'oak_door', count: 4 },
    { name: 'crafting_table', count: 2 },
    { name: 'furnace', count: 2 },
    { name: 'chest', count: 2 },
    { name: 'torch', count: 16 },
    { name: 'iron_pickaxe', count: 1 },
    { name: 'iron_axe', count: 1 },
    { name: 'iron_shovel', count: 1 },
  ];

  const digOrder = [];
  const placedFaces = [];

  const bot = {
    version: '1.21.11',
    health: 20,
    food: 20,
    heldItem: null,
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    entities: {},
    inventory: {
      slots: Array(46).fill(null),
      items: () => inventory.filter((i) => i.count > 0),
    },
    blockAt: (p) => {
      const floored = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
      const name = world.get(key(floored)) || 'air';
      const isEmpty = ['air', 'short_grass', 'tall_grass', 'dandelion'].includes(name);
      return {
        name,
        position: floored,
        boundingBox: isEmpty ? 'empty' : 'block',
        getProperties: () => ({}),
      };
    },
    equip: async (item) => {
      bot.heldItem = item;
    },
    lookAt: async () => {},
    pathfinder: {
      goto: async (goal) => {
        if (Number.isFinite(goal?.x) && Number.isFinite(goal?.y) && Number.isFinite(goal?.z)) {
          bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
        }
      },
      setGoal: () => {},
    },
    ...(withDig
      ? {
          dig: async (block) => {
            digOrder.push({ pos: block.position.clone(), name: block.name });
            set(block.position.x, block.position.y, block.position.z, 'air');
          },
        }
      : {}),
    placeBlock: async (refBlock, faceVec) => {
      const target = refBlock.position.plus(faceVec);
      placedFaces.push({ target, ref: refBlock.position.clone(), face: faceVec.clone() });
      const item = bot.heldItem;
      if (item && item.count > 0) {
        set(target.x, target.y, target.z, item.name);
        item.count -= 1;
      }
    },
  };

  return { bot, world, set, digOrder, placedFaces };
}

test('place_block clears short_grass and switches support face when primary face fails', async () => {
  const { bot, world, set, digOrder, placedFaces } = createWorldHarness();
  const cfg = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test' });
  const tools = createBuildingTools({ config: cfg });
  const placeBlock = tools.find((t) => t.name === 'place_block');

  // Target (2, 64, 0) has short_grass AND solid neighbor at (1, 64, 0) + floor at (2, 63, 0).
  // Reject first click (bottom floor face 0,1,0) so place_block must retry second face (-1,0,0 -> ref 1,64,0 or 1,0,0)!
  set(2, 64, 0, 'short_grass');
  set(1, 64, 0, 'cobblestone');
  let callNum = 0;
  const origPlace = bot.placeBlock;
  bot.placeBlock = async (ref, face) => {
    callNum += 1;
    placedFaces.push({ ref: ref.position.clone(), face: face.clone() });
    if (callNum === 1) {
      // Simulate server silently rejecting placement from first face
      return;
    }
    const target = ref.position.plus(face);
    set(target.x, target.y, target.z, bot.heldItem.name);
  };

  const res = await placeBlock.execute({ blockType: 'oak_planks', x: 2, y: 64, z: 0 }, { bot });
  assert.equal(res.ok, true);
  assert.equal(world.get('2,64,0'), 'oak_planks');
  assert.equal(digOrder[0]?.name, 'short_grass');
  assert.equal(placedFaces.length, 2);
  assert.notEqual(
    placedFaces[0].face.toString(),
    placedFaces[1].face.toString(),
    'Retry must switch to an alternative adjacent support face'
  );
  bot.placeBlock = origPlace;
});

test('build_blueprint clears natural terrain obstacles top-down while preserving protected zones and matching blocks', async () => {
  const { bot, world, set, digOrder } = createWorldHarness();
  const cfg = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test' });
  const mem = new MemoryManager(':memory:');
  try {
    const tools = createBuildingTools({ config: cfg, memoryManager: mem });
    const buildBlueprint = tools.find((t) => t.name === 'build_blueprint');

    // Protected adjacent block just outside or tagged at (4, 64, 2) vs obstacles at (4, 65, 2) and (4, 64, 1)
    set(3, 64, 0, 'dirt');
    set(3, 65, 0, 'oak_leaves');
    set(3, 64, 1, 'oak_log');
    // Already matching cobblestone floor block at (3, 64, 2) must NOT be dug!
    set(3, 64, 2, 'cobblestone');

    const res = await buildBlueprint.execute(
      {
        template: 'custom',
        originX: 3,
        originY: 64,
        originZ: 0,
        blocks: [
          { dx: 0, dy: 0, dz: 0, block: 'oak_planks' },
          { dx: 0, dy: 1, dz: 0, block: 'oak_planks' },
          { dx: 0, dy: 0, dz: 1, block: 'oak_planks' },
          { dx: 0, dy: 0, dz: 2, block: 'cobblestone' },
        ],
      },
      { bot }
    );

    assert.equal(res.complete, true, JSON.stringify(res));
    // Verify top-down clearing: oak_leaves at y=65 cleared BEFORE dirt at y=64
    const leafIdx = digOrder.findIndex((d) => d.pos.y === 65 && d.name === 'oak_leaves');
    const dirtIdx = digOrder.findIndex((d) => d.pos.y === 64 && d.name === 'dirt');
    assert.ok(leafIdx >= 0 && dirtIdx >= 0 && leafIdx < dirtIdx, 'Area clearing must run top-down');
    assert.equal(
      digOrder.some((d) => d.pos.x === 3 && d.pos.y === 64 && d.pos.z === 2),
      false,
      'Matching blueprint blocks must not be destroyed during pre-build clear'
    );
    assert.equal(world.get('3,64,0'), 'oak_planks');
    assert.equal(world.get('3,65,0'), 'oak_planks');
    assert.equal(world.get('3,64,1'), 'oak_planks');
  } finally {
    mem.close();
  }
});

test('build_schematic with clearArea=true nukes stray site obstacles while respecting protected zones', async () => {
  const { bot, world, set, digOrder } = createWorldHarness();
  const cfg = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test' });
  const mem = new MemoryManager(':memory:');
  try {
    const tools = createSchematicTools({ config: cfg, memoryManager: mem });
    const inspect = tools.find((t) => t.name === 'inspect_schematic');
    const build = tools.find((t) => t.name === 'build_schematic');

    // Put a stray cobblestone obstacle in starter-cabin's interior (2, 65, 2)
    set(2, 65, 2, 'cobblestone');
    // And a protected block outside the footprint just in case
    set(-2, 64, -2, 'diamond_block');
    mem.addProtectedZone({ name: 'shrine', min: new Vec3(-2, 64, -2), max: new Vec3(-2, 64, -2), reason: 'Player shrine' });

    const preview = await inspect.execute(
      { filename: 'starter-cabin.schem', originX: 0, originY: 64, originZ: 0, mode: 'survival_best_effort' },
      { bot }
    );
    assert.equal(preview.ok, true);
    assert.ok(preview.conflictCount >= 1);

    const built = await build.execute({ planId: preview.planId, clearArea: true }, { bot });
    assert.equal(built.ok, true, JSON.stringify(built));
    assert.ok(digOrder.some((d) => d.pos.x === 2 && d.pos.y === 65 && d.pos.z === 2 && d.name === 'cobblestone'));
    assert.equal(world.get('-2,64,-2'), 'diamond_block');
  } finally {
    mem.close();
  }
});

test('BlueprintEngine does not loop endlessly on unplaceable cell and ToolCaller blocks repeated zero-progress loops', async () => {
  const { bot, set } = createWorldHarness();
  const cfg = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test', BUILD_PLACEMENT_DELAY_MS: '0' });
  const tools = createBuildingTools({ config: cfg });
  const buildBlueprint = tools.find((t) => t.name === 'build_blueprint');

  // Force placeBlock at (3, 64, 0) to silently fail on server forever -> must terminate cleanly, NOT loop forever
  let serverCalls = 0;
  bot.placeBlock = async () => {
    serverCalls += 1;
  };
  set(3, 63, 0, 'grass_block');

  const res = await buildBlueprint.execute(
    {
      template: 'custom',
      originX: 3,
      originY: 64,
      originZ: 0,
      blocks: [{ dx: 0, dy: 0, dz: 0, block: 'oak_planks' }],
    },
    { bot }
  );
  assert.equal(res.complete, false);
  assert.equal(res.failedCount, 1);
  assert.ok(serverCalls <= 4, `Expected bounded retries without infinite loop, got ${serverCalls}`);

  // Now check ToolCaller cuts off consecutive PLACEMENT_NOT_VERIFIED place_block retries after 2 calls
  const reg = new ToolRegistry({ config: cfg });
  let tcExecs = 0;
  reg.register({
    name: 'place_block',
    category: 'building',
    parameters: { type: 'object', properties: { blockType: { type: 'string' }, x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } } },
    execute: async () => {
      tcExecs += 1;
      return { ok: false, errorCode: 'PLACEMENT_NOT_VERIFIED', error: 'Not confirmed' };
    },
  });
  let llmRound = 0;
  const fakeOpenRouter = {
    getProviderConfig: () => ({ maxTokens: 500 }),
    chatCompletion: async () => {
      llmRound += 1;
      return {
        content: '',
        toolCalls: [{ id: `tc_${llmRound}`, name: 'place_block', arguments: { blockType: 'oak_planks', x: 3, y: 64, z: 0 } }],
        rawAssistantMessage: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: `tc_${llmRound}`, type: 'function', function: { name: 'place_block', arguments: '{"blockType":"oak_planks","x":3,"y":64,"z":0}' } }],
        },
      };
    },
  };
  const caller = new ToolCaller({ openrouter: fakeOpenRouter, registry: reg, config: cfg });
  const cycleRes = await caller.runCycle({
    systemPrompt: 'test',
    messages: [{ role: 'user', content: 'place a block' }],
    toolContext: { bot, task: { instruction: 'place oak plank', progress: {} } },
    maxToolCalls: 10,
  });
  assert.equal(cycleRes.status, 'blocked');
  assert.equal(cycleRes.errorCode, 'NO_PROGRESS');
  assert.equal(tcExecs, 2);
});

test('sugar_cane waits for dirt below even with adjacent walls and place_block rejects placing sugar_cane on air', async () => {
  const { bot, world, set, placedFaces } = createWorldHarness();
  const cfg = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test' });
  const tools = createBuildingTools({ config: cfg });
  const placeBlock = tools.find((t) => t.name === 'place_block');
  const buildBlueprint = tools.find((t) => t.name === 'build_blueprint');

  // Adjacent cobblestone wall next to (4, 65, 2) while (4, 64, 2) is AIR -> place_block must NOT click the side wall onto air!
  set(3, 65, 2, 'cobblestone');
  const blockedCane = await placeBlock.execute({ blockType: 'sugar_cane', x: 4, y: 65, z: 2 }, { bot });
  assert.equal(blockedCane.ok, false);
  assert.equal(blockedCane.errorCode, 'NO_REFERENCE_BLOCK');
  assert.match(blockedCane.error, /sugar_cane.*air.*dirt/i);
  assert.equal(world.get('4,65,2'), undefined);

  // Blueprint listing sugar_cane BEFORE dirt must automatically place dirt at dy=0 first, then sugar_cane at dy=1 & dy=2!
  placedFaces.length = 0;
  const orderPlaced = [];
  const origPlace = bot.placeBlock;
  bot.placeBlock = async (ref, face) => {
    orderPlaced.push({ name: bot.heldItem?.name, y: ref.position.y + face.y, faceY: face.y });
    return origPlace(ref, face);
  };

  const bpRes = await buildBlueprint.execute(
    {
      template: 'custom',
      originX: 4,
      originY: 64,
      originZ: 2,
      blocks: [
        { dx: 0, dy: 1, dz: 0, block: 'sugar_cane' },
        { dx: 0, dy: 2, dz: 0, block: 'sugar_cane' },
        { dx: 0, dy: 0, dz: 0, block: 'dirt' },
      ],
    },
    { bot }
  );

  assert.equal(bpRes.complete, true, JSON.stringify(bpRes));
  assert.deepEqual(
    orderPlaced.map((p) => `${p.name}@${p.y}`),
    ['dirt@64', 'sugar_cane@65', 'sugar_cane@66']
  );
  assert.equal(world.get('4,64,2'), 'dirt');
  assert.equal(world.get('4,65,2'), 'sugar_cane');
  assert.equal(world.get('4,66,2'), 'sugar_cane');
});

test('clearBuildArea preserves skipPlacement door halves and correctMismatchedStates never loops dig-and-replace', async () => {
  const { BlueprintEngine } = require('../src/planning/blueprint-engine');
  const world = new Map();
  const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  world.set('0,64,0', { name: 'oak_door', props: { facing: 'north', half: 'lower' } });
  world.set('0,65,0', { name: 'oak_door', props: { facing: 'north', half: 'upper' } });
  world.set('1,64,0', { name: 'oak_fence', props: { east: 'false', west: 'false' } });
  world.set('2,64,0', { name: 'oak_stairs', props: { facing: 'north', half: 'bottom' } });

  const dug = [];
  const bot = {
    version: '1.21.11',
    game: { gameMode: 'survival', dimension: 'overworld' },
    entity: { position: new Vec3(0.5, 64, 2.5), yaw: 0 },
    inventory: {
      items: () => [
        { name: 'oak_stairs', count: 8 },
        { name: 'oak_fence', count: 8 },
      ],
      slots: Array(46).fill(null),
    },
    blockAt: (p) => {
      const e = world.get(key(p));
      if (e) return { name: e.name, position: p.floored(), boundingBox: 'block', getProperties: () => ({ ...e.props }) };
      if (Math.floor(p.y) <= 63) return { name: 'stone', position: p.floored(), boundingBox: 'block', getProperties: () => ({}) };
      return { name: 'air', position: p.floored(), boundingBox: 'empty', getProperties: () => ({}) };
    },
    equip: async (item) => { bot.heldItem = item; },
    look: async () => {},
    dig: async (blk) => {
      dug.push(`${blk.name}@${key(blk.position)}`);
      world.delete(key(blk.position));
    },
    placeBlock: async (ref, face) => {
      const t = ref.position.plus(face);
      // Stubborne server always sets facing=north even when south requested
      if (bot.heldItem.name === 'oak_stairs') world.set(key(t), { name: 'oak_stairs', props: { facing: 'north', half: 'bottom' } });
    },
  };

  // 1. nuke mode must preserve skipPlacement door upper half
  await BlueprintEngine.clearBuildArea(
    bot,
    new Vec3(0, 64, 0),
    {
      name: 'door_check',
      dimensions: { width: 3, height: 3, length: 3 },
      blocks: [
        { dx: 0, dy: 0, dz: 0, block: 'oak_door' },
        { dx: 0, dy: 1, dz: 0, block: 'oak_door', skipPlacement: true },
      ],
    },
    { config: { safety: { allowBlockBreaking: true } }, clearMode: 'nuke' }
  );
  assert.equal(dug.some((d) => d.startsWith('oak_door')), false);

  // 2. Non-controllable fence east=true & survivalBestEffort stairs must NOT dig at all
  dug.length = 0;
  world.set('1,64,0', { name: 'oak_fence', props: { east: 'false', west: 'false' } });
  world.set('2,64,0', { name: 'oak_stairs', props: { facing: 'north', half: 'bottom' } });
  await BlueprintEngine.correctMismatchedStates(
    bot,
    new Vec3(0, 64, 0),
    [
      { x: 1, y: 64, z: 0, block: 'oak_fence', reason: 'Different block state', cell: { dx: 1, dy: 0, dz: 0, block: 'oak_fence', properties: { east: 'true' } } },
      { x: 2, y: 64, z: 0, block: 'oak_stairs', reason: 'Different block state', cell: { dx: 2, dy: 0, dz: 0, block: 'oak_stairs', properties: { facing: 'south' } } },
    ],
    { config: { safety: {} }, survivalBestEffort: true }
  );
  assert.equal(dug.length, 0);

  // 3. Even in strict mode, once attempted in skipKeys, the same block cannot be broken and replaced a second time
  const skipKeys = new Set();
  const stairMismatch = [{ x: 2, y: 64, z: 0, block: 'oak_stairs', reason: 'Different block state', cell: { dx: 2, dy: 0, dz: 0, block: 'oak_stairs', properties: { facing: 'south' } } }];
  await BlueprintEngine.correctMismatchedStates(bot, new Vec3(0, 64, 0), stairMismatch, { config: { safety: {} }, skipKeys });
  assert.equal(dug.length, 1);
  await BlueprintEngine.correctMismatchedStates(bot, new Vec3(0, 64, 0), stairMismatch, { config: { safety: {} }, skipKeys });
  assert.equal(dug.length, 1, 'Must never break and re-place the exact same cell a second time');
});

test('place_block prefers non-interactive neighbors and sneaks when placing against trapdoors/fence_gates/doors', async () => {
  const { bot, world, set, placedFaces } = createWorldHarness();
  const cfg = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test' });
  const tools = createBuildingTools({ config: cfg });
  const placeBlock = tools.find((t) => t.name === 'place_block');

  const sneakLog = [];
  bot.setControlState = (name, val) => {
    if (name === 'sneak') sneakLog.push(val);
  };

  // Case 1: Only warped_trapdoor neighbor below -> must hold sneak=true while clicking it, then sneak=false
  set(2, 63, 0, 'warped_trapdoor');
  const res1 = await placeBlock.execute({ blockType: 'oak_planks', x: 2, y: 64, z: 0 }, { bot });
  assert.equal(res1.ok, true);
  assert.deepEqual(sneakLog, [true, false]);

  // Case 2: Both warped_trapdoor below and cobblestone wall beside -> prefers non-interactive cobblestone first without sneaking
  sneakLog.length = 0;
  placedFaces.length = 0;
  set(3, 63, 0, 'warped_trapdoor');
  set(4, 64, 0, 'cobblestone');
  const res2 = await placeBlock.execute({ blockType: 'oak_planks', x: 3, y: 64, z: 0 }, { bot });
  assert.equal(res2.ok, true);
  assert.equal(world.get('3,64,0'), 'oak_planks');
  assert.equal(placedFaces[0].ref.x, 4);
  assert.deepEqual(sneakLog, []);
});
