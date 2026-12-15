'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Vec3 } = require('vec3');
const { MemoryManager } = require('../src/memory/memory-manager');
const { projectsFor, scopeFor } = require('../src/memory/build-projects');
const { buildConfig } = require('../src/utils/config');
const { createDefaultToolRegistry } = require('../src/tools');
const { Planner } = require('../src/ai/planner');
const { TaskExecutor } = require('../src/planning/executor');
const { TaskManager } = require('../src/planning/task-manager');
const { RecoveryEngine } = require('../src/planning/recovery');
const { activeComponents, pendingComponents, ownedZone } = require('../src/memory/project-state');

function fixture(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'build-project-memory-')), db = path.join(folder, 'memory.sqlite');
  const config = buildConfig({ MC_HOST: 'test-world', MC_PORT: '25565', MC_USERNAME: 'Builder', PROJECT_BATCH_PLACEMENTS: '1', AI_DECISION_INTERVAL_MS: '0', AI_LLM_DECOMPOSE: 'false' });
  let memory = new MemoryManager(db);
  const world = new Map(), placed = [], dug = [], counts = new Map([['stone', 20], ['oak_planks', 300], ['spruce_planks', 300], ['cobblestone', 300], ['glass', 300]]);
  const bot = { username: 'Builder', version: '1.21.11', health: 20, food: 20, game: { gameMode: 'survival', dimension: 'overworld' },
    entity: { position: new Vec3(0, 65, 3) }, inventory: { slots: [], items: () => [...counts].filter(([, n]) => n > 0).map(([name, count]) => ({ name, count })) },
    blockAt(p) { const at = p.floored(), name = world.get(at.toString()) || (at.y === 64 ? 'stone' : 'air');
      return { name, position: at, boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) }; },
    async equip(item) { bot.heldItem = item; },
    async placeBlock(ref, face) { const p = ref.position.plus(face); placed.push(p); world.set(p.toString(), bot.heldItem.name); counts.set(bot.heldItem.name, counts.get(bot.heldItem.name) - 1); },
    async dig(block) { dug.push(block.position); world.set(block.position.toString(), 'air'); },
    pathfinder: { setGoal() {}, async goto(goal) { bot.entity.position = new Vec3(goal.x + 2, goal.y, goal.z + 2); } },
  };
  // This three-block fixture tests geometry persistence, not a complete house.
  const task = { id: 'original', instruction: 'build a custom structure', requestedBy: 'terminal', status: 'running', plan: [{ title: 'Build structure', type: 'build' }], progress: { scope: scopeFor(config) }, currentStep: 0 };
  const spec = { template: 'custom', name: 'saved_house', originX: 1, originY: 65, originZ: 0,
    blocks: [0, 1, 2].map(dx => ({ dx, dy: 0, dz: 0, block: 'stone' })) };
  t.after(() => { if (memory.db.open) memory.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  return { config, bot, world, placed, dug, counts, task, spec,
    get memory() { return memory; },
    registry() { return createDefaultToolRegistry({ config, memoryManager: memory }); },
    restart() { memory.close(); memory = new MemoryManager(db); projectsFor(memory, config); },
    manager() { const manager = new TaskManager({ config, memoryManager: memory, connectionManager: { getBot: () => bot } }); manager._processNext = () => {}; return manager; },
  };
}

test('resume after restart uses the exact original project and only remaining materials; continuation costs no model calls', async t => {
  const f = fixture(t); f.counts.set('stone', 3);
  const first = await f.registry().executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  assert.equal(first.status, 'in_progress'); assert.equal(first.placed, 1); assert.equal(f.counts.get('stone'), 2);
  f.task.status = 'failed'; f.task.progress.cycleCount = 25; f.task.progress.efficiency = { requests: 40 };
  f.task.errorCode = 'MAX_PLANNING_CYCLES'; f.memory.saveTask(f.task); f.restart();
  const resumed = f.manager().enqueueTask({ instruction: 'resume building', requestedBy: 'terminal' });
  assert.equal(resumed.instruction, f.task.instruction); assert.equal(resumed.progress.projectId, first.projectId);
  assert.equal(resumed.progress.cycleCount, 0); assert.deepEqual(resumed.progress.efficiency, {});
  f.bot.entity.position = new Vec3(80, 65, 80);
  let decisions = 0;
  const registry = f.registry(), planner = new Planner({ config: f.config, memoryManager: f.memory, toolCaller: { registry,
    async runCycle({ messages }) { decisions++; return { status: 'completed', finalText: 'Original saved house verified.', messages, executedTools: [] }; } } });
  f.config.ai.maxStepsPerTask = 1;
  const executor = new TaskExecutor({ config: f.config, memoryManager: f.memory, planner, recovery: new RecoveryEngine({ config: f.config }) });
  await executor.executeTask(resumed, { getBot: () => f.bot, abortController: new AbortController() });
  assert.equal(resumed.status, 'completed', resumed.errorMessage); assert.equal(decisions, 1, 'Only final response needs a model decision');
  assert.equal(resumed.progress.localBatchCount, 2); assert.equal(f.placed.length, 3);
  assert.deepEqual(f.placed.map(p => p.toString()).sort(), ['(1, 65, 0)', '(2, 65, 0)', '(3, 65, 0)']);
  assert.equal(f.counts.get('stone'), 0);
});

test('twenty recent command summaries stay compact, while an older unfinished project remains resumable', async t => {
  const f = fixture(t); const first = await f.registry().executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  f.task.status = 'failed'; f.memory.saveTask(f.task);
  for (let i = 0; i < 25; i++) f.memory.saveTask({ id: 'other-' + i, instruction: 'collect wood batch ' + i, status: 'completed', progress: { scope: scopeFor(f.config) }, resultSummary: 'collected wood' });
  const context = f.memory.getRelevantContext({ query: 'resume building', position: f.bot.entity.position, dimension: 'overworld' });
  assert.equal(context.recentTasks.length, 20); assert.equal(context.projects[0].id, first.projectId);
  assert.ok(!JSON.stringify(context.projects).includes('"blocks":'));
  assert.equal(f.manager().enqueueTask({ instruction: 'build again' }).progress.projectId, first.projectId);
});

test('resume guards prevent a new site or another nearby house; explicit new requests remain independent', async t => {
  const f = fixture(t); await f.registry().executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  f.task.status = 'failed'; f.memory.saveTask(f.task);
  const manager = f.manager(), resumed = manager.enqueueTask({ instruction: 'start building the house again' });
  const registry = f.registry();
  assert.equal((await registry.executeTool('find_flat_build_site', {}, { bot: f.bot, task: resumed })).errorCode, 'PROJECT_SITE_LOCKED');
  assert.equal((await registry.executeTool('build_blueprint', { ...f.spec, originX: 30 }, { bot: f.bot, task: resumed })).errorCode, 'PROJECT_SITE_LOCKED');
  assert.equal(f.placed.length, 1);
  const fresh = manager.enqueueTask({ instruction: 'build another new house elsewhere' });
  assert.equal(fresh.progress.projectId, undefined); assert.equal(fresh.progress.resumeExistingProject, undefined);
});

test('own partial-build protection permits resumption, but another overlapping protected zone still blocks it', async t => {
  const f = fixture(t), registry = f.registry(); const first = await registry.executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  f.memory.addProtectedZone({ name: 'other_house', dimension: 'overworld', min: new Vec3(2, 65, 0), max: new Vec3(2, 65, 0) });
  const result = await registry.executeTool('continue_project', { projectId: first.projectId }, { bot: f.bot, task: f.task });
  assert.equal(result.errorCode, 'PROTECTED_AREA_CONFLICT'); assert.equal(f.placed.length, 1);
});

test('saved project identities survive process restart but never cross server, player or dimension scopes', async t => {
  const f = fixture(t); const first = await f.registry().executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  f.restart(); f.bot.game.dimension = 'the_nether';
  assert.equal((await f.registry().executeTool('continue_project', { projectId: first.projectId }, { bot: f.bot })).errorCode, 'PROJECT_WORLD_MISMATCH');
  const other = { ...f.config, minecraft: { ...f.config.minecraft, host: 'different-world' } };
  assert.equal(projectsFor(f.memory, other).get(first.projectId), null); assert.equal(f.placed.length, 1);
});

test('saved schematic plan IDs and geometry load from SQLite after the in-memory tool map is recreated', async t => {
  const f = fixture(t), registry = f.registry();
  const preview = await registry.executeTool('inspect_schematic', { filename: 'starter-cabin.schem', originX: 4, originY: 65, originZ: 0 }, { bot: f.bot, task: f.task });
  assert.ok(preview.projectId); f.restart();
  const built = await f.registry().executeTool('build_schematic', { planId: preview.planId }, { bot: f.bot, task: f.task });
  assert.equal(built.ok, true, JSON.stringify(built)); assert.equal(built.remainingBlocks, 0); assert.equal(f.placed.length, 164);
});

test('resuming edit components does not re-clear already completed replacement blocks', async t => {
  const f = fixture(t), projects = projectsFor(f.memory, f.config);
  f.world.set(new Vec3(1, 65, 0).toString(), 'stone');
  const saved = projects.register(f.task, f.bot, 'edit', { authorizedStructureBreak: false,
    clearTargets: [{ x: 1, y: 65, z: 0, expectedName: 'dirt' }],
    placeTargets: [{ x: 1, y: 65, z: 0, block: 'stone' }, { x: 2, y: 65, z: 0, block: 'stone' }] });
  const result = await f.registry().executeTool('continue_project', { projectId: saved.project.id }, { bot: f.bot, task: f.task });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(f.dug.length, 0); assert.equal(f.placed.length, 1);
});

test('missing legacy project memory never becomes permission to choose a new build site', async t => {
  const f = fixture(t), task = f.manager().enqueueTask({ instruction: 'resume building' });
  assert.equal(task.progress.missingProjectMemory, true);
  assert.equal((await f.registry().executeTool('build_blueprint', f.spec, { bot: f.bot, task })).errorCode, 'PROJECT_MEMORY_MISSING');
  assert.equal(f.placed.length, 0);
});

test('manual resume renews a bounded local-work budget, while automatic reconnect does not silently reset it', async t => {
  const f = fixture(t); await f.registry().executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  f.task.status = 'paused'; f.task.progress.cycleCount = 25; f.task.progress.efficiency = { requests: 40 }; f.memory.saveTask(f.task);
  const automatic = f.manager().resumePersistedTasks()[0];
  assert.equal(automatic.progress.cycleCount, 25); assert.equal(automatic.progress.efficiency.requests, 40);
  const manual = f.manager().resumePersistedTasks({ manual: true })[0];
  assert.equal(manual.progress.cycleCount, 0); assert.deepEqual(manual.progress.efficiency, {});
});

test('renaming an identical blueprint retry keeps one saved geometry component', async t => {
  const f = fixture(t);
  const first = await f.registry().executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  const retry = await f.registry().executeTool('build_blueprint', { ...f.spec, name: 'saved_house_retry_east' }, { bot: f.bot, task: f.task });
  assert.equal(retry.projectId, first.projectId);
  assert.equal(projectsFor(f.memory, f.config).get(first.projectId).components.length, 1);
  assert.equal(f.placed.length, 2);
});

test('local continuation has a finite budget and pauses safely instead of looping or spending model requests', async t => {
  const f = fixture(t); await f.registry().executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  f.task.progress.localBatchCount = 1; f.config.ai.maxLocalProjectBatches = 1;
  let calls = 0; const planner = { async runReasoningCycle() { calls++; throw Error('Should not call the model'); } };
  const executor = new TaskExecutor({ config: f.config, memoryManager: f.memory, planner });
  await executor.executeTask(f.task, { getBot: () => f.bot, abortController: new AbortController() });
  assert.equal(f.task.status, 'paused'); assert.equal(f.task.errorCode, 'LOCAL_PROJECT_BATCH_LIMIT'); assert.equal(calls, 0);
});

test('actual tool-calling requests stop between saved batches: one design request and one final response', async t => {
  const { ToolCaller } = require('../src/ai/tool-caller'), { OpenRouterClient } = require('../src/ai/openrouter');
  const f = fixture(t); f.config.openrouter.apiKey = 'test'; f.config.openrouter.model = 'test';
  let requests = 0;
  const client = new OpenRouterClient(f.config, { fetchImpl: async () => {
    requests++;
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: requests === 1 ? {
      role: 'assistant', content: '', tool_calls: [{ id: 'build', type: 'function', function: { name: 'build_blueprint', arguments: JSON.stringify(f.spec) } }],
    } : { role: 'assistant', content: 'Original saved house verified complete.' } }] }) };
  } });
  const registry = f.registry(), caller = new ToolCaller({ config: f.config, registry, openrouter: client });
  const planner = new Planner({ config: f.config, memoryManager: f.memory, toolCaller: caller });
  const executor = new TaskExecutor({ config: f.config, memoryManager: f.memory, planner, recovery: new RecoveryEngine({ config: f.config }) });
  await executor.executeTask(f.task, { getBot: () => f.bot, abortController: new AbortController() });
  assert.equal(f.task.status, 'completed', f.task.errorMessage); assert.equal(f.placed.length, 3);
  assert.equal(requests, 2); assert.equal(f.task.progress.localBatchCount, 2);
});

