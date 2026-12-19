'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');

const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { ExperienceBrain } = require('../src/memory/experience-brain');
const { parseThoughtIntent } = require('../src/brain/local-thought-cache');
const { ToolRegistry } = require('../src/tools/registry');
const { ToolCaller } = require('../src/ai/tool-caller');
const { Planner } = require('../src/ai/planner');
const { RecoveryEngine } = require('../src/planning/recovery');
const { TaskExecutor } = require('../src/planning/executor');

function makeRuntime({ dbPath = ':memory:', env = {} } = {}) {
  const cfg = buildConfig({
    OPENROUTER_API_KEY: 'test-key',
    AI_DECISION_INTERVAL_MS: '0',
    AI_LOCAL_THOUGHT_CACHE: 'true',
    AI_LOCAL_FAST_THOUGHTS: 'true',
    ...env,
  });
  const mem = new MemoryManager(dbPath);
  const brain = new ExperienceBrain({ memoryManager: mem, config: cfg });
  mem.experienceBrain = brain;
  const registry = new ToolRegistry({ config: cfg });
  registry.brain = brain;
  return { cfg, mem, brain, registry };
}

test('LocalThoughtCache stores verified thought process and replays repeat/scaled commands with 0 LLM requests', async () => {
  const { cfg, mem, brain, registry } = makeRuntime();
  try {
    let logs = 0;
    let llmCalls = 0;
    let toolExecs = 0;

    const bot = {
      username: 'DimpyBot',
      health: 20,
      food: 20,
      game: { dimension: 'overworld', gameMode: 'survival' },
      entity: { position: new Vec3(0, 64, 0) },
      entities: {},
      inventory: {
        slots: [],
        items: () => (logs > 0 ? [{ name: 'oak_log', count: logs }] : []),
      },
    };

    registry.register({
      name: 'collect_blocks',
      category: 'mining',
      parameters: {
        type: 'object',
        properties: { blockType: { type: 'string' }, count: { type: 'number' } },
      },
      execute: async ({ count = 1 }) => {
        toolExecs += 1;
        logs += Number(count) || 1;
        return { ok: true, blockType: 'oak_log', collected: Number(count) || 1, minedCount: Number(count) || 1 };
      },
    });

    const fakeOpenRouter = {
      getProviderConfig: () => ({ maxTokens: 800 }),
      chatCompletion: async ({ messages }) => {
        llmCalls += 1;
        const hasToolMsg = messages.some((m) => m.role === 'tool');
        if (!hasToolMsg) {
          return {
            content: '',
            reasoning: 'Nearest oak trees are right outside; collect 16 oak_log directly.',
            toolCalls: [{ id: 'tc1', name: 'collect_blocks', arguments: { blockType: 'oak_log', count: 16 } }],
            rawAssistantMessage: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'collect_blocks', arguments: '{"blockType":"oak_log","count":16}' } }],
            },
          };
        }
        return {
          content: 'Collected 16 oak logs.',
          toolCalls: [],
          rawAssistantMessage: { role: 'assistant', content: 'Collected 16 oak logs.' },
        };
      },
    };

    const toolCaller = new ToolCaller({ openrouter: fakeOpenRouter, registry, config: cfg });
    const planner = new Planner({ openrouter: fakeOpenRouter, toolCaller, memoryManager: mem, config: cfg });
    const executor = new TaskExecutor({
      planner,
      recovery: new RecoveryEngine({ config: cfg, registry }),
      memoryManager: mem,
      config: cfg,
    });

    // First execution is a candidate; a second distinct successful run is
    // required before it becomes a reusable local procedure.
    const task1 = { id: 't1', instruction: 'mine 16 oak logs', status: 'pending', plan: [], progress: {} };
    const res1 = await executor.executeTask(task1, {
      getBot: () => bot,
      abortController: new AbortController(),
    });
    assert.equal(res1.status, 'completed');
    assert.equal(logs, 16);
    assert.equal(llmCalls, 2);

    assert.equal(mem.getTypedMemorySnapshot('overworld').thoughtProcesses.length, 0);
    const confirmation = await executor.executeTask({ id: 't1-confirm', instruction: 'mine 16 oak logs', status: 'pending', plan: [], progress: {} },
      { getBot: () => bot, abortController: new AbortController() });
    assert.equal(confirmation.status, 'completed');
    assert.equal(logs, 32);
    const typedSnap = mem.getTypedMemorySnapshot('overworld');
    assert.equal(typedSnap.thoughtProcesses.length, 1);
    assert.equal(typedSnap.thoughtProcesses[0].thoughtKey, 'gather:oak_log');

    // 2. Second command (scaled from 16 -> 32) executes locally with ZERO LLM API calls
    const llmCallsBefore = llmCalls;
    const task2 = { id: 't2', instruction: 'chop 32 oak logs', status: 'pending', plan: [], progress: {} };
    const thoughtsSeen = [];
    const res2 = await executor.executeTask(task2, {
      getBot: () => bot,
      abortController: new AbortController(),
      onThought: async (info) => thoughtsSeen.push(info),
    });

    assert.equal(res2.status, 'completed');
    assert.equal(llmCalls, llmCallsBefore, 'repeat scaled command must not hit remote LLM');
    assert.equal(logs, 64);
    assert.equal(toolExecs, 3);
    assert.equal(res2.progress?.localBrainUsed, true);
    assert.ok(thoughtsSeen.some((t) => t.kind === 'local-brain'));
  } finally {
    brain.close();
    mem.close();
  }
});

