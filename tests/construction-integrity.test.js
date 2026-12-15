'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const { toNotchianYaw } = require('mineflayer/lib/conversions');
const { MemoryManager } = require('../src/memory/memory-manager');
const { buildConfig } = require('../src/utils/config');
const { createDefaultToolRegistry } = require('../src/tools');
const { placeWithState } = require('../src/builder/autobuild-policy');
const { verifyProject, constructionBounds } = require('../src/planning/construction-verifier');
const { ownedZone } = require('../src/memory/project-state');
const { TaskExecutor } = require('../src/planning/executor');
const { TaskManager } = require('../src/planning/task-manager');
const { ToolCaller } = require('../src/ai/tool-caller');
const { getStructureObjective } = require('../src/ai/objective');

function fixture(t) {
  const config = buildConfig({ MC_HOST: 'integrity-test', PROJECT_BATCH_PLACEMENTS: '20', AI_DECISION_INTERVAL_MS: '0' });
  const memory = new MemoryManager(':memory:'), world = new Map(), props = new Map(), sent = [], dug = [], placed = [];
  const bot = Object.assign(new EventEmitter(), { version: '1.21.11', username: 'Builder', game: { gameMode: 'creative', dimension: 'overworld' }, registry: require('minecraft-data')('1.21.11'),
    entity: { position: new Vec3(0.5, 65, 3.5), velocity: new Vec3(0, 0, 0), yaw: 0 }, health: 20, food: 20, entities: {},
    inventory: { slots: Array(46).fill(null), items() { return this.slots.filter(Boolean); } },
    creative: { startFlying() {}, stopFlying() {}, async setInventorySlot(slot, item) { bot.inventory.slots[slot] = item; } },
    async equip(item) { bot.heldItem = item; }, async look(yaw) { bot.entity.yaw = yaw; }, async lookAt() {},
    pathfinder: { setGoal() {} }, clearControlStates() {},
    blockAt(p) { const pos = p.floored(), name = world.get(pos.toString()) || (pos.y <= 64 ? 'stone' : 'air'); return { name, position: pos, boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => props.get(pos.toString()) || {} }; },
    async dig(block) { dug.push(block.position.toString()); world.set(block.position.toString(), 'air'); props.delete(block.position.toString()); },
    async _placeBlockWithOptions(ref, face, options = {}) {
      const pos = ref.position.plus(face); placed.push(pos.toString()); world.set(pos.toString(), bot.heldItem.name);
      const quarter = ((Math.round(toNotchianYaw(bot.entity.yaw) / 90) % 4) + 4) % 4;
      props.set(pos.toString(), { facing: ['south', 'west', 'north', 'east'][quarter], half: options.half || 'bottom' });
    },
    chat(message) { sent.push(message); },
  });
  bot.placeBlock = (ref, face) => bot._placeBlockWithOptions(ref, face);
  const registry = createDefaultToolRegistry({ config, memoryManager: memory });
  const task = { id: 'construction', instruction: 'build a custom structure', status: 'running', plan: [{ type: 'build', title: 'Build', status: 'in_progress' }], currentStep: 0, progress: {} };
  const store = memory.projects;
  t.after(() => memory.close());
  return { config, memory, bot, world, props, sent, dug, placed, registry, task, store,
    execute: (name, args) => registry.executeTool(name, args, { bot, task }) };
}