test('inspection mode changes update one schematic component rather than leaving a duplicate unfinished plan', async t => {
  const f = fixture(t), registry = f.registry();
  const args = { filename: 'starter-cabin.schem', originX: 4, originY: 65, originZ: 0 };
  const strict = await registry.executeTool('inspect_schematic', { ...args, mode: 'strict' }, { bot: f.bot, task: f.task });
  const best = await registry.executeTool('inspect_schematic', { ...args, mode: 'survival_best_effort' }, { bot: f.bot, task: f.task });
  assert.equal(strict.planId, best.planId);
  const project = f.memory.projects.get(best.projectId);
  assert.equal(project.components.length, 1); assert.equal(project.components[0].data.mode, 'survival_best_effort');
});

test('resume matches a named older project while newer unrelated commands/projects remain separate', async t => {
  const f = fixture(t), registry = f.registry();
  f.task.instruction = 'build a custom house';
  const house = await registry.executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  const other = { ...f.task, id: 'tower', instruction: 'build a tower', progress: {}, plan: [] };
  await registry.executeTool('build_blueprint', { ...f.spec, name: 'tower', originX: 20 }, { bot: f.bot, task: other });
  assert.equal(f.manager().enqueueTask({ instruction: 'resume the house' }).progress.projectId, house.projectId);
});

