'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { BlueprintEngine } = require('../src/planning/blueprint-engine');
const { createBuildingTools } = require('../src/tools/building');
const { createPerceptionTools } = require('../src/tools/perception');
const { createSchematicTools } = require('../src/tools/schematics');
const { createSystemTools } = require('../src/tools/system');
const { verifyTaskCompletion } = require('../src/planning/completion-verifier');
const { ToolCaller } = require('../src/ai/tool-caller');

test('correctMismatchedStates fixes wrong stair facing, toggles open states, and rebuilds incomplete door halves', async () => {
  const world = new Map();
  const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const looks = [];

  world.set('0,64,0', { name: 'oak_stairs', props: { facing: 'north', half: 'bottom' } });
  world.set('1,64,0', { name: 'oak_trapdoor', props: { half: 'bottom', open: false } });
  world.set('2,64,0', { name: 'oak_door', props: { facing: 'west', half: 'lower', open: false } });

  const bot = {
    version: '1.21.11',
    game: { gameMode: 'survival', dimension: 'overworld' },
    entity: { position: new Vec3(0.5, 64, 2.5), yaw: 0 },
    inventory: {
      items: () => [
        { name: 'oak_stairs', count: 10 },
        { name: 'oak_door', count: 10 },
      ],
      slots: Array(46).fill(null),
    },
    blockAt: (p) => {
      const k = key(p);
      const entry = world.get(k);
      if (entry) {
        return {
          name: entry.name,
          position: p.floored(),
          boundingBox: 'block',
          getProperties: () => ({ ...entry.props }),
        };
      }
      if (Math.floor(p.y) <= 63) {
        return { name: 'stone', position: p.floored(), boundingBox: 'block', getProperties: () => ({}) };
      }
      return { name: 'air', position: p.floored(), boundingBox: 'empty', getProperties: () => ({}) };
    },
    equip: async (item) => { bot.heldItem = item; },
    look: async (yaw, pitch) => { looks.push({ yaw, pitch }); },
    activateBlock: async (blk) => {
      const e = world.get(key(blk.position));
      if (e) e.props.open = !e.props.open;
    },
    dig: async (blk) => {
      world.delete(key(blk.position));
    },
    placeBlock: async (ref, face) => {
      const target = ref.position.plus(face);
      const lastYaw = looks.at(-1)?.yaw ?? 0;
      const facing = Math.abs(lastYaw - Math.PI) < 0.2 ? 'south' : Math.abs(lastYaw) < 0.2 ? 'north' : 'east';
      if (bot.heldItem.name === 'oak_stairs') {
        world.set(key(target), { name: 'oak_stairs', props: { facing, half: 'bottom' } });
      } else if (bot.heldItem.name === 'oak_door') {
        world.set(key(target), { name: 'oak_door', props: { facing, half: 'lower', open: false } });
        world.set(key(target.offset(0, 1, 0)), { name: 'oak_door', props: { facing, half: 'upper', open: false } });
      }
    },
  };

  const mismatches = [
    { x: 0, y: 64, z: 0, block: 'oak_stairs', reason: 'Different block state', cell: { dx: 0, dy: 0, dz: 0, block: 'oak_stairs', properties: { facing: 'south' } } },
    { x: 1, y: 64, z: 0, block: 'oak_trapdoor', reason: 'Different block state', cell: { dx: 1, dy: 0, dz: 0, block: 'oak_trapdoor', properties: { half: 'bottom', open: true } } },
    { x: 2, y: 65, z: 0, block: 'oak_door', reason: 'Missing automatic half', cell: { dx: 2, dy: 1, dz: 0, block: 'oak_door', properties: { facing: 'south', half: 'upper' }, skipPlacement: true } },
  ];

  const res = await BlueprintEngine.correctMismatchedStates(bot, new Vec3(0, 64, 0), mismatches, { config: { safety: {} } });
  assert.equal(res.correctedCount, 3, JSON.stringify(res));
  assert.equal(res.remainingCount, 0);
  assert.equal(world.get('0,64,0').props.facing, 'south');
  assert.equal(world.get('1,64,0').props.open, true);
  assert.equal(world.get('2,65,0').props.half, 'upper');
});