test('a completion chat is withheld when stale flags claim missing planned blocks exist', async t => {
  const f = fixture(t);
  const saved = f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 2, y: 65, z: 0 }, blueprint: { name: 'saved', template: 'custom', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }] } });
  f.store.update(saved.project.id, saved.component.id, { ok: true, complete: true }, f.task);
  Object.assign(f.task.progress, { projectPendingComponents: 0, buildVerification: { verifiedCount: 1 }, structureVerification: { isIntact: true } });
  const result = await f.execute('send_chat', { message: 'Structure complete — 100% verified!' });
  assert.equal(result.errorCode, 'UNVERIFIED_COMPLETION_CLAIM'); assert.equal(f.sent.length, 0);
  const misleading = await f.execute('send_chat', { message: 'The earlier build failed, but the structure is now complete!' });
  assert.equal(misleading.errorCode, 'UNVERIFIED_COMPLETION_CLAIM'); assert.equal(f.sent.length, 0);
  const pending = await f.execute('send_chat', { message: 'The structure is unfinished; a block is still missing.' });
  assert.equal(pending.ok, true); assert.equal(f.sent.length, 1);
});

test('executor independently rejects a model completion backed only by stale project flags', async t => {
  const f = fixture(t);
  const saved = f.store.register(f.task, f.bot, 'edit', { placeTargets: [{ x: 2, y: 65, z: 0, block: 'stone' }] });
  f.store.update(saved.project.id, saved.component.id, { ok: true, complete: true }, f.task);
  f.task.progress.buildVerification = { totalPlanned: 1, verifiedCount: 1 };
  const executor = new TaskExecutor({ config: f.config, memoryManager: f.memory, planner: { async runReasoningCycle() { return { status: 'completed', finalText: 'Complete: full roof, lanterns, windows and furnished interior.', messages: [], executedTools: [] }; } } });
  await executor.executeTask(f.task, { getBot: () => f.bot, abortController: new AbortController() });
  assert.equal(f.task.status, 'failed'); assert.match(f.task.errorMessage, /live world/); assert.equal(f.task.resultSummary, undefined);
});

test('roof-only scans cannot certify the saved house below their bounds', async t => {
  const f = fixture(t), blocks = [];
  for (let y = 65; y <= 69; y++) for (let x = 1; x <= 5; x++) for (let z = 0; z <= 4; z++) {
    if (y === 65 || y === 69 || x === 1 || x === 5 || z === 0 || z === 4) { f.world.set(new Vec3(x, y, z).toString(), 'oak_planks'); blocks.push({ dx: x - 1, dy: y - 65, dz: z, block: 'oak_planks' }); }
  }
  f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'whole', template: 'custom', blocks } });
  const result = await f.execute('scan_structure', { minX: 1, maxX: 5, minY: 67, maxY: 69, minZ: 0, maxZ: 4 });
  assert.equal(result.ok, true); assert.equal(result.damageReport.isIntact, false); assert.equal(result.damageReport.overallVerdict, 'PARTIAL_SCAN');
});

test('clearing a bounded edit removes stone, deepslate ores and ancient debris', async t => {
  const f = fixture(t), names = ['stone', 'coal_ore', 'deepslate_diamond_ore', 'ancient_debris'];
  for (let i = 0; i < names.length; i++) f.world.set(new Vec3(1 + i % 2, 65, Math.floor(i / 2)).toString(), names[i]);
  const result = await f.execute('edit_structure', { operations: [{ op: 'clear', minX: 1, maxX: 2, minY: 65, maxY: 65, minZ: 0, maxZ: 1 }] });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(result.clearedCount, 4); assert.equal(result.remainingBlocks, 0);
  assert.equal(f.dug.length, 4);
});

test('occupied floor targets and mixed invalid operations cannot be counted as complete', async t => {
  const f = fixture(t); f.world.set('(2, 65, 0)', 'diamond_ore');
  const result = await f.execute('edit_structure', { operations: [{ op: 'floor', block: 'oak_planks', minX: 2, maxX: 2, minY: 65, maxY: 65, minZ: 0, maxZ: 0 }] });
  assert.equal(result.complete, false); assert.equal(result.remainingBlocks, 1); assert.equal(result.occupiedSkipped, 1);
  const invalid = await f.execute('edit_structure', { operations: [{ op: 'clear', x: 2, y: 65, z: 0 }, { op: 'floor', block: 'oak_planks', minX: 0, maxX: 100, minY: 65, maxY: 65, minZ: 0, maxZ: 100 }] });
  assert.equal(invalid.errorCode, 'INVALID_STRUCTURE_EDITS'); assert.equal(f.dug.length, 0); assert.equal(f.placed.length, 0);
});