test('console transcript noise is excluded from recent commands and cannot trigger a new gameplay task', async t => {
  const { ChatHandler } = require('../src/chat/chat-handler');
  const f = fixture(t); f.memory.saveTask(f.task);
  for (let i = 0; i < 30; i++) f.memory.saveTask({ id: 'noise-' + i, instruction: '[THOUGHT] Designing another roof', status: 'cancelled', progress: {} });
  assert.equal(f.memory.getRecentTasks(20).length, 1);
  const handler = new ChatHandler({ config: f.config, taskManager: { enqueueTask() { throw Error('Must not enqueue log output'); } }, connectionManager: { getBot: () => f.bot } });
  assert.equal((await handler.executeCommand({ instruction: '[TASK COMPLETED] build house', requestedBy: 'terminal' })).reason, 'transcript_output');
});

test('legacy exact target coordinates can be recovered safely when their recorded scope matches', async t => {
  const f = fixture(t); f.task.status = 'failed';
  f.task.progress.projectDimension = 'overworld';
  f.task.progress.latestBlueprintTargets = [{ x: 10, y: 65, z: 0, block: 'stone' }, { x: 11, y: 65, z: 0, block: 'stone' }];
  f.memory.saveTask(f.task);
  const project = projectsFor(f.memory, f.config).migrateLegacy(f.task, f.bot);
  assert.equal(project.components[0].data.origin.x, 10); assert.equal(f.memory.getLegacyBuildTasks(20).length, 1);
  assert.equal(f.manager().enqueueTask({ instruction: 'resume building' }).progress.projectId, project.id);
});

