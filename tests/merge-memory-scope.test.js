'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryManager } = require('../src/memory/memory-manager');
const { LocalThoughtCache } = require('../src/brain/local-thought-cache');

test('incoming schematic, structure and undo records stay isolated across server scopes', t => {
  const memory = new MemoryManager(':memory:');
  t.after(() => memory.close());
  const dimension = 'overworld';
  const origin = { x: 1, y: 64, z: 1 };
  const changes = [{ position: origin, before: { name: 'air' }, after: { name: 'stone' } }];
  const write = filename => {
    memory.saveSchematicPlan({ planId: 'same-plan', filename, origin, dimension });
    memory.saveConstructedStructure({ name: 'same-house', blueprintName: filename, origin, dimension,
      blocks: [{ dx: 0, dy: 0, dz: 0, block: 'stone' }] });
    return memory.recordBuildEditHistory({ dimension, description: filename, changes });
  };
  memory.setWorldScope('server-a:25565/Builder');
  const aId = write('a.schem');
  memory.setWorldScope('server-b:25565/Builder');
  assert.equal(memory.getSchematicPlan('same-plan'), null);
  assert.equal(memory.getLastBuildEditHistory(dimension), null);
  assert.equal(memory.findConstructedStructureNear({ dimension, min: origin, max: origin }), null);
  assert.equal(memory.deleteBuildEditHistory(aId, dimension), false);
  write('b.schem');
  for (let i = 0; i < 25; i++) memory.recordBuildEditHistory({ dimension, changes });
  memory.setWorldScope('server-a:25565/Builder');
  assert.equal(memory.getSchematicPlan('same-plan').filename, 'a.schem');
  assert.equal(memory.getSchematicPlan('same-plan').dimension, dimension);
  assert.equal(memory.getLastBuildEditHistory(dimension).description, 'a.schem');
  assert.equal(memory.getLastBuildEditHistory(dimension).dimension, dimension);
  const structure = memory.findConstructedStructureNear({ dimension, min: origin, max: origin });
  assert.equal(structure.blueprintName, 'a.schem');
  assert.equal(structure.name, 'same-house');
  assert.equal(memory.getTypedMemorySnapshot(dimension).spatial.structures[0].blueprint_name, 'a.schem');
  memory.deleteSchematicPlan('same-plan');
  memory.setWorldScope('server-b:25565/Builder');
  assert.equal(memory.getSchematicPlan('same-plan').filename, 'b.schem');
});

test('learned local plans require the same live game mode and quarantine mode-less legacy entries', t => {
  const memory = new MemoryManager(':memory:');
  t.after(() => memory.close());
  const cache = new LocalThoughtCache({ memoryManager: memory,
    config: { minecraft: { host: 'server-a', username: 'Builder' }, ai: { localFastThoughts: false } } });
  const saved = cache.saveFromTask({ instruction: 'mine 5 diamonds', status: 'completed', progress: {},
    _startSnapshot: { dimension: 'overworld', gameMode: 'survival', inventoryCounts: { iron_pickaxe: 1 } },
    _endSnapshot: { dimension: 'overworld', gameMode: 'survival', inventoryCounts: { iron_pickaxe: 1, diamond: 5 } },
    _toolHistory: [{ name: 'collect_blocks', args: { blockType: 'diamond_ore', count: 5 }, ok: true }] });
  assert.ok(saved);
  const stateSnapshot = { dimension: 'overworld', gameMode: 0, inventoryCounts: { iron_pickaxe: 1 } };
  assert.ok(cache.findMatch('mine 5 diamonds', { stateSnapshot }));
  assert.equal(cache.findMatch('mine 5 diamonds', { stateSnapshot: { ...stateSnapshot, gameMode: 1 } }), null);
  memory.db.prepare('UPDATE brain_thought_processes SET preconditions_json = ?').run(JSON.stringify({ dimension: 'overworld' }));
  assert.equal(cache.findMatch('mine 5 diamonds', { stateSnapshot }), null);
});