test('own protected walls can be remodeled and later resumed without restoring old wall blocks', async t => {
  const f = fixture(t); f.world.set('(2, 65, 0)', 'oak_planks');
  const saved = f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 2, y: 65, z: 0 }, blueprint: { name: 'own_wall', template: 'custom', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'oak_planks' }] } });
  f.store.update(saved.project.id, saved.component.id, { ok: true, complete: true }, f.task);
  f.memory.addProtectedZone({ name: ownedZone(saved.component.data), min: new Vec3(2, 65, 0), max: new Vec3(2, 65, 0) });
  const result = await f.execute('edit_structure', { operations: [{ op: 'clear', x: 2, y: 65, z: 0 }, { op: 'fill_air', block: 'glass_pane', minX: 2, maxX: 2, minY: 65, maxY: 65, minZ: 0, maxZ: 0 }] });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(f.world.get('(2, 65, 0)'), 'glass_pane');
  f.world.set('(2, 65, 0)', 'air');
  const resumed = await f.execute('continue_project', {});
  assert.equal(resumed.complete, true, JSON.stringify(resumed)); assert.equal(f.world.get('(2, 65, 0)'), 'glass_pane');
  assert.equal(f.dug.length, 1, 'resume must preserve the intentional new opening and replacement');
});

test('overlapping foreign protection still blocks own-project remodeling', async t => {
  const f = fixture(t); f.world.set('(2, 65, 0)', 'oak_planks');
  const saved = f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 2, y: 65, z: 0 }, blueprint: { name: 'own_wall', template: 'custom', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'oak_planks' }] } });
  for (const name of [ownedZone(saved.component.data), 'foreign_house']) f.memory.addProtectedZone({ name, min: new Vec3(2, 65, 0), max: new Vec3(2, 65, 0) });
  const result = await f.execute('edit_structure', { operations: [{ op: 'clear', x: 2, y: 65, z: 0 }] });
  assert.equal(result.ok, false); assert.equal(f.dug.length, 0); assert.match(JSON.stringify(result.failedSample), /foreign_house/);
});

test('interior stations need floor support even if a nearby wall offers a placement face', async t => {
  const f = fixture(t); f.world.set('(3, 66, 0)', 'stone');
  f.bot.heldItem = { name: 'crafting_table' };
  await assert.rejects(placeWithState(f.bot, f.bot.blockAt(new Vec3(3, 66, 0)), new Vec3(-1, 0, 0), { block: 'crafting_table' }, {}), { code: 'FIXTURE_SUPPORT_MISSING' });
  assert.equal(f.placed.length, 0);
});

test('placement against interactable furniture sneaks and restores controls after rejection', async t => {
  const f = fixture(t); let sneak = false;
  f.bot.getControlState = () => sneak; f.bot.setControlState = (_name, value) => { sneak = value; };
  f.bot._placeBlockWithOptions = async () => { assert.equal(sneak, true); throw Error('server refused'); };
  f.bot.heldItem = { name: 'stone' }; f.world.set('(2, 65, 0)', 'chest');
  await assert.rejects(placeWithState(f.bot, f.bot.blockAt(new Vec3(2, 65, 0)), new Vec3(0, 1, 0), { block: 'stone' }, {}), /server refused/);
  assert.equal(sneak, false);
});

test('resume retains directional stair states across multiple edit batches', async t => {
  const f = fixture(t); f.config.safety.projectBatchPlacements = 1;
  f.store.register(f.task, f.bot, 'edit', { placeTargets: [1, 2].map(x => ({ x, y: 65, z: 0, block: 'stone_brick_stairs', facing: 'east', half: 'bottom' })), clearTargets: [] });
  const first = await f.execute('continue_project', {}); assert.equal(first.status, 'in_progress', JSON.stringify(first));
  const second = await f.execute('continue_project', {}); assert.equal(second.complete, true, JSON.stringify(second));
  for (const x of [1, 2]) assert.equal(f.props.get(`(${x}, 65, 0)`).facing, 'east');
});