test('a persisted clearing phase resumes after restart but does not certify an unbuilt house', async t => {
  const f = fixture(t); f.bot.game.gameMode = 'creative'; f.bot.creative = { startFlying() {}, stopFlying() {} };
  for (const x of [1, 2]) f.world.set(new Vec3(x, 65, 0).toString(), 'stone');
  const first = await f.registry().executeTool('clear_area', { minX: 1, maxX: 2, minY: 65, maxY: 65, minZ: 0, maxZ: 0, maxBlocks: 1 }, { bot: f.bot, task: f.task });
  assert.equal(first.remainingBlocks, 1); f.restart();
  const next = await f.registry().executeTool('continue_project', { projectId: first.projectId }, { bot: f.bot, task: f.task });
  assert.equal(next.complete, true); assert.equal(f.task.progress.buildVerification, undefined);
  assert.deepEqual(f.memory.projects.bounds(f.memory.projects.get(first.projectId)), { minX: 1, maxX: 2, minZ: 0, maxZ: 0 });
});

test('manual /resume also attempts recoverable legacy builds when there are no active task rows yet', t => {
  const f = fixture(t); f.task.status = 'failed';
  f.task.progress.latestBlueprintTargets = [{ x: 1, y: 65, z: 0, block: 'stone' }]; f.memory.saveTask(f.task);
  const manager = f.manager(); let command;
  manager.enqueueTask = args => { command = args.instruction; return { id: 'resumed' }; };
  assert.deepEqual(manager.resumePersistedTasks({ manual: true }), [{ id: 'resumed' }]); assert.equal(command, 'resume building');
});

test('resume prefers actual castle geometry over a newer castle title containing house plans', t => {
  const f = fixture(t), store = projectsFor(f.memory, f.config);
  const castleTask = { ...f.task, id: 'castle', instruction: 'make castle and a watch tower here', progress: {} };
  const data = { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'castle', template: 'castle', blocks: f.spec.blocks } };
  const castle = store.register(castleTask, f.bot, 'blueprint', data);
  store.update(castle.project.id, castle.component.id, { ok: false, verifiedCount: 1, placed: 1, remainingBlocks: 2 }, castleTask);
  const badTask = { ...f.task, id: 'bad-house', instruction: 'make a castle please', progress: {} };
  const bad = store.register(badTask, f.bot, 'blueprint', { ...data, origin: { x: 2, y: 65, z: 0 }, blueprint: { ...data.blueprint, name: 'house_10x10', template: 'house' } });
  for (const instruction of ['resume building', 'resume the castle', 'finish the castle', 'make a castle please']) {
    assert.equal(f.manager().enqueueTask({ instruction }).progress.projectId, castle.project.id, instruction);
  }
  assert.equal(store.get(bad.project.id).components[0].data.blueprint.template, 'house', 'bad history is retained, not silently relabeled');
});