test('LocalThoughtCache checks pickaxe preconditions and never caches P0 structure tasks', async () => {
  const { cfg, mem, brain, registry } = makeRuntime();
  try {
    assert.equal(parseThoughtIntent('fix this house').cacheable, false);
    assert.equal(parseThoughtIntent('build a cozy cottage').cacheable, false);

    let hasIronPickaxe = true;
    let diamonds = 0;
    let llmCalls = 0;

    const bot = {
      username: 'DimpyBot',
      health: 20,
      food: 20,
      game: { dimension: 'overworld', gameMode: 'survival' },
      entity: { position: new Vec3(0, -58, 0) },
      entities: {},
      inventory: {
        slots: [],
        items: () => {
          const out = [hasIronPickaxe ? { name: 'iron_pickaxe', count: 1 } : { name: 'wooden_pickaxe', count: 1 }];
          if (diamonds > 0) out.push({ name: 'diamond', count: diamonds });
          return out;
        },
      },
    };

    registry.register({
      name: 'collect_blocks',
      category: 'mining',
      parameters: { type: 'object', properties: { blockType: { type: 'string' }, count: { type: 'number' } } },
      execute: async () => {
        diamonds += 5;
        return { ok: true, blockType: 'diamond_ore', collected: 5, minedCount: 5 };
      },
    });

    const sharedOpenRouter = {
      getProviderConfig: () => ({ maxTokens: 600 }),
      chatCompletion: async ({ messages }) => {
        llmCalls += 1;
        if (!messages.some((m) => m.role === 'tool')) {
          return {
            content: '',
            toolCalls: [{ id: 'tc_d1', name: 'collect_blocks', arguments: { blockType: 'diamond_ore', count: 5 } }],
            rawAssistantMessage: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'tc_d1', type: 'function', function: { name: 'collect_blocks', arguments: '{"blockType":"diamond_ore","count":5}' } }],
            },
          };
        }
        return { content: 'Crafted iron pickaxe and mined diamonds.', toolCalls: [], rawAssistantMessage: { role: 'assistant', content: 'Done.' } };
      },
    };
    const executor = new TaskExecutor({
      planner: new Planner({
        openrouter: sharedOpenRouter,
        toolCaller: new ToolCaller({
          openrouter: sharedOpenRouter,
          registry,
          config: cfg,
        }),
        memoryManager: mem,
        config: cfg,
      }),
      recovery: new RecoveryEngine({ config: cfg, registry }),
      memoryManager: mem,
      config: cfg,
    });

    // Save verified diamond thought process learned while holding iron_pickaxe
    const seedDiamond = {
      id: 'seed_d',
      instruction: 'mine 5 diamonds',
      status: 'completed',
      _startSnapshot: { health: 20, gameMode: 'survival', dimension: 'overworld', inventoryCounts: { iron_pickaxe: 1 } },
      _endSnapshot: { health: 20, gameMode: 'survival', dimension: 'overworld', inventoryCounts: { iron_pickaxe: 1, diamond: 5 } },
      _toolHistory: [{ name: 'collect_blocks', args: { blockType: 'diamond_ore', count: 5 }, ok: true, summary: { learning: { verified: true } } }],
    };
    brain.localThoughts.saveFromTask(seedDiamond);
    brain.localThoughts.saveFromTask({ ...seedDiamond, id: 'seed_d_confirm' });

    // Bot currently only has wooden_pickaxe -> must bypass local replay and invoke LLM
    hasIronPickaxe = false;
    const out = await executor.executeTask(
      { id: 't_precond', instruction: 'mine 5 diamonds', status: 'pending', plan: [], progress: {} },
      { getBot: () => bot, abortController: new AbortController() }
    );
    assert.equal(out.status, 'completed');
    assert.ok(llmCalls >= 1, 'precondition mismatch must fall back to LLM');
  } finally {
    brain.close();
    mem.close();
  }
});

