'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { createDefaultToolRegistry } = require('../src/tools');
const { Planner } = require('../src/ai/planner');
const { ToolCaller } = require('../src/ai/tool-caller');
const { OpenRouterClient } = require('../src/ai/openrouter');
const { TaskExecutor } = require('../src/planning/executor');
const { RecoveryEngine } = require('../src/planning/recovery');
const { getRequestedAdditions } = require('../src/ai/objective');

function apiResponse({ name, args = {}, content = '', reasoning, reasoningDetails, finishReason = 'stop' } = {}) {
  return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ finish_reason: finishReason,
    message: { role: 'assistant', content, ...(reasoning ? { reasoning } : {}),
      ...(reasoningDetails ? { reasoning_details: reasoningDetails } : {}),
      ...(name ? { tool_calls: [{ id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } : {}) },
  }], usage: { completion_tokens: finishReason === 'length' ? 1500 : 100 } }) };
}

function setup(instruction, next, overrides = {}) {
  const config = buildConfig({
    OPENROUTER_API_KEY: 'test',
    OPENROUTER_MODEL: 'test',
    OPENROUTER_MAX_TOKENS: '1500',
    OPENROUTER_REASONING_EFFORT: 'low',
    AI_MAX_DECISION_TOKENS: '4096',
    AI_DECISION_INTERVAL_MS: '0',
    ...overrides,
  });
  const world = new Map(), items = [];
  const counts = { placed: 0, gathered: 0 };
  const bot = { version: '1.20.4', health: 20, food: 20, game: { dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 3) }, inventory: { slots: [], items: () => items },
    blockAt(p) { const name = world.get(`${p.x},${p.y},${p.z}`) || (p.y === 63 ? 'stone' : 'air');
      return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' }; },
    equip: async item => { bot.heldItem = item; },
    placeBlock: async (ref, face) => { const p = ref.position.plus(face); counts.placed++; world.set(`${p.x},${p.y},${p.z}`, bot.heldItem.name); },
    pathfinder: { goto: async goal => { bot.entity.position = new Vec3(goal.x, goal.y, goal.z); }, setGoal: () => {} },
  };
  const registry = createDefaultToolRegistry({ config });
  registry.register({ name: 'collect_blocks', category: 'mining', parameters: { type: 'object', properties: {
    blockType: { type: 'string' }, count: { type: 'integer' },
  } }, execute: async ({ count }) => { counts.gathered += count; items.push({ name: 'oak_planks', count }); return { ok: true, collected: count }; } });
  const requests = [];
  const client = new OpenRouterClient(config, { fetchImpl: async (_, opts) => {
    requests.push(JSON.parse(opts.body)); return next({ request: requests.at(-1), index: requests.length, counts, world });
  } });
  const caller = new ToolCaller({ config, registry, openrouter: client });
  const planner = new Planner({ config, toolCaller: caller });
  const executor = new TaskExecutor({ config, planner, recovery: new RecoveryEngine({ config }) });
  const task = { instruction, progress: {}, plan: [], currentStep: 0 };
  const run = () => executor.executeTask(task, { getBot: () => bot, abortController: new AbortController() });
  return { task, run, requests, counts, world, items, config, registry, bot, client };
}

const sculpture = { template: 'custom', name: 'compass_sculpture', originX: 0, originY: 64, originZ: 0, blocks: [
  { dx: 0, dy: 0, dz: 0, block: 'oak_planks' }, { dx: 1, dy: 0, dz: 0, block: 'oak_planks' },
  { dx: 1, dy: 1, dz: 0, block: 'oak_planks' },
] };

test('autonomous custom construction recovers truncated reasoning, gathers, builds, and verifies', async () => {
  const details = [{ type: 'reasoning.encrypted', data: 'opaque-context', id: 'reasoning-1' }];
  const s = setup('make a decorative compass sculpture', ({ index, request, counts }) => {
    if (index === 1) return apiResponse({ finishReason: 'length', reasoningDetails: details });
    if (index === 2) {
      assert.equal(request.max_tokens, 3000);
      assert.deepEqual(request.reasoning, { effort: 'minimal' });
      assert.deepEqual(request.messages.find(m => m.reasoning_details)?.reasoning_details, details);
      assert.equal(counts.placed, 0);
      return apiResponse({ name: 'run_checklist', args: { goal: 'Prepare materials and build the sculpture', steps: [
        { title: 'Gather wood', tool: 'collect_blocks', args: { blockType: 'oak_log', count: 3 } },
        { title: 'Build custom sculpture', tool: 'build_blueprint', args: sculpture },
      ] } });
    }
    return apiResponse({ content: 'Built and verified the compass sculpture.' });
  });
  await s.run();
  assert.equal(s.task.status, 'completed', s.task.errorMessage);
  assert.equal(s.task.progress.inferredConstruction, 'build');
  assert.equal(s.task.progress.buildVerification.verifiedCount, 3);
  assert.equal(s.counts.gathered, 3);
  assert.equal(s.counts.placed, 3);
  assert.equal(s.requests.length, 3);
  assert.ok(!s.task._toolHistory.some(t => t.name === 'add_upper_floor'));
});