test('legacy overlapping castle revisions resume only the last design and preserve completed clearing', async t => {
  const f = fixture(t), store = projectsFor(f.memory, f.config);
  f.task.instruction = 'build a castle'; f.config.safety.projectBatchPlacements = 20;
  const first = store.register(f.task, f.bot, 'blueprint', { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'castle_old', template: 'castle', blocks: f.spec.blocks.slice(0, 2) } });
  f.memory.addProtectedZone({ name: ownedZone(first.component.data), min: new Vec3(1, 65, 0), max: new Vec3(3, 65, 0) });
  f.world.set(new Vec3(1, 65, 0).toString(), 'stone');
  const next = store.register(f.task, f.bot, 'blueprint', { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'castle_retry', template: 'castle', blocks: f.spec.blocks } });
  const restored = store.get(next.project.id);
  assert.equal(restored.components.length, 2); assert.equal(restored.components[0].supersededBy, next.component.id);
  assert.equal(pendingComponents(restored).length, 1);
  const result = await f.registry().executeTool('continue_project', { projectId: restored.id }, { bot: f.bot, task: f.task });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(f.placed.length, 2);
  assert.equal(f.dug.length, 0); assert.equal(activeComponents(store.get(restored.id)).length, 1);
  assert.equal((await f.registry().executeTool('find_flat_build_site', { width: 31, length: 31, radius: 96 }, { bot: f.bot, task: f.task })).errorCode, 'PROJECT_SITE_LOCKED');
});

test('old failed edit removed by a later completed clear is not replayed during resume', async t => {
  const f = fixture(t), store = projectsFor(f.memory, f.config); f.config.safety.projectBatchPlacements = 20;
  const edited = store.register(f.task, f.bot, 'edit', { placeTargets: [{ x: 1, y: 65, z: 0, block: 'dirt' }] });
  const cleared = store.register(f.task, f.bot, 'clear', { bounds: { minX: 1, maxX: 3, minY: 65, maxY: 65, minZ: 0, maxZ: 0 } });
  store.update(cleared.project.id, cleared.component.id, { ok: true, complete: true }, f.task);
  store.register(f.task, f.bot, 'blueprint', { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'correct_house', template: 'custom', blocks: f.spec.blocks } });
  assert.equal(store.get(edited.project.id).components[0].supersededBy, cleared.component.id);
  const result = await f.registry().executeTool('continue_project', {}, { bot: f.bot, task: f.task });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(f.placed.length, 3);
  assert.equal(f.world.get(new Vec3(1, 65, 0).toString()), 'stone');
});

test('a blocked initial build locks its saved project against site-search detours', async t => {
  const f = fixture(t); f.world.set(new Vec3(1, 65, 0).toString(), 'cobblestone');
  const registry = f.registry();
  const first = await registry.executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  assert.equal(first.errorCode, 'PROJECT_BLOCK_CONFLICT');
  assert.equal((await registry.executeTool('find_flat_build_site', { width: 31, length: 31, radius: 96 }, { bot: f.bot, task: f.task })).errorCode, 'PROJECT_SITE_LOCKED');
  assert.equal(f.placed.length, 0);
});

test('a default house generator cannot be registered as the requested castle', async t => {
  const f = fixture(t); f.task.instruction = 'make a castle please';
  const result = await f.registry().executeTool('build_blueprint', { template: 'house', originX: 1, originY: 65, originZ: 0 }, { bot: f.bot, task: f.task });
  assert.equal(result.errorCode, 'BUILD_DESIGN_MISMATCH'); assert.equal(f.task.progress.projectId, undefined);
  assert.equal(f.memory.projects.recent().length, 0); assert.equal(f.placed.length, 0);
});

test('a saved resume without an old checklist starts local work before any model planning', async t => {
  const f = fixture(t); await f.registry().executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  f.task.plan = []; f.task.status = 'failed'; f.memory.saveTask(f.task);
  const resumed = f.manager().enqueueTask({ instruction: 'resume building' });
  let decisions = 0;
  const planner = new Planner({ config: f.config, memoryManager: f.memory, toolCaller: { registry: f.registry(), async runCycle({ messages }) {
    decisions++; assert.equal(f.placed.length, 3, 'saved blocks must be completed before the first model request');
    return { status: 'completed', messages, executedTools: [], finalText: 'Saved design complete.' };
  } } });
  planner.decomposeObjective = async () => { throw Error('Resume must not request a fresh plan'); };
  const executor = new TaskExecutor({ config: f.config, memoryManager: f.memory, planner, recovery: new RecoveryEngine({ config: f.config }) });
  await executor.executeTask(resumed, { getBot: () => f.bot, abortController: new AbortController() });
  assert.equal(resumed.status, 'completed', resumed.errorMessage); assert.equal(decisions, 1);
});

test('resumed projects starting with empty efficiency {} track failures safely and stop after 3 repeats', async t => {
  const { ToolCaller } = require('../src/ai/tool-caller');
  const f = fixture(t), registry = f.registry();
  const started = await registry.executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  f.task.status = 'failed'; f.memory.saveTask(f.task);
  const resumed = f.manager().enqueueTask({ instruction: 'resume building', requestedBy: 'terminal' });
  assert.deepEqual(resumed.progress.efficiency, {});
  resumed.progress.localProjectPending = false;
  f.bot.placeBlock = async () => {}; // Force repeated PLACEMENT_NOT_VERIFIED
  let calls = 0;
  const caller = new ToolCaller({
    config: f.config,
    registry,
    openrouter: {
      async chatCompletion() {
        calls += 1;
        return {
          rawAssistantMessage: { role: 'assistant', content: '' },
          toolCalls: [{ id: `c_${calls}`, name: 'continue_project', arguments: { projectId: started.projectId } }],
        };
      },
    },
  });
  const cycle = await caller.runCycle({
    systemPrompt: 'Build',
    messages: [],
    toolContext: { bot: f.bot, task: resumed },
    maxToolCalls: 10,
  });
  assert.equal(cycle.status, 'blocked');
  assert.equal(cycle.errorCode, 'NO_PROGRESS');
  assert.equal(calls, 3);
  assert.equal(resumed.progress.efficiency.requests, 3);
});

