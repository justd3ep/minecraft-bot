'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { MemoryManager } = require('../src/memory/memory-manager');
const { createBuildingTools } = require('../src/tools/building');
const { getStructureObjective, isGameplayObjective, isUndoBuildObjective } = require('../src/ai/objective');
const { Planner } = require('../src/ai/planner');
const { verifyTaskCompletion } = require('../src/planning/completion-verifier');
const { VoyagerCritic } = require('../src/memory/voyager-learner');

test('undo is classified as an action and requires an executed complete rollback', () => {
  const instruction = 'undo the last house build';
  assert.equal(getStructureObjective(instruction), null);
  assert.equal(isGameplayObjective(instruction), true);
  assert.equal(isGameplayObjective('how to undo the last house build'), false);
  assert.equal(isGameplayObjective('can you explain how to undo the last house build'), false);
  assert.equal(isUndoBuildObjective('undo the villager trade'), false);
  const planner = new Planner({ config: { ai: {} } });
  assert.ok(planner.selectToolCategories({ instruction }).includes('building'));
  assert.match(planner._heuristicDecompose(instruction)[0].title, /Preview/);

  const task = { instruction, plan: [], _toolHistory: [{
    name: 'rollback_structure_edits', args: { previewOnly: true }, ok: true,
    summary: { totalChanges: 1 },
  }] };
  assert.equal(verifyTaskCompletion(task).errorCode, 'ROLLBACK_UNVERIFIED');
  assert.equal(new VoyagerCritic().evaluate(task).success, false);
  task._toolHistory.push({ name: 'rollback_structure_edits', args: {}, ok: true,
    summary: { totalChanges: 2, restoredCount: 1, failedCount: 1 } });
  assert.equal(verifyTaskCompletion(task).errorCode, 'ROLLBACK_UNVERIFIED');
  task._toolHistory.at(-1).summary = { totalChanges: 2, restoredCount: 2, failedCount: 0 };
  assert.equal(verifyTaskCompletion(task).verified, true);
  assert.equal(new VoyagerCritic().evaluate(task).success, true);
});

test('rollback previews targets, refuses conflicting blocks, and retains failed history for retry', async () => {
  const memory = new MemoryManager(':memory:');
  try {
    const rollback = createBuildingTools({ config: {}, memoryManager: memory })
      .find(tool => tool.name === 'rollback_structure_edits');
    const position = new Vec3(0, 64, 0);
    let blockName = 'oak_planks';
    let failDig = false;
    let digs = 0;
    const bot = {
      game: { gameMode: 'survival', dimension: 'overworld' },
      blockAt(pos) {
        return {
          name: pos.y === 64 ? blockName : 'grass_block',
          position: pos,
          boundingBox: pos.y === 64 && blockName === 'air' ? 'empty' : 'block',
          getProperties: () => ({}),
        };
      },
      async dig() {
        digs += 1;
        if (failDig) throw new Error('dig failed');
        blockName = 'air';
      },
    };
    memory.recordBuildEditHistory({
      dimension: 'overworld',
      description: 'Placed one plank',
      changes: [{ position, before: { name: 'air', properties: {} }, after: { name: 'oak_planks', properties: {} } }],
    });

    const preview = await rollback.execute({ previewOnly: true }, { bot });
    assert.equal(preview.ok, true);
    assert.equal(preview.changes[0].status, 'ready');
    assert.equal(digs, 0);
    assert.ok(memory.getLastBuildEditHistory('overworld'));

    blockName = 'cobblestone';
    const conflict = await rollback.execute({}, { bot });
    assert.equal(conflict.errorCode, 'ROLLBACK_CONFLICT');
    assert.equal(conflict.conflictCount, 1);
    assert.equal(digs, 0);
    assert.ok(memory.getLastBuildEditHistory('overworld'));

    blockName = 'oak_planks';
    failDig = true;
    const failed = await rollback.execute({}, { bot });
    assert.equal(failed.errorCode, 'ROLLBACK_INCOMPLETE');
    assert.equal(failed.failedCount, 1);
    assert.ok(memory.getLastBuildEditHistory('overworld'));

    failDig = false;
    const restored = await rollback.execute({}, { bot });
    assert.equal(restored.ok, true);
    assert.equal(blockName, 'air');
    assert.equal(memory.getLastBuildEditHistory('overworld'), null);
  } finally {
    memory.close();
  }
});
