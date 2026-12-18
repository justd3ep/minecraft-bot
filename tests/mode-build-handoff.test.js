'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { TaskManager } = require('../src/planning/task-manager');
const { ToolRegistry } = require('../src/tools/registry');
const { bindConnection } = require('../src/bot/runtime-context');
const { SkillLoader } = require('../src/skills/skill-loader');
const { SurvivalStarter } = require('../src/survival/survival-starter');

const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, mode = 'creative') {
  const config = buildConfig({ MC_HOST: 'handoff-world', MC_USERNAME: 'Builder', AUTO_RERUN_ON_ERROR: 'false' });
  const memory = new MemoryManager(':memory:');
  const bot = Object.assign(new EventEmitter(), { game: { gameMode: mode, dimension: 'overworld' },
    entity: { position: new Vec3(10, 64, 10), onGround: true }, health: 20, food: 20, version: '1.21.4',
    pathfinder: { setGoal() {} }, clearControlStates() {}, stopDigging() {} });
  bindConnection(bot, config);
  const connection = Object.assign(new EventEmitter(), { getBot: () => bot });
  const registry = new ToolRegistry({ config });
  let release, ready;
  const gate = new Promise(resolve => { release = resolve; });
  const began = new Promise(resolve => { ready = resolve; });
  registry.register({ name: 'unfinished_build_batch', parameters: { type: 'object', properties: {} }, async execute(_args, { abortSignal }) {
    ready();
    await new Promise(resolve => abortSignal.addEventListener('abort', resolve, { once: true }));
    await gate;
    return { ok: false, errorCode: 'CANCELLED' };
  } });
  const runs = [];
  const manager = new TaskManager({ config, memoryManager: memory, connectionManager: connection, executor: {
    async executeTask(task, { abortController }) {
      runs.push({ id: task.id, instruction: task.instruction, mode: bot.game.gameMode, progress: structuredClone(task.progress), plan: structuredClone(task.plan) });
      task.status = 'running';
      if (runs.length === 1) {
        task.plan = [{ title: 'Old mode-specific mining/flight action', status: 'in_progress' }];
        task.progress.conversationHistory = [{ role: 'assistant', content: 'Old mode decision' }];
        task.progress.efficiency = { requests: 7, observations: 3 };
        manager.projects.register(task, bot, 'blueprint', { origin: { x: 80, y: 64, z: 90 }, blueprint: { name: 'castle', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone_bricks' }] } });
        await registry.executeTool('unfinished_build_batch', {}, { bot, task, abortSignal: abortController.signal });
      } else {
        await new Promise(resolve => {
          if (abortController.signal.aborted) resolve();
          else abortController.signal.addEventListener('abort', resolve, { once: true });
        });
      }
      return { ...task, status: task._pauseRequested ? 'paused' : 'cancelled' };
    },
  } });
  t.after(async () => { manager.cancelAllTasks('Test ended'); release(); await flush(); memory.close(); });
  return { config, memory, bot, manager, runs, release, began };
}

for (const [from, to] of [['creative', 'survival'], ['survival', 'creative']]) {
  test(`${from} -> ${to} drains the old tool and resumes the same castle/project/site`, async t => {
    const f = fixture(t, from);
    const starter = new SurvivalStarter({ config: f.config, taskManager: f.manager, skillLoader: new SkillLoader('./skills') });
    starter.attach(f.bot);
    t.after(() => starter.detach());
    const task = f.manager.enqueueTask({ instruction: 'build a castle here', requestedBy: 'Owner' });
    await f.began;
    const projectId = task.progress.projectId;
    f.bot.game.gameMode = to;
    f.bot.emit('game');
    await flush();
    assert.equal(f.runs.length, 1, 'old executor must drain before reusing the task');
    f.release();
    await flush(); await flush();
    assert.equal(f.runs.length, 2);
    const resumed = f.runs[1];
    assert.equal(resumed.id, task.id);
    assert.equal(resumed.instruction, 'build a castle here');
    assert.equal(resumed.progress.projectId, projectId);
    assert.equal(resumed.progress.executionContext.gameMode, to);
    assert.deepEqual(resumed.plan, []);
    assert.deepEqual(resumed.progress.conversationHistory, []);
    assert.equal(resumed.progress.efficiency.requests, 7, 'changing mode does not reset API limits');
    assert.equal(resumed.progress.resumeExistingProject, true);
    assert.deepEqual(f.manager.projects.get(projectId).components[0].data.origin, { x: 80, y: 64, z: 90 });
    assert.equal(f.manager.activeTask.requestedBy, 'Owner');
  });
}

test('rapid mode switches produce one continuation in the latest mode', async t => {
  const f = fixture(t);
  const task = f.manager.enqueueTask({ instruction: 'build a castle', requestedBy: 'Owner' });
  await f.began;
  for (const mode of ['survival', 'creative', 'survival']) { f.bot.game.gameMode = mode; f.bot.emit('game'); }
  f.release();
  await flush(); await flush();
  assert.equal(f.runs.length, 2);
  assert.equal(f.runs[1].id, task.id);
  assert.equal(f.runs[1].mode, 'survival');
});

test('a new user command during mode handoff supersedes the castle without reviving it', async t => {
  const f = fixture(t);
  f.manager.enqueueTask({ instruction: 'build a castle', requestedBy: 'Owner' });
  await f.began;
  f.bot.game.gameMode = 'survival'; f.bot.emit('game');
  f.manager.enqueueTask({ instruction: 'follow Owner', requestedBy: 'Owner' });
  f.release();
  await flush(); await flush();
  assert.equal(f.runs.length, 2);
  assert.equal(f.runs[1].instruction, 'follow Owner');
  assert.equal(f.manager.pendingModeHandoff, null);
});

test('a dimension change during handoff never moves the saved castle to another world', async t => {
  const f = fixture(t);
  f.manager.enqueueTask({ instruction: 'build a castle' });
  await f.began;
  f.bot.game.gameMode = 'survival'; f.bot.emit('game');
  f.bot.game.dimension = 'the_nether'; f.bot.emit('game');
  f.release();
  await flush(); await flush();
  assert.equal(f.runs.length, 1);
  assert.equal(f.manager.pendingModeHandoff, null);
});

test('Survival handoff waits until the airborne bot lands before resuming world actions', async t => {
  const f = fixture(t);
  f.manager.enqueueTask({ instruction: 'build a castle' });
  await f.began;
  f.bot.entity.onGround = false;
  f.bot.game.gameMode = 'survival'; f.bot.emit('game');
  f.release();
  await flush();
  assert.equal(f.runs.length, 1);
  f.bot.entity.onGround = true;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(f.runs.length, 2);
});

test('a direct come/follow command waits for construction to drain and leaves the project paused', async t => {
  const f = fixture(t);
  const task = f.manager.enqueueTask({ instruction: 'build a castle' });
  await f.began;
  let handedOver = false;
  const movement = f.manager.pauseForMovementCommand().then(() => { handedOver = true; });
  await flush();
  assert.equal(handedOver, false);
  f.release();
  await movement;
  assert.equal(f.runs.length, 1);
  assert.equal(f.memory.getTask(task.id).status, 'paused');
  assert.ok(f.memory.getTask(task.id).progress.projectId);
});
