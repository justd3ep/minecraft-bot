'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Vec3 } = require('vec3');
const { MemoryManager } = require('../src/memory/memory-manager');
const { projectsFor } = require('../src/memory/build-projects');
const { liveContext, bindConnection, scopeFor } = require('../src/bot/runtime-context');
const { TaskManager } = require('../src/planning/task-manager');
const { ToolCaller } = require('../src/ai/tool-caller');
const { ToolRegistry } = require('../src/tools/registry');
const { Planner } = require('../src/ai/planner');
const { buildCompactPromptState } = require('../src/bot/events');
const { buildConfig } = require('../src/utils/config');
const { AutoLearner } = require('../src/memory/auto-learner');
const { VoyagerLearner } = require('../src/memory/voyager-learner');
const { ExperienceBrain } = require('../src/memory/experience-brain');
const { createSystemTools } = require('../src/tools/system');

function setup(t) {
  const config = buildConfig({ MC_HOST: 'world-a', MC_USERNAME: 'Builder', BRAIN_WRITE_SKILLS: 'false' });
  const memory = new MemoryManager(':memory:'); projectsFor(memory, config);
  const bot = Object.assign(new EventEmitter(), { game: { gameMode: 'survival', dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 0) }, health: 20, food: 20, inventory: { slots: [], items: () => [] }, entities: {},
    pathfinder: { setGoal() {} }, clearControlStates() {}, stopDigging() {}, version: '1.21.11', username: 'Builder' });
  bindConnection(bot, config);
  const connection = Object.assign(new EventEmitter(), { getBot: () => bot });
  const manager = new TaskManager({ config, memoryManager: memory, connectionManager: connection }); manager._processNext = () => {};
  t.after(() => memory.close());
  return { config, memory, bot, connection, manager };
}

test('world memories isolate bases, chests, deposits, players, facts and protection without deleting history', async t => {
  const { config, memory } = setup(t), a = scopeFor(config), b = 'world-b:25565/Builder';
  function write(x) {
    memory.saveLocation({ name: 'base', x, y: 64, z: 0 });
    memory.saveChest({ label: 'supply', x, y: 65, z: 0, contents: [{ name: 'diamond', count: 2 }] });
    memory.recordResourceDeposit({ resourceType: 'diamond_ore', x, y: 4, z: 0 });
    memory.upsertPlayer({ username: 'Owner', position: { x, y: 64, z: 0 } });
    memory.rememberFact({ key: 'goal', content: `world ${x}` });
    memory.addProtectedZone({ name: 'house', min: { x, y: 64, z: 0 }, max: { x, y: 65, z: 0 } });
  }
  write(1); memory.setWorldScope(b);
  assert.equal(memory.getBaseLocation(), null); assert.deepEqual(memory.listChests(), []); assert.deepEqual(memory.findDeposits('diamond_ore'), []);
  assert.equal(memory.isProtectedPosition({ x: 1, y: 64, z: 0 }).protected, false);
  assert.deepEqual(memory.getRelevantContext().facts, []); assert.deepEqual(memory.getRelevantContext().players, []);
  write(9);
  // Same coordinates/names on another server must not collide or overwrite.
  memory.saveChest({ x: 1, y: 65, z: 0, contents: [] });
  memory.setWorldScope(a);
  const ctx = memory.getRelevantContext();
  assert.equal(memory.getBaseLocation().x, 1); assert.equal(ctx.locations[0].name, 'base');
  assert.equal(ctx.facts[0].key, 'goal'); assert.equal(ctx.facts[0].content, 'world 1'); assert.equal(ctx.players[0].last_x, 1);
  assert.equal(memory.getChestAt(1, 65, 0).contents[0].count, 2);
  assert.equal(ctx.deposits[0].dimension, 'overworld'); assert.equal(ctx.deposits[0].x, 1);
  assert.equal(memory.isProtectedPosition({ x: 1, y: 64, z: 0 }).protected, true);
  memory.markDepositDepleted('diamond_ore', 1, 4, 0); assert.deepEqual(memory.findDeposits('diamond_ore'), []);
  memory.setWorldScope(b); assert.equal(memory.findDeposits('diamond_ore')[0].x, 9);
});

