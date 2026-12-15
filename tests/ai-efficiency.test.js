'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ToolCaller } = require('../src/ai/tool-caller');
const { ToolRegistry } = require('../src/tools/registry');
const { OpenRouterClient } = require('../src/ai/openrouter');
const { TaskManager } = require('../src/planning/task-manager');
const { TaskExecutor } = require('../src/planning/executor');
const { RecoveryEngine } = require('../src/planning/recovery');
const { buildConfig } = require('../src/utils/config');
const { createSystemTools } = require('../src/tools/system');
const { Planner } = require('../src/ai/planner');
const { Vec3 } = require('vec3');
const { BlueprintEngine } = require('../src/planning/blueprint-engine');
const { getStructureCompletionIssue } = require('../src/ai/objective');

test('intact scan alone cannot complete a repair request', () => {
  const issue = getStructureCompletionIssue({ instruction: 'fix this house', progress: { structureVerification: { isIntact: true } } });
  assert.match(issue, /No repair changes were verified/);
});
const { getStructureObjective } = require('../src/ai/objective');

function response(name, args = {}, id = 'call') {
  const message = name ? { role: 'assistant', content: '', tool_calls: [{
    id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  }] } : { role: 'assistant', content: 'Done' };
  return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message }] }) };
}

function setup(next, ai = {}) {
  const config = buildConfig({
    OPENROUTER_API_KEY: 'test',
    OPENROUTER_MODEL: 'test',
    OPENROUTER_MAX_TOKENS: '1500',
    OPENROUTER_REASONING_EFFORT: 'low',
    AI_MAX_DECISION_TOKENS: '4096',
  });
  Object.assign(config.ai, ai);
  const registry = new ToolRegistry({ config });
  const client = new OpenRouterClient(config, { fetchImpl: async (_, opts) => next(JSON.parse(opts.body)) });
  const caller = new ToolCaller({ config, registry, openrouter: client });
  const task = { instruction: 'fix this house', progress: {}, plan: [], currentStep: 0 };
  const run = () => caller.runCycle({ systemPrompt: 'Repair', messages: [], toolContext: { task }, maxToolCalls: 2 });
  const register = (name, category, execute, parameters = { type: 'object', properties: {} }) =>
    registry.register({ name, category, execute, parameters, requiresBot: false });
  return { config, registry, client, caller, task, run, register };
}

test('inspection loop stops across cycle boundaries without automatic reruns', async () => {
  let scans = 0;
  const s = setup(() => response('scan_structure'));
  s.register('scan_structure', 'perception', async () => { scans++; return { ok: true }; });
  let result;
  for (let attempt = 0; attempt < 4; attempt++) {
    result = await s.run();
    if (result.status === 'blocked') break;
  }
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'NO_PROGRESS');
  assert.equal(scans, 1);
  assert.ok(s.client.sessionUsage.requests <= 6);
  const tm = new TaskManager({ config: s.config });
  for (const errorCode of ['NO_PROGRESS', 'TASK_REQUEST_LIMIT', 'MAX_PLANNING_CYCLES', 'BAD_REQUEST']) {
    tm._maybeAutoRerun({ errorCode });
    assert.equal(tm.rerunTimer, null);
  }
});

test('task request cap stops successful action loops even when cycles reset', async () => {
  const s = setup(() => response('edit_structure'), { maxRequestsPerTask: 3 });
  s.register('edit_structure', 'building', async () => ({ ok: true }));
  await s.run();
  const result = await s.run();
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'TASK_REQUEST_LIMIT');
  assert.equal(s.client.sessionUsage.requests, 3);
});

test('three identical failures stop within one cycle', async () => {
  const s = setup(() => response('edit_structure'));
  s.register('edit_structure', 'building', async () => ({ ok: false, errorCode: 'NO_PATH', error: 'Unreachable' }));
  await s.run();
  const result = await s.run();
  assert.equal(result.status, 'blocked');
  assert.match(result.finalText, /same tool failed three times/);
  assert.equal(s.client.sessionUsage.requests, 3);
});

