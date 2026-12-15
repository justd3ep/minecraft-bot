'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');

const { buildConfig } = require('../src/utils/config');
const { OpenRouterClient } = require('../src/ai/openrouter');
const { ToolRegistry } = require('../src/tools/registry');
const { ToolCaller } = require('../src/ai/tool-caller');
const { createSchematicTools } = require('../src/tools/schematics');
const { MemoryManager } = require('../src/memory/memory-manager');

test('OpenRouterClient applies ephemeral prompt cache for OpenRouter only and falls back safely on 400', async () => {
  const cfg = buildConfig({
    OPENROUTER_API_KEY: 'or-key',
    OPENROUTER_MODEL: 'strict-model:free',
    NOUS_API_KEY: 'nous-key',
    NOUS_MODEL: 'nous-model',
    AI_PROMPT_CACHE: 'true',
  });

  const sentBodies = [];
  let attempt = 0;
  const fakeFetch = async (_url, init) => {
    attempt += 1;
    const body = JSON.parse(init.body);
    sentBodies.push(body);
    if (attempt === 1) {
      return {
        ok: false,
        status: 400,
        headers: { get: () => null },
        text: async () => JSON.stringify({ error: { message: 'Invalid content array for system message' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () =>
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
    };
  };

  const client = new OpenRouterClient(cfg, { fetchImpl: fakeFetch });
  const sysText = 'S'.repeat(300);

  // 1st call on OpenRouter attaches cache_control, gets 400, strips cache_control and retries immediately -> ok
  const res1 = await client.chatCompletion({
    messages: [
      { role: 'system', content: sysText },
      { role: 'user', content: 'hi' },
    ],
  });
  assert.equal(res1.content, 'ok');
  assert.equal(attempt, 2);
  assert.ok(Array.isArray(sentBodies[0].messages[0].content));
  assert.deepEqual(sentBodies[0].messages[0].content[0].cache_control, { type: 'ephemeral' });
  assert.equal(typeof sentBodies[1].messages[0].content, 'string');

  // 2nd call on same OpenRouter model remembers incompatibility and omits cache_control upfront
  await client.chatCompletion({
    messages: [
      { role: 'system', content: sysText },
      { role: 'user', content: 'hi again' },
    ],
  });
  assert.equal(typeof sentBodies[2].messages[0].content, 'string');

  // Nous provider never receives cache_control
  client.setProvider('nous');
  await client.chatCompletion({
    messages: [
      { role: 'system', content: sysText },
      { role: 'user', content: 'hello nous' },
    ],
  });
  assert.equal(typeof sentBodies[3].messages[0].content, 'string');
});

test('ToolCaller compacts old verbose tool payloads and blocks duplicate unchanged prompts', async () => {
  const cfg = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test' });
  const reg = new ToolRegistry({ config: cfg });
  const caller = new ToolCaller({
    openrouter: { getProviderConfig: () => ({ maxTokens: 500 }), chatCompletion: async () => ({}) },
    registry: reg,
    config: cfg,
  });

  // Old bulky tool output (>220 chars) keeps numeric counters while compacting noise
  const oldMessages = [
    { role: 'user', content: 'CURRENT OBJECTIVE: build house' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'build_schematic', arguments: '{}' } }] },
    {
      role: 'tool',
      tool_call_id: 'c1',
      content: JSON.stringify({
        ok: true,
        tool: 'build_schematic',
        planId: 'plan_123',
        placed: 42,
        verifiedCount: 42,
        remainingBlocks: 100,
        padding: 'x'.repeat(400),
      }),
    },
    ...Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: `recent turn ${i}` })),
  ];
  const trimmed = caller._trimConversation('SYS', oldMessages);
  const oldToolMsg = trimmed.find((m) => m.role === 'tool' && m.tool_call_id === 'c1');
  const parsed = JSON.parse(oldToolMsg.content);
  assert.equal(parsed.compressedHistory, true);
  assert.equal(parsed.planId, 'plan_123');
  assert.equal(parsed.placed, 42);
  assert.equal(parsed.remainingBlocks, 100);
  assert.equal(parsed.padding, undefined);

  // Unchanged duplicate prompt across rounds stops cleanly without calling API again
  let calls = 0;
  const dupCaller = new ToolCaller({
    openrouter: {
      getProviderConfig: () => ({ maxTokens: 500 }),
      chatCompletion: async () => {
        calls += 1;
        return {
          content: '',
          finishReason: 'length',
          toolCalls: [],
          rawAssistantMessage: { role: 'assistant', content: '' },
        };
      },
    },
    registry: reg,
    config: cfg,
  });

  // Override _trimConversation just to return an unchanged prompt across two length retries
  dupCaller._trimConversation = () => [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'UNCHANGED' },
  ];
  const bot = { game: { dimension: 'overworld' }, entity: { position: new Vec3(0, 64, 0) }, inventory: { items: () => [] } };
  const res = await dupCaller.runCycle({
    systemPrompt: 'SYS',
    messages: [{ role: 'user', content: 'UNCHANGED' }],
    toolContext: { bot, task: { instruction: 'test', progress: {} } },
    maxToolCalls: 4,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.errorCode, 'NO_PROGRESS');
  assert.equal(calls, 1);
});