test('legacy unscoped persistent coordinates stay quarantined on a new server', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-context-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'memory.db');
  const old = new MemoryManager(file); old.saveLocation({ name: 'base', x: 999, y: 64, z: 999 }); old.close();
  const memory = new MemoryManager(file);
  try { memory.setWorldScope('new-server:25565/Bot'); assert.equal(memory.getBaseLocation(), null); assert.equal(memory.db.prepare('SELECT COUNT(*) AS n FROM locations').get().n, 1); }
  finally { memory.close(); }
});

test('late asynchronous writes retain their original world scope after switching servers', async t => {
  const { config, memory } = setup(t), a = scopeFor(config);
  let release; const gate = new Promise(resolve => { release = resolve; });
  const pending = memory.withWorldScope(a, async () => { await gate; memory.saveLocation({ name: 'old-work', x: 42, y: 64, z: 0 }); });
  memory.setWorldScope('world-b:25565/Builder'); release(); await pending;
  assert.equal(memory.getLocation('old-work'), null); memory.setWorldScope(a); assert.equal(memory.getLocation('old-work').x, 42);
});

test('reconnect restores only the latest command in the same server, dimension and mode', t => {
  const f = setup(t), mining = f.manager.enqueueTask({ instruction: 'mine diamonds' });
  mining.status = 'paused'; f.memory.saveTask(mining);
  assert.equal(f.manager.resumePersistedTasks().length, 0, 'already queued');
  f.manager.queue = []; assert.equal(f.manager.resumePersistedTasks()[0].id, mining.id);
  f.manager.queue = []; f.bot.game.gameMode = 'creative'; f.bot.emit('game');
  assert.deepEqual(f.manager.resumePersistedTasks(), []);
  assert.equal(f.manager.lastTask, null);
  f.config.minecraft.host = 'world-b';
  const other = Object.assign(new EventEmitter(), { game: { gameMode: 'survival', dimension: 'overworld' }, entity: f.bot.entity });
  bindConnection(other, f.config); f.connection.getBot = () => other; f.connection.emit('bot_ready', { bot: other });
  assert.deepEqual(f.manager.resumePersistedTasks(), []); assert.deepEqual(f.memory.getRecentTasks(), []);
  assert.equal(f.memory.getTask(mining.id).instruction, 'mine diamonds');
});

test('a newer completed objective prevents recovery of an older paused goal', t => {
  const f = setup(t), old = f.manager.enqueueTask({ instruction: 'mine diamonds' }); old.status = 'paused'; f.memory.saveTask(old);
  const next = f.manager.enqueueTask({ instruction: 'build a tower' }); next.status = 'completed'; f.memory.saveTask(next); f.manager.queue = [];
  old.status = 'paused'; f.memory.saveTask(old);
  assert.deepEqual(f.manager.resumePersistedTasks(), []);
});

test('live game-mode change cancels current tools and clears queued stale objectives', async t => {
  const f = setup(t), task = f.manager.enqueueTask({ instruction: 'mine diamonds' });
  f.manager.queue = []; f.manager.activeTask = task; f.manager.activeAbortController = new AbortController();
  const registry = new ToolRegistry({ config: f.config });
  let started; const ready = new Promise(resolve => { started = resolve; });
  registry.register({ name: 'ongoing', requiresBot: true, parameters: { type: 'object', properties: {} },
    async execute(_args, { abortSignal }) { started(); await new Promise(resolve => abortSignal.addEventListener('abort', resolve, { once: true })); return { ok: true }; } });
  const result = registry.executeTool('ongoing', {}, { bot: f.bot, task, abortSignal: f.manager.activeAbortController.signal });
  await ready; f.bot.game.gameMode = 'creative'; f.bot.emit('game');
  assert.equal(f.manager.activeAbortController.signal.aborted, true);
  assert.equal((await result).ok, false); assert.equal(f.manager.queue.length, 0);
  assert.equal((await registry.executeTool('ongoing', {}, { bot: f.bot, task })).errorCode, 'TASK_CONTEXT_CHANGED');
});

