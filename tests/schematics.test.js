'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { loadSchematic, matchesBlock } = require('../src/builder/schematic-library');
const { createSchematicTools } = require('../src/tools/schematics');
const { BlueprintEngine } = require('../src/planning/blueprint-engine');
const { TaskManager } = require('../src/planning/task-manager');
const { MemoryManager } = require('../src/memory/memory-manager');
const fs = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const nbt = require('prismarine-nbt');
const { LIBRARY } = require('../src/builder/schematic-library');

function makeBot() {
  const world = new Map();
  const items = ['oak_planks', 'spruce_planks', 'cobblestone', 'glass'].map(name => ({ name, count: 300 }));
  let mutations = 0;
  const bot = { version: '1.21.11', game: { dimension: 'overworld' }, entity: { position: new Vec3(-2, 0, -2) },
    inventory: { items: () => items, slots: Array(46).fill(null) },
    blockAt(pos) { const name = world.get(pos.toString()) || (pos.y === -1 ? 'stone' : 'air'); return { name, position: pos, boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) }; },
    equip: async item => { bot.heldItem = item; },
    placeBlock: async (ref, face) => { mutations++; world.set(ref.position.plus(face).toString(), bot.heldItem.name); bot.heldItem.count--; },
    pathfinder: { goto: async goal => { bot.entity.position = new Vec3(goal.x + 2, goal.y, goal.z + 2); }, setGoal() {} },
  };
  return { bot, world, mutations: () => mutations };
}

test('bundled WorldEdit cabin preserves the pitched roof and air spaces', async () => {
  const plan = await loadSchematic('starter-cabin.schem', '1.21.11');
  assert.deepEqual(plan.dimensions, { width: 7, height: 7, length: 9 });
  assert.equal(plan.blocks.length, 164);
  assert.deepEqual(plan.unsupported, []);
  assert.ok(plan.air.some(b => b.dx === 3 && b.dy === 1 && b.dz === 1));
  assert.ok(plan.blocks.some(b => b.dx === 3 && b.dy === 6 && b.block === 'spruce_planks'));
  await assert.rejects(loadSchematic('../starter-cabin.schem', '1.21.11'));
});

test('schematic preview blocks occupied interiors without clearing, then builds and resumes exact plan', async () => {
  const { bot, world, mutations } = makeBot();
  const tools = createSchematicTools({ config: { safety: { maxBuildBlocks: 400 } } });
  const inspect = tools.find(t => t.name === 'inspect_schematic');
  const build = tools.find(t => t.name === 'build_schematic');
  const preview = await inspect.execute({ filename: 'starter-cabin.schem', originX: 0, originY: 0, originZ: 0 }, { bot });
  assert.equal(preview.buildable, true);
  world.set(new Vec3(3, 1, 3).toString(), 'chest');
  const blocked = await build.execute({ planId: preview.planId }, { bot });
  assert.equal(blocked.ok, false);
  assert.equal(mutations(), 0);
  world.delete(new Vec3(3, 1, 3).toString());
  const result = await build.execute({ planId: preview.planId }, { bot });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verifiedCount, 164);
  assert.equal(mutations(), 164);
  const repeated = await build.execute({ planId: preview.planId }, { bot });
  assert.equal(repeated.ok, true);
  assert.equal(mutations(), 164);
});

test('saved schematic plan resumes after tool registry restart', async () => {
  const memoryManager = new MemoryManager(':memory:');
  try {
    const { bot } = makeBot();
    const config = { safety: { maxBuildBlocks: 400 } };
    const inspect = createSchematicTools({ config, memoryManager }).find(t => t.name === 'inspect_schematic');
    const preview = await inspect.execute({ filename: 'starter-cabin.schem', originX: 0, originY: 0, originZ: 0 }, { bot });
    assert.ok(memoryManager.getActiveBuildSite()?.schematicHash);
    const build = createSchematicTools({ config, memoryManager }).find(t => t.name === 'build_schematic');
    const result = await build.execute({ planId: preview.planId }, { bot });
    assert.equal(result.complete, true, JSON.stringify(result));
  } finally {
    memoryManager.close();
  }
});