test('inspection guards also cover checklist substeps', async () => {
  let scans = 0;
  const s = setup(() => response('run_checklist', { steps: Array.from({ length: 12 }, () => ({
    title: 'Scan again', tool: 'scan_structure', args: {},
  })) }));
  s.register('scan_structure', 'perception', async () => { scans++; return { ok: true }; });
  s.registry.registerMany(createSystemTools({ config: s.config, getRegistry: () => s.registry }));
  const result = await s.run();
  assert.equal(result.status, 'blocked');
  assert.equal(scans, 1);
  assert.equal(s.client.sessionUsage.requests, 1);
});

test('replanning a checklist preserves verified steps and avoids repeating them', async () => {
  const s = setup(() => response('step_collect'));
  let collected = 0;
  let crafted = 0;
  s.register('step_collect', 'mining', async () => { collected++; return { ok: true, collected: 4 }; });
  s.register('step_craft', 'crafting', async () => { crafted++; return { ok: true, crafted: 16 }; });
  s.registry.registerMany(createSystemTools({ config: s.config, getRegistry: () => s.registry }));
  const context = { task: s.task };
  const first = { title: 'Collect wood', tool: 'step_collect', args: {} };
  const second = { title: 'Craft planks', tool: 'step_craft', args: {} };
  await s.registry.executeTool('run_checklist', { steps: [first] }, context);
  await s.registry.executeTool('run_checklist', { steps: [first, second] }, context);
  assert.equal(collected, 1);
  assert.equal(crafted, 1);
  assert.equal(s.task.plan.length, 2);
  assert.ok(s.task.plan.every(step => step.status === 'done'));
});

test('malformed repair call recovers with valid history, edits, then verifies in four requests', async () => {
  let requests = 0;
  let repaired = false;
  const s = setup(body => {
    requests++;
    for (const msg of body.messages) {
      for (const tc of msg.tool_calls || []) JSON.parse(tc.function.arguments);
    }
    if (requests === 1) return response('edit_structure', '{bad json');
    if (requests === 2) {
      assert.ok(body.messages.some(m => m.role === 'tool' && JSON.parse(m.content).errorCode === 'MALFORMED_TOOL_ARGUMENTS'));
      return response('edit_structure', { operations: [{ op: 'place', block: 'oak_planks', x: 1, y: 4, z: 1 }] });
    }
    if (requests === 3) return response('scan_structure');
    return response(null);
  });
  s.register('edit_structure', 'building', async () => { repaired = true; return { ok: true, placedCount: 1 }; }, {
    type: 'object', properties: { operations: { type: 'array' } }, required: ['operations'],
  });
  s.register('scan_structure', 'perception', async () => ({ ok: true, damageReport: { isIntact: repaired } }));
  s.config.ai.maxToolCallsPerCycle = 8;
  const planner = new Planner({ toolCaller: s.caller, config: s.config });
  const result = await planner.runReasoningCycle({ task: s.task, conversationHistory: [] });
  assert.equal(result.status, 'completed');
  assert.equal(repaired, true);
  assert.equal(s.task.progress.structureVerification.isIntact, true);
  assert.equal(requests, 4);
});

test('executor treats a blocked cycle as terminal and preserves the reason', async () => {
  const config = buildConfig();
  const executor = new TaskExecutor({ config, recovery: new RecoveryEngine({ config }), planner: {
    runReasoningCycle: async () => ({ status: 'blocked', errorCode: 'NO_PROGRESS', finalText: 'Target unclear', messages: [], executedTools: [] }),
  } });
  const task = { instruction: 'fix house', plan: [{ title: 'Repair' }], progress: {} };
  const bot = { entity: { position: new Vec3(0, 64, 0) }, inventory: { items: () => [], slots: [] } };
  await executor.executeTask(task, { getBot: () => bot, abortController: new AbortController() });
  assert.equal(task.status, 'failed');
  assert.equal(task.errorCode, 'NO_PROGRESS');
  assert.equal(task.errorMessage, 'Target unclear');
});