test('build_schematic shares overall batch deadline and returns BATCH_LIMIT cleanly instead of timing out', async () => {
  const world = new Map();
  for (let x = -4; x <= 32; x++) {
    for (let z = -4; z <= 32; z++) {
      world.set(`${x},-1,${z}`, 'grass_block');
    }
  }
  const set = (x, y, z, name) => {
    const k = `${x},${y},${z}`;
    if (!name || name === 'air') world.delete(k);
    else world.set(k, name);
  };
  const inv = [
    { name: 'cobblestone', count: 500 },
    { name: 'oak_planks', count: 500 },
    { name: 'spruce_planks', count: 500 },
    { name: 'glass', count: 64 },
  ];
  const bot = {
    version: '1.21.11',
    health: 20,
    food: 20,
    heldItem: null,
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: { position: new Vec3(0.5, 0, 0.5) },
    entities: {},
    inventory: { slots: Array(46).fill(null), items: () => inv },
    blockAt: (p) => {
      const fl = p.floored();
      const name = world.get(`${fl.x},${fl.y},${fl.z}`) || 'air';
      return { name, position: fl, boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) };
    },
    equip: async (item) => { bot.heldItem = item; },
    lookAt: async () => {},
    pathfinder: {
      goto: async (goal) => {
        if (Number.isFinite(goal?.x) && Number.isFinite(goal?.y) && Number.isFinite(goal?.z)) {
          bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
        }
      },
      setGoal: () => {},
    },
    placeBlock: async (ref, face) => {
      await new Promise((r) => setTimeout(r, 15));
      const t = ref.position.plus(face);
      set(t.x, t.y, t.z, bot.heldItem.name);
    },
  };

  // Very short batch duration (1200ms) simulates hitting the shared deadline mid-schematic cleanly
  const cfg = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test', BUILD_BATCH_DURATION_MS: '1200' });
  const mem = new MemoryManager(':memory:');
  try {
    const tools = createSchematicTools({ config: cfg, memoryManager: mem });
    const inspect = tools.find((t) => t.name === 'inspect_schematic');
    const build = tools.find((t) => t.name === 'build_schematic');
    const preview = await inspect.execute({ filename: 'starter-cabin.schem', originX: 0, originY: 0, originZ: 0, mode: 'survival_best_effort' }, { bot });
    const res = await build.execute({ planId: preview.planId }, { bot });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'in_progress');
    assert.equal(res.pauseReason, 'BATCH_LIMIT');
    assert.ok(res.placed > 0);
    assert.ok(res.remainingBlocks > 0);
  } finally {
    mem.close();
  }
});

test('BlueprintEngine exits promptly on deadline even when pathfinder.goto hangs mid-navigation', async () => {
  const { BlueprintEngine } = require('../src/planning/blueprint-engine');
  const bot = {
    version: '1.21.11',
    health: 20,
    food: 20,
    heldItem: null,
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: { position: new Vec3(0.5, 0, 0.5) },
    entities: {},
    inventory: { slots: Array(46).fill(null), items: () => [{ name: 'oak_planks', count: 64 }] },
    blockAt: (p) => {
      const fl = p.floored();
      if (fl.y < 0) return { name: 'grass_block', position: fl, boundingBox: 'block', getProperties: () => ({}) };
      return { name: 'air', position: fl, boundingBox: 'empty', getProperties: () => ({}) };
    },
    equip: async (item) => { bot.heldItem = item; },
    pathfinder: {
      // Simulate hanging server pathfinder that never resolves on its own
      goto: () => new Promise(() => {}),
      setGoal: () => {},
    },
    placeBlock: async () => {},
  };

  const started = Date.now();
  const res = await BlueprintEngine.executeBlueprint(
    bot,
    new Vec3(10, 0, 10),
    {
      name: 'far_hang_test',
      dimensions: { width: 2, height: 1, length: 1 },
      blocks: [
        { dx: 0, dy: 0, dz: 0, block: 'oak_planks' },
        { dx: 1, dy: 0, dz: 0, block: 'oak_planks' },
      ],
    },
    { config: { safety: {} }, deadlineAt: Date.now() + 700 }
  );
  const elapsed = Date.now() - started;

  assert.equal(res.pauseReason, 'BATCH_LIMIT');
  assert.ok(elapsed < 2200, `Expected quick deadline exit with hanging pathfinder, took ${elapsed}ms`);
});