test('saved schematic plan rejects a changed source hash before placing blocks', async () => {
  const memoryManager = new MemoryManager(':memory:');
  try {
    const { bot, mutations } = makeBot();
    const config = { safety: { maxBuildBlocks: 400 } };
    const inspect = createSchematicTools({ config, memoryManager }).find(t => t.name === 'inspect_schematic');
    const preview = await inspect.execute({ filename: 'starter-cabin.schem', originX: 0, originY: 0, originZ: 0 }, { bot });
    memoryManager.setActiveBuildSite({ ...memoryManager.getActiveBuildSite(), schematicHash: 'changed' });
    const build = createSchematicTools({ config, memoryManager }).find(t => t.name === 'build_schematic');
    const result = await build.execute({ planId: preview.planId }, { bot });
    assert.equal(result.errorCode, 'SCHEMATIC_CHANGED');
    assert.equal(mutations(), 0);
  } finally {
    memoryManager.close();
  }
});

test('wrong stair orientation is not verified and is rejected before construction', async () => {
  assert.equal(matchesBlock({ name: 'oak_stairs', getProperties: () => ({ facing: 'north' }) }, { block: 'oak_stairs', rawBlockState: 'oak_stairs[facing=south]' }), false);
  const { bot, mutations } = makeBot();
  const result = await BlueprintEngine.executeBlueprint(bot, new Vec3(0, 0, 0), { blocks: [
    { dx: 0, dy: 0, dz: 0, block: 'cobblestone' },
    { dx: 0, dy: 1, dz: 0, block: 'oak_stairs', rawBlockState: 'oak_stairs[facing=south]' },
  ] });
  assert.equal(result.errorCode, 'UNSUPPORTED_BLOCK_STATES');
  assert.equal(mutations(), 0);
});

test('failed building tasks are not restarted from a fresh inferred footprint', () => {
  const manager = { config: { ai: { autoRerunOnError: true } }, emit: () => { throw Error('must not rerun'); } };
  TaskManager.prototype._maybeAutoRerun.call(manager, { instruction: 'flatten nearby and build a house' });
});

test('Sponge v3 container preserves the v2 sample geometry exactly', async () => {
  const input = await fs.readFile(path.join(LIBRARY, 'starter-cabin.schem'));
  const original = nbt.parseUncompressed(zlib.gunzipSync(input)).value;
  const value = { ...original, Version: { type: 'int', value: 3 }, Blocks: { type: 'compound', value: { Palette: original.Palette, Data: original.BlockData } } };
  delete value.Palette;
  delete value.BlockData;
  const filename = `test-v3-${process.pid}.schem`;
  try {
    await fs.writeFile(path.join(LIBRARY, filename), zlib.gzipSync(nbt.writeUncompressed({ type: 'compound', name: '', value: { Schematic: { type: 'compound', value } } })));
    const v3 = await loadSchematic(filename, '1.21.11');
    const v2 = await loadSchematic('starter-cabin.schem', '1.21.11');
    assert.deepEqual(v3.blocks, v2.blocks);
    assert.deepEqual(v3.air, v2.air);
  } finally {
    await fs.unlink(path.join(LIBRARY, filename));
  }
});