test('creative scratch slot survives server item clones while preserving user gear', async t => {
  const f = fixture(t), { ensureBuildItem } = require('../src/bot/creative');
  for (let slot = 9; slot < 45; slot++) f.bot.inventory.slots[slot] = { name: 'diamond_sword', type: -1, count: 1 };
  f.bot.inventory.slots[36] = null;
  await ensureBuildItem(f.bot, 'stone');
  f.bot.inventory.slots[36] = { ...f.bot.inventory.slots[36], count: 63 };
  await ensureBuildItem(f.bot, 'oak_planks');
  assert.equal(f.bot.inventory.slots[36].name, 'oak_planks'); assert.equal(f.bot.inventory.slots[37].name, 'diamond_sword');
  f.bot.inventory.slots[36] = { name: 'netherite_sword', type: -2, count: 1 };
  await assert.rejects(ensureBuildItem(f.bot, 'bricks'), { code: 'CREATIVE_INVENTORY_FULL' });
  assert.equal(f.bot.inventory.slots[36].name, 'netherite_sword');
});

test('completed saved components are rechecked and repaired at the same site on resume', async t => {
  const f = fixture(t), data = { origin: { x: 2, y: 65, z: 0 }, blueprint: { name: 'sculpture', template: 'custom', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }] } };
  const saved = f.store.register(f.task, f.bot, 'blueprint', data); f.store.update(saved.project.id, saved.component.id, { ok: true, complete: true }, f.task);
  const project = f.store.get(saved.project.id); project.status = 'completed'; f.store.save(project);
  const manager = new TaskManager({ config: f.config, memoryManager: f.memory, connectionManager: { getBot: () => f.bot } }); manager._processNext = () => {};
  const resumed = manager.enqueueTask({ instruction: 'resume building' });
  assert.equal(resumed.progress.projectId, saved.project.id); assert.equal(resumed.progress.projectPendingComponents, 1);
  const result = await f.registry.executeTool('continue_project', {}, { bot: f.bot, task: resumed });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.deepEqual(f.placed, ['(2, 65, 0)']);
});

test('a smaller saved build and a floor-only custom plan cannot certify the requested whole house', t => {
  const f = fixture(t), saved = f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'flat', template: 'custom', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }] } });
  f.store.update(saved.project.id, saved.component.id, { ok: true, complete: true }, f.task); f.world.set('(1, 65, 0)', 'stone');
  const project = f.store.get(saved.project.id);
  assert.match(verifyProject(project, f.bot, { instruction: 'make a 100x100 house' }).issue, /100x100/);
  assert.match(verifyProject(project, f.bot, { instruction: 'complete this house' }).issue, /full house/);
  assert.equal(getStructureObjective('complete this house'), 'repair');
  assert.deepEqual(constructionBounds(project), { minX: 1, maxX: 1, minY: 65, maxY: 65, minZ: 0, maxZ: 0 });
});

test('unverified final model prose is never broadcast as a thought before validation', async t => {
  const f = fixture(t), thoughts = [];
  const caller = new ToolCaller({ config: f.config, registry: f.registry, openrouter: { async chatCompletion() { return { content: 'House complete! Full roof and furnished interior.', rawAssistantMessage: { role: 'assistant', content: 'House complete!' }, toolCalls: [] }; } } });
  f.task.instruction = 'build a house';
  const result = await caller.runCycle({ systemPrompt: 'Build', messages: [], toolContext: { bot: f.bot, task: f.task }, onThought: info => thoughts.push(info) });
  assert.equal(result.status, 'blocked'); assert.equal(thoughts.length, 0); assert.equal(f.sent.length, 0);
});