test('repair planner stops on an unverified final answer with no tool actions', async () => {
  const config = buildConfig();
  const planner = new Planner({ config, toolCaller: { runCycle: async () => ({
    status: 'completed', finalText: 'Target house is unclear.', executedTools: [], messages: [],
  }) } });
  const result = await planner.runReasoningCycle({
    task: { instruction: 'fix the house', plan: [], currentStep: 0 }, conversationHistory: [],
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'NO_PROGRESS');
  assert.match(result.finalText, /Target house is unclear/);
});

test('start building cannot complete from reasoning-only responses and an incidental seed pickup', async () => {
  let requests = 0;
  const s = setup(() => {
    requests++;
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: {
      role: 'assistant', content: '', reasoning: 'Assessing inventory and nearby threats to resume building the 7x9 house.',
    } }] }) };
  });
  s.task.instruction = 'start building the house again';
  const planner = new Planner({ config: s.config, toolCaller: s.caller });
  const executor = new TaskExecutor({ config: s.config, planner, recovery: new RecoveryEngine({ config: s.config }) });
  const bot = { entity: { position: new Vec3(0, 64, 0) }, inventory: {
    slots: [], items: () => [{ name: 'wheat_seeds', count: requests ? 1 : 0 }],
  } };
  const result = await executor.executeTask(s.task, { getBot: () => bot, abortController: new AbortController() });
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'NO_PROGRESS');
  assert.equal(result.resultSummary, undefined);
  assert.equal(requests, 2);
});

test('reasoning-only token exhaustion stops at the bounded adaptive output ceiling', async () => {
  const s = setup(() => ({ ok: true, status: 200, text: async () => JSON.stringify({
    choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '', reasoning: 'Parsing layer rows' } }],
    usage: { completion_tokens: 1500, completion_tokens_details: { reasoning_tokens: 1500 } },
  }) }));
  const result = await s.run();
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'MODEL_OUTPUT_LIMIT');
  assert.match(result.finalText, /4096 tokens/);
  assert.equal(s.task.progress.efficiency.requests, 3);
  assert.equal(s.task.progress.efficiency.outputRecoveries, 2);
  assert.equal(s.task.progress.efficiency.lastCompletion.reasoningTokens, 1500);
});

test('one corrective retry can move from narration to a verified build', async () => {
  let requests = 0;
  const s = setup(() => {
    requests++;
    if (requests === 1) return response(null);
    if (requests === 2) return response('build_blueprint');
    return response(null);
  });
  s.task.instruction = 'start building the house again';
  s.config.ai.maxToolCallsPerCycle = 8;
  s.register('build_blueprint', 'building', async () => ({
    ok: true, placed: 10, totalPlanned: 10, verifiedCount: 10, failedCount: 0,
  }));
  const planner = new Planner({ config: s.config, toolCaller: s.caller });
  const result = await planner.runReasoningCycle({ task: s.task, conversationHistory: [] });
  assert.equal(result.status, 'completed');
  assert.equal(s.task.progress.buildVerification.verifiedCount, 10);
  assert.equal(requests, 3);
});

test('structure intent handles verb forms and mixed inspection/action requests', () => {
  for (const instruction of [
    'check the incompleted house and start fixing this',
    'inspect the roof then repair it', 'start repairing this house',
    'finish the house', 'patching the roof', 'restore this shelter',
    'check the house and build a new roof',
  ]) {
    assert.ok(getStructureObjective(instruction), instruction);
  }
  for (const instruction of ['how to fix the house', 'check the house', 'scan the building', 'repair my armor']) {
    assert.equal(getStructureObjective(instruction), null, instruction);
  }
});