test('SQLite schematic_plans survives >20 inspections without eviction loss', async () => {
  const mem = new MemoryManager(':memory:');
  try {
    const cfg = buildConfig({});
    const sch1 = createSchematicTools({ config: cfg, memoryManager: mem });
    const inspect = sch1.find((t) => t.name === 'inspect_schematic');

    const bot = {
      version: '1.21.11',
      game: { dimension: 'overworld' },
      entity: { position: new Vec3(0, 0, 0) },
      inventory: { items: () => ['oak_planks', 'spruce_planks', 'cobblestone', 'glass'].map((n) => ({ name: n, count: 300 })), slots: Array(46).fill(null) },
      blockAt: (p) => ({ name: p.y < 0 ? 'stone' : 'air', position: p, boundingBox: p.y < 0 ? 'block' : 'empty', getProperties: () => ({}) }),
      pathfinder: { goto: async () => {}, setGoal: () => {} },
    };

    const first = await inspect.execute({ filename: 'starter-cabin.schem', originX: 0, originY: 0, originZ: 0 }, { bot });
    // Inspect 22 more schematics (at same spot or different spots) -> exceeds 20-entry Map limit
    for (let i = 1; i <= 22; i++) {
      await inspect.execute({ filename: 'starter-cabin.schem', originX: i * 15, originY: 0, originZ: 0 }, { bot });
    }
    const persisted = mem.getSchematicPlan(first.planId);
    assert.ok(persisted, 'First plan must still be persisted in SQLite schematic_plans');
    assert.equal(persisted.origin.x, 0);
  } finally {
    mem.close();
  }
});

test('Saved blueprint exact_repair scan diff and rollback_structure_edits work together cleanly', async () => {
  const mem = new MemoryManager(':memory:');
  try {
    const cfg = buildConfig({});
    const bTools = Object.fromEntries(createBuildingTools({ config: cfg, memoryManager: mem }).map((t) => [t.name, t]));
    const pTools = Object.fromEntries(createPerceptionTools({ config: cfg, memoryManager: mem }).map((t) => [t.name, t]));
    const world = new Map();
    const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    let planks = 20;

    const bot = {
      version: '1.21.11',
      game: { gameMode: 'survival', dimension: 'overworld' },
      entity: { position: new Vec3(0, 64, 3) },
      inventory: { items: () => (planks > 0 ? [{ name: 'oak_planks', count: planks }] : []), slots: Array(46).fill(null) },
      blockAt: (p) => {
        const k = key(p);
        if (world.has(k)) return { name: world.get(k), position: p.floored(), boundingBox: 'block', getProperties: () => ({}) };
        if (Math.floor(p.y) <= 63) return { name: 'grass_block', position: p.floored(), boundingBox: 'block', getProperties: () => ({}) };
        return { name: 'air', position: p.floored(), boundingBox: 'empty', getProperties: () => ({}) };
      },
      equip: async (item) => { bot.heldItem = item; },
      dig: async (blk) => { world.delete(key(blk.position)); },
      placeBlock: async (ref, face) => {
        world.set(key(ref.position.plus(face)), bot.heldItem.name);
        planks -= 1;
      },
      pathfinder: { goto: async () => {}, setGoal: () => {} },
    };

    const blocks = [
      { dx: 0, dy: 0, dz: 0, block: 'oak_planks' },
      { dx: 1, dy: 0, dz: 0, block: 'oak_planks' },
      { dx: 2, dy: 0, dz: 0, block: 'oak_planks' },
    ];
    const built = await bTools.build_blueprint.execute(
      { template: 'custom', name: 'saved_wall', originX: 0, originY: 64, originZ: 0, blocks },
      { bot }
    );
    assert.equal(built.complete, true);

    // Damage 1 block manually
    world.delete('1,64,0');
    const scan = await pTools.scan_structure.execute({ minX: 0, maxX: 2, minY: 64, maxY: 66, minZ: 0, maxZ: 2 }, { bot });
    assert.equal(scan.repairMode, 'exact_repair');
    assert.equal(scan.exactBlueprintDiff.missingCount, 1);

    // Rollback the construction cleanly back to air
    const rolledBack = await bTools.rollback_structure_edits.execute({}, { bot });
    assert.equal(rolledBack.ok, true);
    assert.equal(world.has('0,64,0'), false);
    assert.equal(world.has('2,64,0'), false);
  } finally {
    mem.close();
  }
});