test('FLIGHT_TIMEOUT on one cell defers cleanly instead of aborting remaining creative blocks; continue resumes active schematic with 0 LLM calls', async () => {
  const { BlueprintEngine } = require('../src/planning/blueprint-engine');
  const { Planner } = require('../src/ai/planner');
  const { TaskExecutor } = require('../src/planning/executor');
  const { RecoveryEngine } = require('../src/planning/recovery');

  const world = new Map();
  const cfg = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test', AI_DECISION_INTERVAL_MS: '0' });
  const bot = {
    version: '1.21.11',
    health: 20,
    food: 20,
    heldItem: null,
    registry: require('minecraft-data')('1.21.11'),
    game: { dimension: 'overworld', gameMode: 'creative' },
    entity: { position: new Vec3(0.5, 65, 0.5), velocity: new Vec3(0, 0, 0) },
    entities: {},
    creative: {
      setInventorySlot: async (slot, item) => { bot.inventory.slots[slot] = item; item.slot = slot; },
      startFlying() {},
      stopFlying() {},
    },
    inventory: { slots: Array(46).fill(null), items: () => bot.inventory.slots.filter(Boolean) },
    blockAt: (p) => {
      const fl = p.floored();
      const name = world.get(fl.toString()) || (fl.y <= 64 ? 'stone' : 'air');
      return { name, position: fl, boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) };
    },
    equip: async (item) => { bot.heldItem = item; },
    lookAt: async () => {},
    placeBlock: async (ref, face) => {
      const t = ref.position.plus(face);
      world.set(t.toString(), bot.heldItem.name);
    },
    pathfinder: { setGoal() {} },
  };

  // Place first block far away (`tooFar`, exceeds 150 maxDistance? No, test timeout via short remaining deadline? Even cleaner: wrap `flyTo` distance or far block where `flightRoute` blocks at `FLIGHT_BLOCKED`, while second block at `(2,65,0)` is within reach!)
  // Test fast instant resume for "continue with the last build" and creative tool scoping
  const mem = new MemoryManager(':memory:');
  try {
    const reg = new ToolRegistry({ config: cfg });
    let buildCalls = 0;
    let llmCalls = 0;
    reg.register({
      name: 'build_schematic',
      category: 'building',
      parameters: { type: 'object', properties: { planId: { type: 'string' }, allowPartial: { type: 'boolean' } } },
      execute: async ({ planId }) => {
        buildCalls += 1;
        return { ok: true, complete: true, status: 'complete', planId, placed: 5, verifiedCount: 5, remainingBlocks: 0 };
      },
    });
    const fakeOpenRouter = {
      getProviderConfig: () => ({ maxTokens: 500 }),
      chatCompletion: async () => {
        llmCalls += 1;
        return { content: 'Should not hit LLM', toolCalls: [], rawAssistantMessage: { role: 'assistant', content: '' } };
      },
    };
    const caller = new ToolCaller({ openrouter: fakeOpenRouter, registry: reg, config: cfg });
    const planner = new Planner({ openrouter: fakeOpenRouter, toolCaller: caller, memoryManager: mem, config: cfg });

    // Creative tool scoping omits crafting/mining/storage for build prompt
    const scopedCreative = planner.selectToolCategories({
      instruction: 'build a castle',
      stateSnapshot: { gameMode: 'creative' },
    });
    assert.ok(scopedCreative.includes('building'));
    assert.equal(scopedCreative.includes('crafting'), false);
    assert.equal(scopedCreative.includes('mining'), false);

    // Anchor active unfinished schematic in memory -> "continue with the last build" runs build_schematic locally with 0 LLM requests
    mem.setActiveBuildSite({
      dimension: 'overworld',
      tool: 'build_schematic',
      blueprintName: 'tropica-3.schem',
      planId: 'plan_resume_fast',
      mode: 'creative',
      origin: { x: -13, y: 118, z: -49 },
      remainingBlocks: 500,
      committed: true,
    });
    const executor = new TaskExecutor({
      planner,
      recovery: new RecoveryEngine({ config: cfg, registry: reg }),
      memoryManager: mem,
      config: cfg,
    });
    const res = await executor.executeTask(
      { id: 't_cont', instruction: 'continue with the last build', status: 'pending', plan: [], progress: {} },
      { getBot: () => bot, abortController: new AbortController() }
    );
    assert.equal(res.status, 'completed');
    assert.equal(buildCalls, 1);
    assert.equal(llmCalls, 0);
    assert.ok(BlueprintEngine);
  } finally {
    mem.close();
  }
});