test('find_flat_build_site avoids existing house and survival_best_effort mode supports tropica-3.schem', async () => {
  const { createBuildingTools } = require('../src/tools/building');
  const { MemoryManager } = require('../src/memory/memory-manager');
  const mem = new MemoryManager(':memory:');
  // Register an existing house near (0..6, 0..4, 0..6)
  mem.addProtectedZone({
    name: 'broken_house',
    dimension: 'overworld',
    min: { x: 0, y: 0, z: 0 },
    max: { x: 6, y: 4, z: 6 },
    reason: 'Broken house',
  });

  const world = new Map();
  // Put an existing house wall at (0..6, 1, 0)
  for (let x = 0; x <= 6; x++) world.set(`${x},1,0`, 'oak_planks');

  const items = [
    { name: 'white_glazed_terracotta', count: 800 },
    { name: 'resin_brick_slab', count: 650 },
    { name: 'bamboo_planks', count: 400 },
    { name: 'bamboo_trapdoor', count: 32 },
    { name: 'bamboo_mosaic', count: 100 },
    { name: 'warped_trapdoor', count: 250 },
    { name: 'warped_fence_gate', count: 200 },
    { name: 'resin_bricks', count: 200 },
    { name: 'glass', count: 120 },
    { name: 'waxed_weathered_copper_trapdoor', count: 100 },
    { name: 'crimson_slab', count: 100 },
    { name: 'light_gray_stained_glass', count: 100 },
    { name: 'bamboo_stairs', count: 64 },
    { name: 'crimson_stairs', count: 64 },
    { name: 'warped_fence', count: 64 },
    { name: 'birch_door', count: 64 },
    { name: 'warped_door', count: 32 },
    { name: 'warped_button', count: 64 },
    { name: 'bamboo_button', count: 64 },
    { name: 'bamboo_pressure_plate', count: 32 },
    { name: 'mangrove_trapdoor', count: 32 },
    { name: 'acacia_trapdoor', count: 32 },
    { name: 'jungle_trapdoor', count: 32 },
    { name: 'mossy_cobblestone_wall', count: 32 },
    { name: 'scaffolding', count: 32 },
    { name: 'smoker', count: 16 },
    { name: 'campfire', count: 16 },
    { name: 'dried_ghast', count: 16 },
    { name: 'short_grass', count: 64 },
    { name: 'tall_grass', count: 64 },
    { name: 'dandelion', count: 32 },
    { name: 'poppy', count: 32 },
  ];

  const bot = {
    version: '26.1',
    game: { dimension: 'overworld' },
    entity: { position: new Vec3(3, 1, 10) },
    inventory: { items: () => items.filter((i) => i.count > 0), slots: Array(46).fill(null) },
    blockAt(pos) {
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      const z = Math.floor(pos.z);
      const k = `${x},${y},${z}`;
      const name = world.get(k) || (y <= 0 ? 'grass_block' : 'air');
      return {
        name,
        position: new Vec3(x, y, z),
        boundingBox: name === 'air' ? 'empty' : 'block',
        getProperties: () => ({}),
      };
    },
    equip: async (item) => {
      bot.heldItem = item;
    },
    lookAt: async () => {},
    placeBlock: async (ref, face) => {
      const target = ref.position.plus(face);
      const k = `${target.x},${target.y},${target.z}`;
      world.set(k, bot.heldItem.name);
      bot.heldItem.count -= 1;
    },
    pathfinder: {
      goto: async (goal) => {
        bot.entity.position = new Vec3(goal.x + 1, goal.y, goal.z + 1);
      },
      setGoal() {},
    },
  };

  const bTools = createBuildingTools({ config: { safety: { maxBuildBlocks: 4000 } }, memoryManager: mem });
  const findSite = bTools.find((t) => t.name === 'find_flat_build_site');
  const siteRes = await findSite.execute({ filename: 'tropica-3.schem', radius: 36 }, { bot });
  assert.equal(siteRes.ok, true, JSON.stringify(siteRes));
  assert.deepEqual(siteRes.dimensions, { width: 26, height: 16, length: 28 });
  assert.equal(siteRes.bestSite.airBelowCount, 0);
  // Best site must not overlap protected house [0..6, 0..6]
  const s = siteRes.bestSite;
  const overlapsHouse =
    s.originX <= 6 && s.originX + 25 >= 0 && s.originZ <= 6 && s.originZ + 27 >= 0;
  assert.equal(overlapsHouse, false, 'Flat site must not overlap existing house');

  const schTools = createSchematicTools({ config: { safety: { maxBuildBlocks: 4000 } }, memoryManager: mem });
  const inspect = schTools.find((t) => t.name === 'inspect_schematic');
  const build = schTools.find((t) => t.name === 'build_schematic');

  // Strict mode still refuses multi-state tropica-3.schem
  const strictInspect = await inspect.execute(
    { filename: 'tropica-3.schem', originX: s.originX, originY: s.originY, originZ: s.originZ, mode: 'strict' },
    { bot }
  );
  assert.equal(strictInspect.strictBuildable, false);
  assert.equal(strictInspect.survivalBestEffortBuildable, true);

  // Survival best-effort mode approves and builds tropica-3.schem at the flat site cleanly
  const bestInspect = await inspect.execute(
    { filename: 'tropica-3.schem', originX: s.originX, originY: s.originY, originZ: s.originZ, mode: 'survival_best_effort' },
    { bot }
  );
  assert.equal(bestInspect.buildable, true);
  assert.equal(bestInspect.materials.hasAllMaterials, true);

  const built = await build.execute({ planId: bestInspect.planId, allowPartial: true }, { bot });
  assert.equal(built.ok, true, JSON.stringify(built));
  // This mock only writes names, with no directional states or automatic door halves.
  assert.equal(built.complete, false);
  assert.equal(built.partial, true);
  assert.ok(built.stateIssueCount > 0 && built.remainingBlocks > 0);
  assert.equal(built.conflictCount, 0, 'Own protected build zone must not self-conflict on post-build inspect');
  assert.ok(built.placed > 2300, `Expected >2300 placed blocks for tropica-3, got ${built.placed}`);
});