test('missing materials are recovered within the same task instead of failing a completed build', async () => {
  const s = setup('build a custom compass sculpture', ({ index, request }) => {
    if (index === 1 || index === 3) return apiResponse({ name: 'build_blueprint',
      args: index === 1 ? sculpture : Object.fromEntries(Object.entries(sculpture).reverse()) });
    if (index === 2) {
      assert.ok(request.messages.some(m => m.role === 'tool' && JSON.parse(m.content).errorCode === 'MISSING_BUILD_MATERIALS'));
      return apiResponse({ name: 'collect_blocks', args: { blockType: 'oak_log', count: 3 } });
    }
    return apiResponse({ content: 'Verified all sculpture blocks after gathering the missing materials.' });
  });
  await s.run();
  assert.equal(s.task.status, 'completed', s.task.errorMessage);
  assert.equal(s.requests.length, 4, 'no extra recovery cycle after the successful retry');
  assert.equal(s.task.progress.cycleCount, 1);
  assert.equal(s.counts.placed, 3);
});

test('an unbuilt component stays unverified when another component already succeeded', async () => {
  const s = setup('add a mosaic and a sculpture', ({ index }) => {
    if (index === 1) return apiResponse({ name: 'edit_structure', args: { operations: [
      { op: 'floor', block: 'oak_planks', minX: 0, maxX: 1, minY: 64, maxY: 64, minZ: 0, maxZ: 1 },
    ] } });
    if (index === 2) return apiResponse({ name: 'build_blueprint', args: { ...sculpture,
      originX: 4, blocks: sculpture.blocks.map(b => ({ ...b, block: 'cobblestone' })),
    } });
    return apiResponse({ content: 'Everything is done.' });
  });
  s.items.push({ name: 'oak_planks', count: 4 });
  await s.run();
  assert.equal(s.task.status, 'failed');
  assert.equal(s.task.progress.additionTargets.length, 7);
  assert.equal(s.task.progress.additionVerification.verifiedCount, 4);
  assert.equal(s.task.progress.additionVerification.complete, false);
});

test('a custom addition with a novel name is verified from actual target blocks', async () => {
  const s = setup('add a mosaic medallion to the courtyard', ({ index }) => index === 1
    ? apiResponse({ name: 'edit_structure', args: { operations: [
      { op: 'floor', block: 'oak_planks', minX: 0, maxX: 1, minY: 64, maxY: 64, minZ: 0, maxZ: 1 },
    ] } }) : apiResponse({ content: 'Placed the mosaic medallion.' }));
  s.items.push({ name: 'oak_planks', count: 4 });
  await s.run();
  assert.equal(s.task.status, 'completed', s.task.errorMessage);
  assert.equal(s.task.progress.inferredConstruction, 'modify');
  assert.equal(s.task.progress.additionVerification.expectedCount, 4);
  assert.equal(s.task.progress.additionVerification.verifiedCount, 4);
});

test('procedural additions record generated targets and do not mistake location for another requested floor', async () => {
  assert.deepEqual(getRequestedAdditions('put a statue on the upper floor'), []);
  const s = setup('put a statue on the upper floor', ({ index }) => index === 1 ? apiResponse({ name: 'build_blueprint', args: {
    template: 'platform', width: 2, length: 2, material: 'oak_planks', originX: 0, originY: 64, originZ: 0,
  } }) : apiResponse({ content: 'Placed and verified the requested platform-shaped statue.' }));
  s.items.push({ name: 'oak_planks', count: 4 });
  await s.run();
  assert.equal(s.task.status, 'completed', s.task.errorMessage);
  assert.equal(s.task.progress.additionTargets.length, 4);
  assert.equal(s.task.progress.additionVerification.complete, true);
});

test('truncated tool calls are never executed before a complete response is recovered', async () => {
  const s = setup('build a custom compass sculpture', ({ index, request, counts }) => {
    if (index === 1) return apiResponse({ name: 'place_block', args: { blockType: 'oak_planks', x: 8, y: 64, z: 8 }, finishReason: 'length' });
    if (index === 2) {
      assert.equal(counts.placed, 0);
      assert.ok(request.messages.some(m => m.role === 'tool' && JSON.parse(m.content).errorCode === 'OUTPUT_TRUNCATED'));
      return apiResponse({ name: 'build_blueprint', args: sculpture });
    }
    return apiResponse({ content: 'The complete sculpture was verified.' });
  });
  s.items.push({ name: 'oak_planks', count: 3 });
  await s.run();
  assert.equal(s.task.status, 'completed', s.task.errorMessage);
  assert.equal(s.world.has('8,64,8'), false);
  assert.equal(s.counts.placed, 3);
});

test('request caps and disabled output recovery remain effective for autonomous construction', async () => {
  for (const overrides of [{ AI_MAX_REQUESTS_PER_TASK: '1' }, { AI_MAX_OUTPUT_RECOVERIES: '0' }, { AI_MAX_DECISION_TOKENS: '1000' }]) {
    const s = setup('build a custom compass sculpture', () => apiResponse({ finishReason: 'length', reasoning: 'Designing' }), overrides);
    await s.run();
    assert.equal(s.task.status, 'failed');
    assert.ok(['TASK_REQUEST_LIMIT', 'MODEL_OUTPUT_LIMIT'].includes(s.task.errorCode));
    assert.equal(s.requests.length, 1);
    assert.equal(s.counts.placed, 0);
    if (overrides.AI_MAX_DECISION_TOKENS) assert.equal(s.requests[0].max_tokens, 1000);
  }
});

test('long construction history preserves the original objective when tool history is trimmed', () => {
  const caller = new ToolCaller({ config: { ai: { contextHistoryLimit: 4 } } });
  const messages = [{ role: 'user', content: 'CURRENT OBJECTIVE: "build a custom observatory"\n\nOld inventory: stale' },
    ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i}` }))];
  const trimmed = caller._trimConversation('system', messages);
  assert.equal(trimmed[1].content, 'CURRENT OBJECTIVE: "build a custom observatory"');
  assert.ok(!trimmed.some(m => m.content.includes('stale')));
});
