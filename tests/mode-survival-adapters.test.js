'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { MemoryManager } = require('../src/memory/memory-manager');
const { buildConfig } = require('../src/utils/config');
const { TaskManager } = require('../src/planning/task-manager');
const { projectsFor } = require('../src/memory/build-projects');
const { runComponent } = require('../src/planning/project-runner');
const { createSchematicTools } = require('../src/tools/schematics');
const { buildContextPrompt } = require('../src/ai/prompts');

function fixture(t) {
  const config = buildConfig({ MC_HOST: 'mode-test', MC_USERNAME: 'Builder', PROJECT_BATCH_PLACEMENTS: '2' });
  const memory = new MemoryManager(':memory:');
  const store = projectsFor(memory, config);
  const world = new Map(), broken = [];
  const bot = { version: '1.21.4', game: { gameMode: 'survival', dimension: 'overworld' }, health: 20, food: 20,
    entity: { position: new Vec3(0, 64, 3) }, entities: {},
    inventory: { items: () => [], slots: [] },
    blockAt(p) { const name = world.get(p.toString()) || (p.y === 63 ? 'stone' : 'air'); return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) }; },
    tool: { async equipForBlock() {} },
    async dig(block) { broken.push(block.position.toString()); world.set(block.position.toString(), 'air'); },
    creative: { startFlying() { assert.fail('Survival clearing must never fly'); } },
  };
  const task = { id: 'build-original', instruction: 'build the tropica house', requestedBy: 'Owner', status: 'running', plan: [], progress: {}, currentStep: 0 };
  t.after(() => memory.close());
  return { config, memory, store, world, broken, bot, task };
}

test('the automatic Survival starter cannot adopt a historical house via generic resume wording', t => {
  const f = fixture(t);
  const saved = f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 100, y: 64, z: 100 }, blueprint: { name: 'tropica', template: 'house', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }] } });
  const manager = new TaskManager({ config: f.config, memoryManager: f.memory, connectionManager: { getBot: () => f.bot } });
  manager._processNext = () => {};
  const instruction = 'Survival starter pack: Resume unmet milestones from live inventory.';
  const task = manager.enqueueTask({ instruction, requestedBy: 'survival-starter', requiredSkillIds: ['early-survival'] });
  assert.equal(task.instruction, instruction);
  assert.equal(task.progress.projectId, undefined);
  assert.equal(task.progress.resumeExistingProject, undefined);
  assert.equal(f.store.get(saved.project.id).taskId, 'build-original');
  const prompt = buildContextPrompt({ instruction, requestedBy: 'survival-starter', task, memoryContext: { projects: [f.store.summary(saved.project)] } });
  assert.equal(prompt.includes(saved.project.id), false);
});

test('a saved Creative clear runs in Survival with fixed cells and verified bounded batches', async t => {
  const f = fixture(t);
  for (let x = 0; x < 3; x++) f.world.set(new Vec3(x, 64, 0).toString(), 'stone');
  f.world.set(new Vec3(4, 64, 0).toString(), 'diamond_ore');
  const component = { id: 'clear-original', kind: 'clear', data: { bounds: { minX: 0, maxX: 2, minY: 64, maxY: 64, minZ: 0, maxZ: 0 } } };
  const context = { config: f.config, memoryManager: f.memory };
  let result = await runComponent(f.bot, component, context);
  assert.equal(result.status, 'in_progress');
  assert.equal(result.remainingBlocks, 1);
  result = await runComponent(f.bot, component, context);
  assert.equal(result.complete, true);
  assert.equal(f.broken.length, 3);
  assert.equal(f.bot.blockAt(new Vec3(4, 64, 0)).name, 'diamond_ore');
});

test('Survival clear still preserves protected cells, fixtures and block filters', async t => {
  const f = fixture(t);
  const bounds = { minX: 0, maxX: 2, minY: 64, maxY: 64, minZ: 0, maxZ: 0 };
  f.world.set(new Vec3(0, 64, 0).toString(), 'chest');
  f.world.set(new Vec3(1, 64, 0).toString(), 'stone');
  f.world.set(new Vec3(2, 64, 0).toString(), 'diamond_ore');
  f.memory.addProtectedZone({ name: 'foreign-build', min: { x: 1, y: 64, z: 0 }, max: { x: 1, y: 64, z: 0 } });
  const result = await runComponent(f.bot, { id: 'clear', kind: 'clear', data: { bounds, onlyBlocks: ['stone', 'chest'] } }, { config: f.config, memoryManager: f.memory });
  assert.equal(result.ok, false);
  assert.equal(result.failedCount, 2);
  assert.equal(f.broken.length, 0);
});

test('Survival clear reports a missing harvest tool without Creative-mode retries', async t => {
  const f = fixture(t);
  f.world.set(new Vec3(0, 64, 0).toString(), 'stone');
  f.bot.tool.equipForBlock = async () => { throw Object.assign(new Error('Need a pickaxe'), { code: 'INSUFFICIENT_TOOL_TIER' }); };
  const result = await runComponent(f.bot, { id: 'clear', kind: 'clear', data: { bounds: { minX: 0, maxX: 0, minY: 64, maxY: 64, minZ: 0, maxZ: 0 } } }, { config: f.config, memoryManager: f.memory });
  assert.equal(result.errorCode, 'INSUFFICIENT_TOOL_TIER');
  assert.equal(f.broken.length, 0);
});

test('a saved Creative schematic checks current Survival materials without changing its plan or reimporting', async t => {
  const f = fixture(t);
  const saved = f.store.register(f.task, f.bot, 'schematic', { mode: 'creative', origin: { x: 0, y: 64, z: 0 }, blueprint: {
    name: 'saved-schematic', template: 'schematic', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }], air: [], unsupported: [], dimensions: { width: 1, height: 1, length: 1 },
  } });
  const planId = `${saved.project.id}:${saved.component.id}`;
  const tool = createSchematicTools({ config: f.config, memoryManager: f.memory }).find(t => t.name === 'build_schematic');
  const result = await tool.execute({ planId, allowPartial: false }, { bot: f.bot, task: f.task });
  assert.equal(result.errorCode, 'MISSING_BUILD_MATERIALS');
  assert.equal(result.missingMaterials.stone, 1);
  assert.equal(result.planId, planId);
  assert.equal(f.store.get(saved.project.id).components.length, 1);
});

test('mode-only reinspection reuses legacy schematic identity and preserves exact geometry', t => {
  const f = fixture(t);
  const geometry = { origin: { x: 0, y: 64, z: 0 }, blueprint: { name: 'legacy-schematic', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }], air: [] } };
  const saved = f.store.register(f.task, f.bot, 'schematic', { ...geometry, mode: 'creative' });
  const refreshed = f.store.register(f.task, f.bot, 'schematic', { ...geometry, mode: 'strict', identity: geometry });
  assert.equal(refreshed.component.id, saved.component.id);
  assert.equal(refreshed.project.components.length, 1);
  assert.equal(refreshed.component.data.mode, 'strict');
  assert.equal(f.task.progress.activeComponentId, saved.component.id);
});

test('generic continuation does not silently discard non-block schematic content', async t => {
  const f = fixture(t);
  const component = { id: 'with-entities', kind: 'schematic', data: { mode: 'creative', origin: { x: 0, y: 64, z: 0 }, blueprint: { blocks: [], air: [], compatibility: { hasEntities: true } } } };
  const result = await runComponent(f.bot, component, { config: f.config, memoryManager: f.memory });
  assert.equal(result.errorCode, 'SCHEMATIC_PREFLIGHT_FAILED');
  assert.equal(result.complete, false);
});