test('schematic house prompt classifies as build, avoids repair skill hijack, ignores passive foliage, and completes build_schematic', async () => {
  const { getStructureObjective, getStructureCompletionIssue } = require('../src/ai/objective');
  const { Planner } = require('../src/ai/planner');
  const { ToolCaller } = require('../src/ai/tool-caller');
  const { OpenRouterClient } = require('../src/ai/openrouter');
  const { ToolRegistry } = require('../src/tools/registry');
  const { TaskExecutor } = require('../src/planning/executor');
  const { RecoveryEngine } = require('../src/planning/recovery');
  const { SkillLoader } = require('../src/skills/skill-loader');
  const { buildConfig } = require('../src/utils/config');

  const prompt = 'can you make a house using a schematics?';
  assert.equal(getStructureObjective(prompt), 'build');

  const skills = new SkillLoader(path.join(__dirname, '..', 'skills'));
  const loadedNames = skills.getRelevantSkills(prompt).map((s) => s.name);
  assert.ok(loadedNames.includes('builder-generators'));
  assert.equal(loadedNames.includes('structure-repair'), false, 'New schematic house prompt must not trigger structure-repair skill');

  const plan = Planner.prototype._heuristicDecompose(prompt);
  assert.ok(plan.some((s) => /build_schematic/i.test(s.title)));

  const { bot, world } = makeBot();
  // Passive foliage on ground inside footprint must NOT block schematic preflight,
  // and live bot.dig must clear foliage automatically before placing blocks
  world.set(new Vec3(1, 0, 1).toString(), 'short_grass');
  world.set(new Vec3(2, 0, 2).toString(), 'dandelion');
  let foliageDug = 0;
  bot.dig = async (blk) => {
    foliageDug++;
    world.delete(blk.position.toString());
  };

  const config = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test', AI_DECISION_INTERVAL_MS: '0' });
  const registry = new ToolRegistry({ config });
  registry.registerMany(createSchematicTools({ config: { safety: { maxBuildBlocks: 4000 } } }));

  const listTool = registry.get('list_schematics');
  const listRes = await listTool.execute({}, { bot });
  assert.equal(listRes.ok, true);
  assert.ok(listRes.schematics.some((s) => s.filename === 'starter-cabin.schem' && s.recommendedMode === 'strict'));

  let round = 0;
  let capturedPlanId = null;
  const openrouter = new OpenRouterClient(config, {
    fetchImpl: async (_url, opts) => {
      round++;
      const body = JSON.parse(opts.body);
      for (const msg of body.messages) {
        if (msg.role === 'tool') {
          const parsed = JSON.parse(msg.content);
          if (parsed.planId) capturedPlanId = parsed.planId;
        }
      }
      const makeMsg = (name, args, id) => ({
        role: 'assistant',
        content: '',
        tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      });
      let message;
      if (round === 1) message = makeMsg('list_schematics', {}, 'call_1');
      else if (round === 2) message = makeMsg('inspect_schematic', { filename: 'starter-cabin.schem', originX: 0, originY: 0, originZ: 0 }, 'call_2');
      else if (round === 3) message = makeMsg('build_schematic', { planId: capturedPlanId }, 'call_3');
      else message = { role: 'assistant', content: 'Built starter-cabin.schem completely at (0, 0, 0).' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message }] }) };
    },
  });

  const planner = new Planner({ config, skillLoader: skills, toolCaller: new ToolCaller({ config, registry, openrouter }) });
  const executor = new TaskExecutor({ config, planner, recovery: new RecoveryEngine({ config }) });
  const task = { instruction: prompt, progress: {}, plan: [], currentStep: 0 };
  await executor.executeTask(task, { getBot: () => bot, abortController: new AbortController() });

  assert.equal(task.status, 'completed', task.errorMessage);
  assert.equal(task.progress.buildVerification.verifiedCount, 164);
  assert.equal(getStructureCompletionIssue(task), null);
  assert.ok(foliageDug >= 1, 'Expected BlueprintEngine to clear replaceable foliage before placing over it');

  // Verify edit_structure clear also works cleanly for short_grass with both single-point and min/max bounds
  const { createBuildingTools } = require('../src/tools/building');
  const clearReg = new ToolRegistry({ config });
  clearReg.registerMany(createBuildingTools({ config }));
  world.set(new Vec3(-166, 67, -43).toString(), 'short_grass');
  world.set(new Vec3(-168, 67, -40).toString(), 'short_grass');
  const clearPointRes = await clearReg.executeTool('edit_structure', {
    operations: [{ op: 'clear', x: -166, y: 67, z: -43 }],
  }, { bot });
  assert.equal(clearPointRes.ok, true);
  assert.equal(clearPointRes.clearedCount, 1);
  const clearRegionRes = await clearReg.executeTool('edit_structure', {
    operations: [{ op: 'clear', minX: -168, maxX: -168, minY: 67, maxY: 67, minZ: -40, maxZ: -40, onlyBlocks: ['short_grass'] }],
  }, { bot });
  assert.equal(clearRegionRes.ok, true);
  assert.equal(clearRegionRes.clearedCount, 1);
});