test('first build caches plan into SQLite and repeat prompt replays locally with zero LLM calls', async t => {
  const { ToolCaller } = require('../src/ai/tool-caller'), { OpenRouterClient } = require('../src/ai/openrouter');
  const f = fixture(t);
  f.bot.game.gameMode = 'creative';
  f.bot.creative = {
    async setInventorySlot(slot, item) { f.bot.inventory.slots[slot] = item; },
    startFlying() {}, stopFlying() {},
  };
  f.bot.inventory.slots = Array(46).fill(null);
  f.bot.registry = require('minecraft-data')('1.21.11');
  f.config.openrouter.apiKey = 'test'; f.config.openrouter.model = 'test';
  f.config.safety.projectBatchPlacements = 200;

  let requests = 0;
  const client = new OpenRouterClient(f.config, {
    fetchImpl: async () => {
      requests++;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{
            message: requests === 1
              ? { role: 'assistant', content: '', tool_calls: [{ id: 'b1', type: 'function', function: { name: 'build_blueprint', arguments: JSON.stringify({ template: 'platform', width: 2, length: 2, material: 'stone', autoSite: true }) } }] }
              : { role: 'assistant', content: 'Platform built and verified.' },
          }],
        }),
      };
    },
  });
  const registry = f.registry();
  const caller = new ToolCaller({ config: f.config, registry, openrouter: client });
  const planner = new Planner({ config: f.config, memoryManager: f.memory, toolCaller: caller });
  const executor = new TaskExecutor({ config: f.config, memoryManager: f.memory, planner, recovery: new RecoveryEngine({ config: f.config }) });

  const task1 = { id: 'cache-t1', instruction: 'build a small stone platform', requestedBy: 'terminal', status: 'pending', plan: [], progress: {}, currentStep: 0 };
  await executor.executeTask(task1, { getBot: () => f.bot, abortController: new AbortController() });
  assert.equal(task1.status, 'completed', task1.errorMessage);
  assert.equal(requests, 2, 'First run should use 1 design + 1 final summary LLM call');
  assert.ok(f.placed.length >= 4);

  const reqBeforeRepeat = requests;
  f.placed.length = 0;
  f.world.clear();
  const task2 = { id: 'cache-t2', instruction: 'please build a small stone platform here', requestedBy: 'terminal', status: 'pending', plan: [], progress: {}, currentStep: 0 };
  await executor.executeTask(task2, { getBot: () => f.bot, abortController: new AbortController() });
  assert.equal(task2.status, 'completed', task2.errorMessage);
  assert.equal(requests, reqBeforeRepeat, 'Repeat prompt should execute from SQLite cache with 0 LLM calls');
  assert.ok(f.placed.length >= 4);
});