test('exact mixed repair request cannot complete from moving and scanning a damaged house', async () => {
  let requests = 0;
  const s = setup(() => {
    requests++;
    if (requests === 1) return response('run_checklist', { steps: [
      { title: 'Move', tool: 'move_to', args: {} },
      { title: 'Scan', tool: 'scan_structure', args: {} },
    ] });
    return response(null);
  });
  s.task.instruction = 'check the incompleted house and start fixing this';
  s.config.ai.maxToolCallsPerCycle = 8;
  s.register('move_to', 'movement', async () => ({ ok: true }));
  s.register('scan_structure', 'perception', async () => ({ ok: true, damageReport: { isIntact: false } }));
  s.registry.registerMany(createSystemTools({ config: s.config, getRegistry: () => s.registry }));
  const planner = new Planner({ config: s.config, toolCaller: s.caller });
  const executor = new TaskExecutor({ config: s.config, planner, recovery: new RecoveryEngine({ config: s.config }) });
  const result = await executor.executeTask(s.task, {
    getBot: () => ({ entity: { position: new Vec3(-165, 68, -52) }, inventory: { slots: [], items: () => [] } }),
    abortController: new AbortController(),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'NO_PROGRESS');
  assert.equal(result.resultSummary, undefined);
  assert.equal(requests, 3, 'one scan batch, one empty final, one corrective retry');
});

test('mixed repair request can act on the scan and complete after a verified edit', async () => {
  let requests = 0;
  let repaired = false;
  const s = setup(() => {
    requests++;
    if (requests === 1 || requests === 4) return response('scan_structure');
    if (requests === 2 || requests === 5) return response(null);
    return response('edit_structure');
  });
  s.task.instruction = 'check the incompleted house and start fixing this';
  s.config.ai.maxToolCallsPerCycle = 8;
  s.register('scan_structure', 'perception', async () => ({ ok: true, damageReport: { isIntact: repaired } }));
  s.register('edit_structure', 'building', async () => { repaired = true; return { ok: true, placedCount: 1 }; });
  const planner = new Planner({ config: s.config, toolCaller: s.caller });
  const result = await planner.runReasoningCycle({ task: s.task });
  assert.equal(result.status, 'completed');
  assert.equal(s.task.progress.structureVerification.isIntact, true);
  assert.equal(s.task.progress.structureEditCount, 1);
  assert.equal(requests, 5);
});

test('executor independently rejects unverified repair completion from a planner', async () => {
  const config = buildConfig();
  const executor = new TaskExecutor({ config, recovery: new RecoveryEngine({ config }), planner: {
    runReasoningCycle: async () => ({ status: 'completed', finalText: '', messages: [], executedTools: [] }),
  } });
  const task = { instruction: 'check the incompleted house and start fixing this', plan: [{ title: 'Repair' }], progress: {} };
  await executor.executeTask(task, {
    getBot: () => ({ entity: { position: new Vec3(0, 64, 0) }, inventory: { items: () => [], slots: [] } }),
    abortController: new AbortController(),
  });
  assert.equal(task.status, 'failed');
  assert.equal(task.errorCode, 'NO_PROGRESS');
  assert.match(task.errorMessage, /intact structure scan/);
});

test('inspection and material gathering do not count as build completion', async () => {
  const config = buildConfig();
  const planner = new Planner({ config, toolCaller: { runCycle: async ({ onToolResult }) => {
    await onToolResult({ toolCall: { name: 'collect_blocks' }, result: { ok: true, collected: 32 } });
    return { status: 'completed', finalText: 'Materials ready', executedTools: [{ name: 'collect_blocks' }], messages: [] };
  } } });
  const task = { instruction: 'build a 7x9 house', plan: [], currentStep: 0 };
  assert.equal((await planner.runReasoningCycle({ task })).status, 'budget_exhausted');
  const result = await planner.runReasoningCycle({ task });
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'NO_PROGRESS');
});

test('partial blueprint results cannot verify a build, including across cycles', async () => {
  const config = buildConfig();
  let complete = true;
  const planner = new Planner({ config, toolCaller: { runCycle: async ({ onToolResult }) => {
    await onToolResult({ toolCall: { name: 'build_blueprint' }, result: {
      ok: true, totalPlanned: 10, verifiedCount: complete ? 10 : 1, failedCount: complete ? 0 : 9,
    } });
    return { status: 'completed', finalText: 'Built', executedTools: [{ name: 'build_blueprint' }], messages: [] };
  } } });
  const task = { instruction: 'build the house', plan: [], currentStep: 0 };
  assert.equal((await planner.runReasoningCycle({ task })).status, 'completed');
  complete = false;
  assert.equal((await planner.runReasoningCycle({ task })).status, 'budget_exhausted');
  assert.equal(task.progress.buildVerification, null);
});