test('LocalThoughtCache falls back smoothly to LLM when local replay fails or comes up short', async () => {
  const { cfg, mem, brain, registry } = makeRuntime();
  try {
    let coal = 0;
    let llmCalls = 0;
    let firstAttempt = true;

    const bot = {
      username: 'DimpyBot',
      health: 20,
      food: 20,
      game: { dimension: 'overworld', gameMode: 'survival' },
      entity: { position: new Vec3(0, 64, 0) },
      entities: {},
      inventory: {
        slots: [],
        items: () => (coal > 0 ? [{ name: 'coal', count: coal }] : []),
      },
    };

    registry.register({
      name: 'collect_blocks',
      category: 'mining',
      parameters: { type: 'object', properties: { blockType: { type: 'string' }, count: { type: 'number' } } },
      execute: async ({ count }) => {
        if (firstAttempt) {
          firstAttempt = false;
          coal += 2; // short of target 8!
          return { ok: true, blockType: 'coal_ore', collected: 2, minedCount: 2 };
        }
        coal += Number(count) || 6;
        return { ok: true, blockType: 'coal_ore', collected: Number(count) || 6, minedCount: Number(count) || 6 };
      },
    });

    const seedCoal = {
      id: 'seed_coal',
      instruction: 'mine 8 coal',
      status: 'completed',
      _startSnapshot: { health: 20, gameMode: 'survival', dimension: 'overworld', inventoryCounts: {} },
      _endSnapshot: { health: 20, gameMode: 'survival', dimension: 'overworld', inventoryCounts: { coal: 8 } },
      _toolHistory: [{ name: 'collect_blocks', args: { blockType: 'coal_ore', count: 8 }, ok: true, summary: { learning: { verified: true } } }],
    };
    brain.localThoughts.saveFromTask(seedCoal);
    brain.localThoughts.saveFromTask({ ...seedCoal, id: 'seed_coal_confirm' });

    const fakeOpenRouter = {
      getProviderConfig: () => ({ maxTokens: 600 }),
      chatCompletion: async () => {
        llmCalls += 1;
        if (coal < 8) {
          return {
            content: '',
            toolCalls: [{ id: 'tc_fix', name: 'collect_blocks', arguments: { blockType: 'coal_ore', count: 6 } }],
            rawAssistantMessage: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'tc_fix', type: 'function', function: { name: 'collect_blocks', arguments: '{"blockType":"coal_ore","count":6}' } }],
            },
          };
        }
        return { content: 'Finished mining 8 coal.', toolCalls: [], rawAssistantMessage: { role: 'assistant', content: 'Done.' } };
      },
    };

    const toolCaller = new ToolCaller({ openrouter: fakeOpenRouter, registry, config: cfg });
    const planner = new Planner({ openrouter: fakeOpenRouter, toolCaller, memoryManager: mem, config: cfg });
    const executor = new TaskExecutor({
      planner,
      recovery: new RecoveryEngine({ config: cfg, registry }),
      memoryManager: mem,
      config: cfg,
    });

    const res = await executor.executeTask(
      { id: 't_fallback', instruction: 'mine 8 coal', status: 'pending', plan: [], progress: {} },
      { getBot: () => bot, abortController: new AbortController() }
    );

    assert.equal(res.status, 'completed');
    assert.equal(coal, 8);
    assert.ok(llmCalls >= 1, 'short local replay must seamlessly fall back to LLM');
  } finally {
    brain.close();
    mem.close();
  }
});

test('Deterministic fast thoughts execute eat/sleep/return/follow immediately without LLM calls', async () => {
  const { cfg, mem, brain, registry } = makeRuntime();
  try {
    let llmCalls = 0;
    const ran = [];

    for (const toolName of ['eat_food', 'sleep_in_bed', 'return_to_base', 'follow_player']) {
      registry.register({
        name: toolName,
        category: 'interaction',
        parameters: { type: 'object', properties: { username: { type: 'string' } } },
        execute: async (args) => {
          ran.push({ toolName, args });
          if (toolName === 'eat_food') { bot.food = 20; return { ok: true, ate: 'cooked_beef' }; }
          if (toolName === 'sleep_in_bed') return { ok: true, bedPosition: { x: 10, y: 64, z: 10 }, wokeNormally: true };
          bot.entity.position.x += 2;
          return { ok: true };
        },
      });
    }

    const bot = {
      username: 'DimpyBot',
      health: 18,
      food: 19,
      game: { dimension: 'overworld', gameMode: 'survival' },
      entity: { position: new Vec3(10, 64, 10) },
      entities: {},
      inventory: { slots: [], items: () => [] },
    };

    const fakeOpenRouter = {
      getProviderConfig: () => ({ maxTokens: 500 }),
      chatCompletion: async () => {
        llmCalls += 1;
        return { content: 'Should not be called', toolCalls: [], rawAssistantMessage: { role: 'assistant', content: '' } };
      },
    };

    const toolCaller = new ToolCaller({ openrouter: fakeOpenRouter, registry, config: cfg });
    const planner = new Planner({ openrouter: fakeOpenRouter, toolCaller, memoryManager: mem, config: cfg });
    const executor = new TaskExecutor({
      planner,
      recovery: new RecoveryEngine({ config: cfg, registry }),
      memoryManager: mem,
      config: cfg,
    });

    for (const instruction of ['eat food', 'sleep in bed', 'return to base', 'follow Steve']) {
      const res = await executor.executeTask(
        { id: `fast_${instruction}`, instruction, requestedBy: 'Steve', status: 'pending', plan: [], progress: {} },
        { getBot: () => bot, abortController: new AbortController() }
      );
      assert.equal(res.status, 'completed');
    }

    assert.equal(llmCalls, 0);
    assert.deepEqual(
      ran.map((r) => r.toolName),
      ['eat_food', 'sleep_in_bed', 'return_to_base', 'follow_player']
    );
    assert.equal(ran[3].args.username, 'Steve');
  } finally {
    brain.close();
    mem.close();
  }
});