test('oversized blueprint fails before locking project, supersedes unbuildable components, and clear runs before blueprint on resume', async t => {
  const f = fixture(t), registry = f.registry();
  f.config.safety.maxBuildBlocks = 5;
  f.bot.game.gameMode = 'creative';
  f.bot.creative = { async setInventorySlot(slot, item) { f.bot.inventory.slots[slot] = item; }, startFlying() {}, stopFlying() {} };
  f.bot.inventory.slots = Array(46).fill(null);
  f.bot.registry = require('minecraft-data')('1.21.11');
  f.task.instruction = 'build a house';

  const big = await registry.executeTool('build_blueprint', {
    template: 'custom', originX: 1, originY: 65, originZ: 0,
    blocks: Array.from({ length: 10 }, (_, dx) => ({ dx, dy: 0, dz: 0, block: 'stone' })),
  }, { bot: f.bot, task: f.task });
  assert.equal(big.errorCode, 'BLUEPRINT_TOO_LARGE');
  assert.equal(f.task.progress.projectId, undefined, 'Oversized blueprint must not save a dead project');

  // Even if legacy unbuildable BLUEPRINT_TOO_LARGE component exists, replacement design supersedes it instead of PROJECT_DESIGN_LOCKED
  const store = projectsFor(f.memory, f.config);
  const dead = store.register(f.task, f.bot, 'blueprint', {
    origin: { x: 1, y: 65, z: 0 },
    blueprint: { name: 'dead_huge', template: 'house', blocks: Array.from({ length: 10 }, (_, dx) => ({ dx, dy: 0, dz: 0, block: 'stone' })) },
  });
  store.update(dead.project.id, dead.component.id, { ok: false, errorCode: 'BLUEPRINT_TOO_LARGE', error: 'too large' }, f.task);
  f.config.safety.projectBatchPlacements = 10;
  f.task.progress.resumeExistingProject = true;
  const replacement = await registry.executeTool('build_blueprint', f.spec, { bot: f.bot, task: f.task });
  assert.equal(replacement.complete, true, JSON.stringify(replacement));
  assert.equal(store.get(dead.project.id).components[0].supersededBy !== undefined, true);

  // Pending clear runs before pending blueprint when continuing a mixed project
  f.world.set(new Vec3(1, 65, 2).toString(), 'stone_bricks');
  const mixedTask = { id: 'mixed', instruction: 'build custom room', progress: {} };
  const bp = store.register(mixedTask, f.bot, 'blueprint', {
    origin: { x: 1, y: 65, z: 2 },
    blueprint: { name: 'room', template: 'custom', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'oak_planks' }] },
  });
  store.register(mixedTask, f.bot, 'clear', { bounds: { minX: 1, maxX: 1, minY: 65, maxY: 65, minZ: 2, maxZ: 2 }, authorizedStructureBreak: true });
  const step1 = await registry.executeTool('continue_project', { projectId: bp.project.id }, { bot: f.bot, task: mixedTask });
  assert.equal(step1.clearedCount, 1, 'Pending clear component must run first before blueprint check');
  const step2 = await registry.executeTool('continue_project', { projectId: bp.project.id }, { bot: f.bot, task: mixedTask });
  assert.equal(step2.complete, true, JSON.stringify(step2));
});

test('continue_project resumes active edit over stale unbuildable blueprints, supersedes cross-kind dead components, and skips saving NO_VALID_EDITS', async t => {
  const f = fixture(t), registry = f.registry();
  f.config.safety.maxBuildBlocks = 5;
  f.config.safety.projectBatchPlacements = 2;
  f.bot.game.gameMode = 'creative';
  f.bot.creative = { async setInventorySlot(slot, item) { f.bot.inventory.slots[slot] = item; }, startFlying() {}, stopFlying() {} };
  f.bot.inventory.slots = Array(46).fill(null);
  f.bot.registry = require('minecraft-data')('1.21.11');
  f.task.instruction = 'make a 100x100 exotic house';

  // Legacy dead components: oversized blueprint + oversized schematic + NO_VALID_EDITS
  const store = projectsFor(f.memory, f.config);
  const deadBp = store.register(f.task, f.bot, 'blueprint', {
    origin: { x: 1, y: 65, z: 0 },
    blueprint: { name: 'giant', template: 'house', blocks: Array.from({ length: 12 }, (_, dx) => ({ dx, dy: 0, dz: 0, block: 'stone' })) },
  });
  store.update(deadBp.project.id, deadBp.component.id, { ok: false, errorCode: 'BLUEPRINT_TOO_LARGE', error: 'too large' }, f.task);

  // Oversized edit_structure (> maxBuildBlocks cap) fails NO_VALID_EDITS without creating a dead project component
  const badEdit = await registry.executeTool('edit_structure', {
    operations: [{ op: 'floor', block: 'stone_bricks', minX: 1, maxX: 60, minY: 65, maxY: 65, minZ: 0, maxZ: 59 }],
  }, { bot: f.bot, task: f.task });
  assert.equal(badEdit.errorCode, 'NO_VALID_EDITS');

  // Switch to valid edit_structure batched across 2 calls -> continues the edit, not deadBp!
  const editRes = await registry.executeTool('edit_structure', {
    operations: [{ op: 'floor', block: 'stone_bricks', minX: 1, maxX: 4, minY: 65, maxY: 65, minZ: 0, maxZ: 0 }],
  }, { bot: f.bot, task: f.task });
  assert.equal(editRes.ok, true, JSON.stringify(editRes));
  assert.equal(editRes.status, 'in_progress');
  assert.equal(f.task.progress.localProjectPending, true);

  const projAfterReg = store.get(editRes.projectId);
  assert.ok(projAfterReg.components.find(c => c.id === deadBp.component.id).supersededBy, 'Cross-kind valid edit must supersede dead BLUEPRINT_TOO_LARGE blueprint');
  assert.equal(projAfterReg.components.some(c => c.result?.errorCode === 'NO_VALID_EDITS'), false);

  const contRes = await registry.executeTool('continue_project', { projectId: editRes.projectId }, { bot: f.bot, task: f.task });
  assert.equal(contRes.errorCode, 'PROJECT_NOT_VERIFIED', 'Four floor cells cannot fulfill a 100x100 house request');
  assert.equal(contRes.complete, false);
  assert.equal(f.bot.blockAt(new Vec3(4, 65, 0)).name, 'stone_bricks');
});