test('verifyTaskCompletion rejects incomplete checklist steps and unconfirmed combat goals', () => {
  const incompleteTask = {
    instruction: 'mine 10 oak logs',
    plan: [{ id: 's1', title: 'Mine logs', tool: 'collect_blocks', status: 'pending' }],
  };
  const v1 = verifyTaskCompletion(incompleteTask);
  assert.equal(v1.verified, false);
  assert.equal(v1.errorCode, 'CHECKLIST_INCOMPLETE');

  const unconfirmedCombat = {
    instruction: 'kill a zombie',
    plan: [],
    _startSnapshot: { health: 20, inventoryCounts: {} },
    _endSnapshot: { health: 20, inventoryCounts: {} },
    _toolHistory: [{ name: 'look_around', args: {}, ok: true, summary: {} }],
  };
  const v2 = verifyTaskCompletion(unconfirmedCombat);
  assert.equal(v2.verified, false);
});

test('run_checklist enforces dependsOn, preserves explicit IDs across replans, and tracks counters', async () => {
  const sysTools = createSystemTools({});
  const runChecklist = sysTools.find((t) => t.name === 'run_checklist');
  let toolExecs = 0;
  const task = { plan: [] };

  const blocked = await runChecklist.execute(
    {
      goal: 'Ordered build',
      steps: [
        { id: 'step_place', dependsOn: ['step_gather'], title: 'Place wall', tool: 'place_block', targetCount: 4 },
      ],
    },
    {
      task,
      executeTool: async () => {
        toolExecs += 1;
        return { ok: true };
      },
    }
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, 'DEPENDENCY_UNMET');
  assert.equal(toolExecs, 0);

  const ran = await runChecklist.execute(
    {
      goal: 'Ordered build',
      steps: [
        { id: 'step_gather', title: 'Gather planks', tool: 'collect_blocks', targetCount: 4 },
        { id: 'step_place', dependsOn: ['step_gather'], title: 'Place wall', tool: 'place_block', targetCount: 4 },
      ],
    },
    {
      task,
      executeTool: async (name) => {
        toolExecs += 1;
        return { ok: true, ...(name === 'collect_blocks' ? { minedCount: 4 } : { placedCount: 4 }) };
      },
    }
  );
  assert.equal(ran.ok, true);
  assert.equal(toolExecs, 2);
  assert.equal(task.plan[0].currentCount, 4);

  // Replan changing step_gather title still preserves 'done' status by permanent ID
  const replan = await runChecklist.execute(
    {
      goal: 'Re-planned build',
      steps: [
        { id: 'step_gather', title: 'Updated title for gather', tool: 'collect_blocks', targetCount: 4 },
        { id: 'step_place2', dependsOn: ['step_gather'], title: 'Place second wall', tool: 'place_block' },
      ],
    },
    {
      task,
      executeTool: async () => {
        toolExecs += 1;
        return { ok: true };
      },
    }
  );
  assert.equal(replan.ok, true);
  assert.equal(toolExecs, 3, 'step_gather must not re-run when preserved by permanent id');
});

test('ToolCaller._trimConversation compresses stale tool JSON beyond recent context window', () => {
  const tc = new ToolCaller({ config: { ai: { contextHistoryLimit: 24 } } });
  const bigScan = JSON.stringify({ ok: true, tool: 'scan_structure', payload: 'x'.repeat(800) });
  const msgs = [
    { role: 'user', content: 'CURRENT OBJECTIVE: build house' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'scan_structure', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: bigScan },
    { role: 'assistant', content: 'Scanning done' },
    { role: 'user', content: 'next 1' },
    { role: 'assistant', content: 'next 2' },
    { role: 'user', content: 'next 3' },
    { role: 'assistant', content: 'next 4' },
    { role: 'user', content: 'next 5' },
    { role: 'assistant', content: 'next 6' },
  ];
  const trimmed = tc._trimConversation('SYS', msgs);
  const oldToolMsg = trimmed.find((m) => m.role === 'tool' && m.tool_call_id === 'c1');
  assert.ok(oldToolMsg);
  assert.ok(oldToolMsg.content.length < 250);
  assert.match(oldToolMsg.content, /compressedHistory/);
});