test('even a verified project only announces measured results instead of invented interior features', async t => {
  const f = fixture(t), saved = f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'sculpture', template: 'custom', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }] } });
  f.world.set('(1, 65, 0)', 'stone'); f.store.update(saved.project.id, saved.component.id, { ok: true, complete: true }, f.task);
  const result = await f.execute('send_chat', { message: 'Structure complete with a full roof, 4 lanterns, a furnace and chest!' });
  assert.equal(result.ok, true, JSON.stringify(result)); assert.match(f.sent[0], /1\/1 live targets/); assert.doesNotMatch(f.sent[0], /lantern|roof|furnace|chest/i);
});

test('a failed automatic site survey cannot fall back to the current flight height', async t => {
  const f = fixture(t); f.bot.entity.position = new Vec3(0.5, 120, 0.5); f.bot.blockAt = () => null;
  const result = await f.execute('build_blueprint', { template: 'house', width: 7, length: 7, height: 5 });
  assert.equal(result.ok, false); assert.equal(f.memory.projects.recent().length, 0); assert.equal(f.placed.length, 0); assert.match(result.errorCode, /SITE|LOADED/);
  const partial = await f.execute('build_blueprint', { template: 'house', originX: 4 });
  assert.equal(partial.errorCode, 'INVALID_BUILD_ORIGIN');
});

test('missing explicitly requested interior fixtures prevent completion even when all planned shell targets match', t => {
  const f = fixture(t), saved = f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'unfinished_interior', template: 'custom', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }] } });
  f.world.set('(1, 65, 0)', 'stone'); f.store.update(saved.project.id, saved.component.id, { ok: true, complete: true }, f.task);
  const result = verifyProject(f.store.get(saved.project.id), f.bot, { instruction: 'build a custom structure with a furnace and chest' });
  assert.equal(result.complete, false); assert.equal(result.missingCount, 0); assert.match(result.issue, /(?:furnace|chest).*only 0/);
});

test('door placement waits for the upper-half update before reporting the verified result', async t => {
  const f = fixture(t);
  f.bot._placeBlockWithOptions = async (ref, face) => {
    const pos = ref.position.plus(face);
    f.world.set(pos.toString(), 'spruce_door'); f.props.set(pos.toString(), { facing: 'south', half: 'lower' });
    setTimeout(() => { const upper = pos.offset(0, 1, 0); f.world.set(upper.toString(), 'spruce_door'); f.props.set(upper.toString(), { facing: 'south', half: 'upper' }); }, 20);
  };
  const result = await f.execute('place_block', { blockType: 'spruce_door', x: 2, y: 65, z: 0, facing: 'south' });
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(f.world.get('(2, 66, 0)'), 'spruce_door');
});

test('a partial upper-story edit cannot supersede or crop the lower saved structure', t => {
  const f = fixture(t), saved = f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'full_design', template: 'custom', blocks: [
    { dx: 0, dy: 0, dz: 0, block: 'oak_planks' }, { dx: 4, dy: 4, dz: 4, block: 'oak_planks' },
  ] } });
  f.store.update(saved.project.id, saved.component.id, { ok: false, errorCode: 'BUILD_INCOMPLETE', placed: 1 }, f.task);
  const upper = f.store.register(f.task, f.bot, 'edit', { placeTargets: Array.from({ length: 50 }, (_, i) => ({ x: 1 + i % 5, y: 68 + Math.floor(i / 25), z: Math.floor(i / 5) % 5, block: 'stone' })) });
  const project = f.store.get(saved.project.id);
  project.components[0].supersededBy = upper.component.id; // Old buggy persisted flag.
  f.store.save(project);
  const restored = f.store.get(saved.project.id);
  assert.equal(restored.components[0].supersededBy, undefined);
  assert.equal(constructionBounds(restored).minY, 65);
});