test('occupied edit targets remain blockers and a flat undersized floor cannot verify a whole house', async t => {
  const { getStructureCompletionIssue } = require('../src/ai/objective');
  const f = fixture(t), registry = f.registry(), store = projectsFor(f.memory, f.config);
  f.config.safety.projectBatchPlacements = 2;
  f.bot.game.gameMode = 'creative';
  f.bot.creative = { async setInventorySlot(slot, item) { f.bot.inventory.slots[slot] = item; }, startFlying() {}, stopFlying() {} };
  f.bot.inventory.slots = Array(46).fill(null);
  f.bot.registry = require('minecraft-data')('1.21.11');
  f.task.instruction = 'make a 100x100 exotic house';

  // Cell (1, 65, 0) is already occupied by cobblestone while replaceExisting=false
  f.world.set(new Vec3(1, 65, 0).toString(), 'cobblestone');
  const editRes = await registry.executeTool('edit_structure', {
    operations: [{ op: 'floor', block: 'stone_bricks', minX: 1, maxX: 4, minY: 65, maxY: 65, minZ: 0, maxZ: 0 }],
  }, { bot: f.bot, task: f.task });
  assert.equal(editRes.status, 'blocked');
  const contRes = await registry.executeTool('continue_project', { projectId: editRes.projectId }, { bot: f.bot, task: f.task });
  assert.equal(contRes.ok, false, JSON.stringify(contRes));
  assert.equal(contRes.complete, false, 'An unplaced requested floor block is an unresolved blocker');
  assert.equal(contRes.remainingBlocks, 1);
  f.world.set(new Vec3(1, 65, 0).toString(), 'stone_bricks');
  const undersized = await registry.executeTool('continue_project', { projectId: editRes.projectId }, { bot: f.bot, task: f.task });
  assert.equal(undersized.errorCode, 'PROJECT_NOT_VERIFIED');
  assert.match(undersized.error, /100x100/);
  assert.equal(f.task.progress.buildVerification, null, 'Flat 1-layer floor alone must not certify a house');
  assert.ok(getStructureCompletionIssue(f.task), 'Whole-house objective must still require walls and roof');

  const savedFirst = store.get(editRes.projectId);
  savedFirst.status = 'completed';
  store.save(savedFirst);

  const unfinishedTask = { id: 'unfinished', instruction: 'build wooden house', progress: {} };
  const unfinished = store.register(unfinishedTask, f.bot, 'blueprint', f.spec);
  store.update(unfinished.project.id, unfinished.component.id, { ok: false, placed: 1, remainingBlocks: 2 }, unfinishedTask);
  assert.equal(f.manager().enqueueTask({ instruction: 'go on and make the full' }).progress.projectId, unfinished.project.id);
});

test('reconcileProject supersedes failed BUILD_INCOMPLETE blueprints behind overlapping custom walls/roof, but not a 1-layer flat floor alone', t => {
  const f = fixture(t), store = projectsFor(f.memory, f.config);
  const task = { id: 'custom-override', instruction: 'build wooden house', progress: {} };
  const bp = store.register(task, f.bot, 'blueprint', {
    origin: { x: 0, y: 65, z: 0 },
    blueprint: {
      name: 'house',
      template: 'house',
      dimensions: { width: 5, length: 5, height: 4 },
      blocks: Array.from({ length: 25 }, (_, idx) => ({ dx: idx % 5, dy: idx < 5 ? 0 : 1, dz: Math.floor(idx / 5), block: 'oak_planks' })),
    },
  });
  store.update(bp.project.id, bp.component.id, { ok: false, errorCode: 'BUILD_INCOMPLETE', placed: 4, remainingBlocks: 21 }, task);

  // A 1-layer floor alone must not supersede the failed house blueprint
  const flatFloor = store.register(task, f.bot, 'edit', {
    bounds: { minX: 0, maxX: 4, minY: 65, maxY: 65, minZ: 0, maxZ: 4 },
    placeTargets: Array.from({ length: 25 }, (_, i) => ({ x: i % 5, y: 65, z: Math.floor(i / 5), block: 'oak_planks' })),
  });
  assert.equal(store.get(bp.project.id).components.find(c => c.id === bp.component.id).supersededBy, undefined);
  assert.ok(flatFloor);

  // Overlapping structural walls/roof (height span >= 2, >= 20 blocks) must supersede the failed blueprint
  const wallsTargets = [];
  for (let y = 66; y <= 68; y++) {
    for (let x = 0; x <= 4; x++) {
      for (let z = 0; z <= 4; z++) {
        if (x === 0 || x === 4 || z === 0 || z === 4) wallsTargets.push({ x, y, z, block: 'oak_planks' });
      }
    }
  }
  const wallsEdit = store.register(task, f.bot, 'edit', {
    bounds: { minX: 0, maxX: 4, minY: 66, maxY: 68, minZ: 0, maxZ: 4 },
    placeTargets: wallsTargets,
  });
  assert.equal(store.get(bp.project.id).components.find(c => c.id === bp.component.id).supersededBy, wallsEdit.component.id);
});