for (const change of ['mode', 'objective']) test(`late model completion cannot execute stale tools after ${change} change`, async t => {
  const f = setup(t), task = f.manager.enqueueTask({ instruction: 'mine diamonds' });
  let complete, requested; const ready = new Promise(resolve => { requested = resolve; });
  let executed = 0, thoughts = 0;
  const registry = new ToolRegistry({ config: f.config });
  registry.register({ name: 'mine_block', parameters: { type: 'object', properties: {} }, async execute() { executed++; return { ok: true }; } });
  const controller = new AbortController(); f.manager.queue = []; f.manager.activeTask = task; f.manager.activeAbortController = controller;
  const caller = new ToolCaller({ config: f.config, registry, openrouter: { chatCompletion() { requested(); return new Promise(resolve => { complete = resolve; }); } } });
  const pending = caller.runCycle({ systemPrompt: 'test', messages: [], toolContext: { bot: f.bot, task, abortSignal: controller.signal }, onThought() { thoughts++; } });
  await ready;
  if (change === 'mode') { f.bot.game.gameMode = 'creative'; f.bot.emit('game'); }
  else f.manager.enqueueTask({ instruction: 'build a castle' });
  complete({ rawAssistantMessage: { role: 'assistant', content: 'old mining decision' }, toolCalls: [{ id: 'old', name: 'mine_block', arguments: {} }] });
  assert.equal((await pending).status, 'cancelled'); assert.equal(executed, 0); assert.equal(thoughts, 0);
});

test('each planning cycle includes live mode and ignores survival task history in creative', async t => {
  const f = setup(t), old = f.manager.enqueueTask({ instruction: 'mine diamonds' }); old.status = 'completed'; f.memory.saveTask(old);
  f.bot.game.gameMode = 'creative'; f.bot.emit('game'); const task = f.manager.enqueueTask({ instruction: 'build a castle' });
  const state = buildCompactPromptState(f.bot, f.config);
  assert.equal(f.memory.getRelevantContext({ stateSnapshot: state }).recentTasks.some(t => t.id === old.id), false);
  const recall = createSystemTools({ config: f.config, memoryManager: f.memory }).find(tool => tool.name === 'recall_memory');
  assert.equal((await recall.execute({ query: 'diamonds' }, { bot: f.bot })).memory.recentTasks.some(t => t.id === old.id), false);
  let prompt;
  const planner = new Planner({ config: f.config, memoryManager: f.memory, toolCaller: { async runCycle({ messages }) {
    prompt = messages.at(-1).content; return { status: 'budget_exhausted', messages, executedTools: [] };
  } } });
  await planner.runReasoningCycle({ task, bot: f.bot, stateSnapshot: state, conversationHistory: [{ role: 'user', content: 'previous cycle' }] });
  assert.match(prompt, /LIVE GAME MODE: creative/); assert.match(prompt, /Only execute the current objective/);
});

test('portable learning omits old coordinates and creative survival shortcuts, and curriculum does not propose mining', t => {
  const f = setup(t), folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-lessons-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const learner = new AutoLearner(path.join(folder, 'lessons.md'), { enabled: true, llmReflectEnabled: false });
  learner.recordLesson({ category: 'notes', key: 'old', text: 'Diamonds at (123, 4, 999)' });
  learner.recordLesson({ category: 'shortcuts', key: 'gather', text: 'For "build castle": collect_blocks({"blockType":"stone"}) then build_blueprint().' });
  assert.deepEqual(learner.getRelevantLearnings('build castle', 10, { stateSnapshot: { gameMode: 'creative' } }), []);
  const voyager = new VoyagerLearner({ memoryManager: f.memory, config: f.config });
  assert.equal(voyager.proposeNextTask({ stateSnapshot: { gameMode: 'creative', inventoryCounts: {}, health: 1, food: 0 } }), null);
});

