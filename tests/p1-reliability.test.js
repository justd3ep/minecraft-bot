'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { BlueprintEngine } = require('../src/planning/blueprint-engine');
const { OpenRouterClient } = require('../src/ai/openrouter');
const { TaskExecutor } = require('../src/planning/executor');
const { RecoveryEngine } = require('../src/planning/recovery');
const { buildWorldModel } = require('../src/brain/world-model');

test('TaskExecutor stops after 3 consecutive no-progress cycles (NO_PROGRESS_DETECTED)', async () => {
  const cfg = buildConfig({ AI_MAX_STEPS_PER_TASK: '10', AI_DECISION_INTERVAL_MS: '1' });
  let cycles = 0;
  const planner = {
    decomposeObjective: async () => [{ title: 'Find stone', type: 'inspect' }],
    runReasoningCycle: async () => {
      cycles += 1;
      return {
        status: 'budget_exhausted',
        finalText: 'Still inspecting',
        executedTools: [{ name: 'look_around', args: {}, result: { ok: true } }],
        messages: [],
      };
    },
  };
  const recovery = new RecoveryEngine({ config: cfg });
  const executor = new TaskExecutor({ planner, recovery, config: cfg });

  const bot = {
    version: '1.21.11',
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: { position: new Vec3(0, 64, 0) },
    inventory: { items: () => [] },
    health: 20,
    food: 20,
  };
  const task = {
    id: 'task_noprogress',
    instruction: 'gather cobblestone',
    plan: [{ title: 'Find stone', type: 'inspect', status: 'pending' }],
    progress: {},
  };

  const out = await executor.executeTask(task, {
    getBot: () => bot,
    abortController: new AbortController(),
  });
  assert.equal(out.status, 'failed');
  assert.equal(out.errorCode, 'NO_PROGRESS_DETECTED');
  assert.equal(cycles, 4); // Cycle 1 establishes baseline, cycles 2-4 detect 3 zero-delta cycles
});

test('BlueprintEngine builds an elevated overhang with temporary scaffolding and removes the scaffold afterward', async () => {
  const world = new Map();
  const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const items = [
    { name: 'oak_planks', count: 1 },
    { name: 'dirt', count: 4 },
  ];

  const bot = {
    version: '1.21.11',
    game: { gameMode: 'survival', dimension: 'overworld' },
    entity: { position: new Vec3(0.5, 64, 2.5) },
    inventory: { items: () => items.filter((i) => i.count > 0), slots: Array(46).fill(null) },
    blockAt: (p) => {
      const k = key(p);
      if (world.has(k)) return { name: world.get(k), position: p.floored(), boundingBox: 'block', getProperties: () => ({}) };
      if (Math.floor(p.y) <= 63) return { name: 'grass_block', position: p.floored(), boundingBox: 'block', getProperties: () => ({}) };
      return { name: 'air', position: p.floored(), boundingBox: 'empty', getProperties: () => ({}) };
    },
    equip: async (item) => { bot.heldItem = item; },
    dig: async (blk) => { world.delete(key(blk.position)); },
    placeBlock: async (ref, face) => {
      const target = ref.position.plus(face);
      world.set(key(target), bot.heldItem.name);
      bot.heldItem.count -= 1;
    },
    pathfinder: { goto: async () => {}, setGoal: () => {} },
  };

  // Place oak_planks at (0, 65, 0) where y=64 below is initially air while y=63 is grass_block
  const result = await BlueprintEngine.executeBlueprint(bot, new Vec3(0, 65, 0), {
    name: 'overhang_test',
    blocks: [{ dx: 0, dy: 0, dz: 0, block: 'oak_planks' }],
  });

  assert.equal(result.complete, true, JSON.stringify(result));
  assert.equal(world.get('0,65,0'), 'oak_planks');
  assert.equal(world.has('0,64,0'), false, 'Temporary dirt scaffold at y=64 must be cleaned up');
});

test('OpenRouterClient persists provider cooldowns in MemoryManager and buildWorldModel surfaces checklist % and cooldowns', () => {
  const mem = new MemoryManager(':memory:');
  try {
    const cfg = buildConfig({ OPENROUTER_API_KEY: 'or-test', NOUS_API_KEY: 'nous-test' });
    const client1 = new OpenRouterClient(cfg, { memoryManager: mem });
    client1._recordProviderCooldown('nous', { code: 'RATE_LIMITED', details: { retryAfterMs: 45000 } });

    const client2 = new OpenRouterClient(cfg, { memoryManager: mem });
    const cooldowns = client2.getProviderCooldowns();
    assert.equal(cooldowns.nous.active, true);
    assert.ok(cooldowns.nous.remainingMs > 10000);

    // System cooldown fact must not pollute gameplay context facts
    const ctx = mem.getRelevantContext({ query: 'nous cooldown', dimension: 'overworld' });
    assert.equal(ctx.facts.some((f) => f.key === 'provider_cooldowns'), false);

    const wm = buildWorldModel({
      stateSnapshot: { dimension: 'overworld', health: 20, food: 20 },
      memoryContext: ctx,
      task: {
        plan: [
          { title: 'Step 1', status: 'done' },
          { title: 'Step 2', status: 'in_progress' },
        ],
        progress: { noProgressCycles: 1 },
      },
      usage: client2.getUsageStats(),
    });
    assert.equal(wm.checklistPercent, 50);
    assert.equal(wm.noProgressCycles, 1);
    assert.equal(wm.providerCooldowns.nous.active, true);
  } finally {
    mem.close();
  }
});