test('schematics handle 1.21+ wildflowers, 1-block ground dips, overhead tree leaves, and descriptive preflight errors', async () => {
  const { createBuildingTools } = require('../src/tools/building');
  const { bot, world } = makeBot();
  // Custom wildflowers (boundingBox: empty) + 1 corner dip below (y = -1 air) + overhead oak_leaves
  world.set(new Vec3(1, 0, 1).toString(), 'wildflowers');
  world.set(new Vec3(3, 8, 3).toString(), 'oak_leaves');
  const origBlockAt = bot.blockAt.bind(bot);
  bot.blockAt = (pos) => {
    const f = pos.floored();
    if (f.x === 0 && f.y === -1 && f.z === 0) {
      return { name: 'air', position: f, boundingBox: 'empty', getProperties: () => ({}) };
    }
    return origBlockAt(pos);
  };

  // find_flat_build_site should skip overhead oak_leaves when detecting ground surface
  const bTools = createBuildingTools({ config: { safety: { maxBuildBlocks: 4000 } } });
  const site = await bTools.find((t) => t.name === 'find_flat_build_site').execute({ width: 7, length: 9, radius: 12 }, { bot });
  assert.equal(site.ok, true);
  assert.equal(site.bestSite.originY, 0, 'Tree canopy leaves must not raise originY');

  // Inspect & build starter-cabin with minor corner dip (airBelowCount === 1) + wildflowers succeeds
  const schTools = createSchematicTools({ config: { safety: { maxBuildBlocks: 4000 } } });
  const inspect = schTools.find((t) => t.name === 'inspect_schematic');
  const build = schTools.find((t) => t.name === 'build_schematic');
  const preview = await inspect.execute({ filename: 'starter-cabin.schem', originX: 0, originY: 0, originZ: 0 }, { bot });
  assert.equal(preview.conflictCount, 0);
  const built = await build.execute({ planId: preview.planId }, { bot });
  assert.equal(built.ok, true, JSON.stringify(built));

  // Verify preflight failure error string surfaces exact missing materials & site conflict reasons
  const { createDefaultToolRegistry } = require('../src/tools');
  const { buildConfig } = require('../src/utils/config');
  const cfg = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test' });
  const reg = createDefaultToolRegistry({ config: cfg });
  world.set(new Vec3(2, 1, 2).toString(), 'cobblestone');
  const failPreview = await reg.executeTool('inspect_schematic', { filename: 'starter-cabin.schem', originX: 0, originY: 0, originZ: 0 }, { bot });
  const failBuild = await reg.executeTool('build_schematic', { planId: failPreview.planId }, { bot });
  assert.equal(failBuild.ok, false);
  assert.equal(failBuild.errorCode, 'SCHEMATIC_PREFLIGHT_FAILED');
  assert.match(failBuild.error, /site conflict.*cobblestone/);
});