test('resume clears ore from a planned interior void inside its own protected footprint', async t => {
  const f = fixture(t), saved = f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'interior', template: 'custom', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }], air: [{ dx: 1, dy: 0, dz: 0, block: 'air' }] } });
  f.world.set('(2, 65, 0)', 'deepslate_diamond_ore');
  f.memory.addProtectedZone({ name: ownedZone(saved.component.data), min: new Vec3(1, 65, 0), max: new Vec3(2, 65, 0) });
  const result = await f.execute('continue_project', {});
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(f.world.get('(2, 65, 0)'), 'air'); assert.equal(f.world.get('(1, 65, 0)'), 'stone');
});

test('native house generation preserves empty room cells as part of the saved design', async () => {
  const { BlueprintEngine } = require('../src/planning/blueprint-engine');
  const blueprint = await BlueprintEngine.resolveBlueprint({ template: 'house', width: 9, length: 9, height: 6 }, '1.21.11');
  assert.ok(blueprint.air.length > 0, 'Interior voids must survive conversion to a saved blueprint');
  const solid = new Set(blueprint.blocks.map(p => `${p.dx},${p.dy},${p.dz}`));
  assert.ok(blueprint.air.every(p => !solid.has(`${p.dx},${p.dy},${p.dz}`)));
});

test('a stone-only filter cannot certify full area clearance while ore remains', async t => {
  const f = fixture(t); f.task.instruction = 'clear this area'; f.world.set('(1, 65, 0)', 'stone'); f.world.set('(2, 65, 0)', 'diamond_ore');
  const result = await f.execute('clear_area', { minX: 1, maxX: 2, minY: 65, maxY: 65, minZ: 0, maxZ: 0, onlyBlocks: ['stone'] });
  assert.equal(result.complete, true, 'The tool completed only its explicitly filtered subset');
  assert.equal(result.scope, 'filtered'); assert.equal(result.excludedBlocks, 1);
  const verification = verifyProject(f.store.get(result.projectId), f.bot, { instruction: f.task.instruction });
  assert.equal(verification.complete, false); assert.match(verification.issue, /unlisted blocks remain/);
  assert.equal((await f.execute('send_chat', { message: 'Area fully cleared and complete!' })).errorCode, 'UNVERIFIED_COMPLETION_CLAIM');
});

test('resuming a design can replace earlier observed own-project masonry without a distant rebuild', async t => {
  const f = fixture(t);
  const old = f.store.register(f.task, f.bot, 'edit', { placeTargets: [{ x: 1, y: 65, z: 0, block: 'stone_bricks' }] });
  f.store.update(old.project.id, old.component.id, { ok: true, complete: true, placedCount: 1 }, f.task); f.world.set('(1, 65, 0)', 'stone_bricks');
  const design = f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'same_site', template: 'custom', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'oak_planks' }] } });
  f.memory.addProtectedZone({ name: ownedZone(design.component.data), min: new Vec3(1, 65, 0), max: new Vec3(1, 65, 0) });
  const result = await f.execute('continue_project', {});
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(f.world.get('(1, 65, 0)'), 'oak_planks'); assert.deepEqual(f.dug, ['(1, 65, 0)']);
});

test('resumed verification includes the latest whole-house request even when the old project had a vague title', async t => {
  const f = fixture(t); f.task.instruction = 'go on and make the full';
  const saved = f.store.register(f.task, f.bot, 'blueprint', { origin: { x: 1, y: 65, z: 0 }, blueprint: { name: 'base_only', template: 'custom', blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }] } });
  f.world.set('(1, 65, 0)', 'stone'); f.store.update(saved.project.id, saved.component.id, { ok: true, complete: true }, f.task);
  f.task.progress.command = 'complete this house';
  const result = await f.execute('send_chat', { message: 'House complete and intact!' });
  assert.equal(result.errorCode, 'UNVERIFIED_COMPLETION_CLAIM'); assert.match(result.error, /full house/); assert.equal(f.sent.length, 0);
});
