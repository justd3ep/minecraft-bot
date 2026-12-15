'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildWorldModel } = require('../src/brain/world-model');

test('world model keeps current dimension and unfinished checklist evidence', () => {
  const model = buildWorldModel({
    stateSnapshot: { dimension: 'overworld', position: { x: 4, y: 65, z: 8 }, health: 17 },
    memoryContext: {
      locations: [
        { name: 'base', dimension: 'overworld', x: 1, y: 64, z: 1, updated_at: '2026-01-01' },
        { name: 'fortress', dimension: 'the_nether', x: 9, y: 70, z: 9 },
      ],
      chests: [],
    },
    task: { plan: [{ title: 'Foundation', status: 'done' }, { title: 'Roof', status: 'partial' }], progress: { evidence: [{ tool: 'build_schematic', outcome: 'partial' }] } },
  });
  assert.equal(model.knownLocations.length, 1);
  assert.equal(model.knownLocations[0].observedAt, '2026-01-01');
  assert.deepEqual(model.checklist, { done: 1, total: 2, next: 'Roof' });
  assert.equal(model.decision.action, 'resume_step');
  assert.equal(model.evidence[0].outcome, 'partial');
});