test('experience learning refreshes server scope and discards old-world action finalizers', t => {
  const f = setup(t); f.config.learning.writeSkills = false;
  const brain = new ExperienceBrain({ config: f.config, memoryManager: f.memory });
  brain.attachBot(f.bot);
  const token = brain.beginAction('mine_block', {}, { bot: f.bot });
  f.config.minecraft.host = 'world-b';
  const bot = Object.assign(new EventEmitter(), { ...f.bot, game: { ...f.bot.game } }); bindConnection(bot, f.config);
  brain.attachBot(bot); assert.equal(brain.scope, scopeFor(f.config)); assert.equal(brain.voyager.scope, scopeFor(f.config));
  assert.equal(brain.finishAction(token, { ok: true }, { bot }), null); assert.equal(brain.active.size, 0);
  brain.detachBot();
});

test('explicit project resume retains geometry but discards the old-mode survival checklist', t => {
  const f = setup(t), task = f.manager.enqueueTask({ instruction: 'build a castle' });
  task.plan = [{ title: 'Mine diamonds for tools', type: 'gather', status: 'pending' }];
  const saved = f.manager.projects.register(task, f.bot, 'blueprint', { origin: { x: 10, y: 64, z: 10 }, blueprint: { name: 'castle', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }] } });
  f.memory.saveTask(task);
  f.bot.game.gameMode = 'creative'; f.bot.emit('game');
  const resumed = f.manager.enqueueTask({ instruction: 'resume building' });
  assert.equal(resumed.progress.projectId, saved.project.id); assert.deepEqual(resumed.plan, []);
  assert.equal(resumed.progress.executionContext.gameMode, 'creative'); assert.equal(resumed.progress.localProjectPending, true);
});

test('mode guard rejects stale model tools even if a game-change event was missed', async t => {
  const f = setup(t), task = f.manager.enqueueTask({ instruction: 'mine diamonds' });
  let calls = 0;
  const registry = new ToolRegistry({ config: f.config });
  registry.register({ name: 'mine_block', parameters: { type: 'object', properties: {} }, execute() { calls++; return { ok: true }; } });
  const caller = new ToolCaller({ config: f.config, registry, openrouter: { async chatCompletion() {
    f.bot.game.gameMode = 'creative';
    return { rawAssistantMessage: { role: 'assistant', content: '' }, toolCalls: [{ id: 'stale', name: 'mine_block', arguments: {} }] };
  } } });
  const result = await caller.runCycle({ systemPrompt: 'test', messages: [], toolContext: { bot: f.bot, task } });
  assert.equal(result.errorCode, 'TASK_CONTEXT_CHANGED'); assert.equal(calls, 0);
});

test('socket disconnect pauses the active task cleanly without throwing TASK_CONTEXT_CHANGED', async t => {
  const { TaskExecutor } = require('../src/planning/executor');
  const { RecoveryEngine } = require('../src/planning/recovery');
  const f = setup(t);
  let activeBot = f.bot;
  const controller = new AbortController();
  const task = {
    id: 'disconnect-task',
    instruction: 'continue building',
    status: 'pending',
    plan: [{ title: 'Continue build', status: 'in_progress' }],
    progress: { executionContext: liveContext(f.bot, f.config) },
    currentStep: 0,
  };
  const planner = {
    async runReasoningCycle() {
      activeBot = null;
      task._pauseRequested = true;
      task._pauseReason = 'Server connection lost; waiting to reconnect.';
      controller.abort();
      return { status: 'cancelled', executedTools: [], messages: [] };
    },
  };
  const executor = new TaskExecutor({ config: f.config, planner, recovery: new RecoveryEngine({ config: f.config }) });
  const finished = await executor.executeTask(task, { getBot: () => activeBot, abortController: controller });
  assert.equal(finished.status, 'paused', finished.errorMessage);
  assert.equal(finished.errorCode, undefined);
});