test('blueprint engine rejects partial placement and unverified placements; accepts a fully verified build', async () => {
  for (const mode of ['partial', 'absent', 'complete']) {
    const world = new Map();
    const key = p => `${p.x},${p.y},${p.z}`;
    const bot = {
      entity: { position: new Vec3(0, 64, 3) },
      inventory: { items: () => [{ name: 'oak_planks', count: 64 }] },
      blockAt: p => ({ position: p, name: p.y === 63 ? 'stone' : world.get(key(p)) || 'air',
        boundingBox: p.y === 63 || world.has(key(p)) ? 'block' : 'empty' }),
      equip: async () => {},
      placeBlock: async (ref, face) => {
        const target = ref.position.plus(face);
        if (mode === 'partial' && target.x === 1) throw new Error('Cannot place');
        if (mode !== 'absent') world.set(key(target), 'oak_planks');
      },
    };
    const result = await BlueprintEngine.executeBlueprint(bot, new Vec3(0, 64, 0), {
      name: 'two_blocks', blocks: [0, 1].map(dx => ({ dx, dy: 0, dz: 0, block: 'oak_planks' })),
    });
    assert.equal(result.ok, mode === 'complete', mode);
    assert.equal(result.complete, mode === 'complete', mode);
    assert.equal(result.verifiedCount, mode === 'complete' ? 2 : mode === 'partial' ? 1 : 0);
    if (mode !== 'complete') assert.equal(result.errorCode, 'BUILD_INCOMPLETE');
  }
});

test('Planner preloads static instructions, caches OpenAI tool schemas, and scopes Cycle 1 tools by intent', async () => {
  const { ToolRegistry } = require('../src/tools/registry');
  const cfg = buildConfig({ AI_SCOPE_TOOLS_BY_INTENT: 'true' });
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany([
    { name: 'get_inventory', category: 'inventory', requiresBot: false, parameters: { type: 'object', properties: {} }, async execute() { return { ok: true }; } },
    { name: 'collect_blocks', category: 'mining', requiresBot: false, parameters: { type: 'object', properties: {} }, async execute() { return { ok: true }; } },
    { name: 'build_schematic', category: 'building', requiresBot: false, parameters: { type: 'object', properties: {} }, async execute() { return { ok: true }; } },
    { name: 'attack_entity', category: 'combat', requiresBot: false, parameters: { type: 'object', properties: {} }, async execute() { return { ok: true }; } },
  ]);

  // Schema cache returns identical array reference across calls for same category set
  const all1 = registry.toOpenAITools(null);
  const all2 = registry.toOpenAITools(null);
  assert.equal(all1, all2);

  let capturedCategories = [];
  const planner = new Planner({
    config: cfg,
    toolCaller: {
      registry,
      runCycle: async ({ categories }) => {
        capturedCategories.push(categories);
        return { status: 'completed', finalText: 'Done', executedTools: [], messages: [] };
      },
    },
  });

  const info = planner.preload();
  assert.ok(info.systemPromptLength > 500);

  // Cycle 1 mining objective scopes out heavy building/combat tools
  await planner.runReasoningCycle({ task: { instruction: 'mine 30 diamond', plan: [], currentStep: 0 } });
  assert.ok(Array.isArray(capturedCategories[0]));
  assert.equal(capturedCategories[0].includes('mining'), true);
  assert.equal(capturedCategories[0].includes('building'), false);
  assert.equal(capturedCategories[0].includes('combat'), false);

  // Recovery cycle widens back to all tools (null)
  await planner.runReasoningCycle({
    task: { instruction: 'mine 30 diamond', plan: [], currentStep: 0 },
    recoveryHint: 'Retry with all tools',
  });
  assert.equal(capturedCategories[1], null);
});
