'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { MemoryManager } = require('../src/memory/memory-manager');

test('MemoryManager persists locations, chests, tasks, protected zones, and filters context selectively', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-ai-test-'));
  const dbPath = path.join(tmpDir, 'test-memory.db');

  const mem1 = new MemoryManager(dbPath);
  mem1.saveLocation({ name: 'base', category: 'base', x: 100, y: 64, z: -40, notes: 'Main base' });
  for (let i = 0; i < 12; i++) {
    mem1.saveLocation({ name: `far_landmark_${i}`, category: 'landmark', x: 500 + i * 20, y: 70, z: 500 });
    mem1.rememberFact({ key: `fact_${i}`, content: `Unrelated trivia ${i}`, topic: 'general', importance: 2 });
  }
  mem1.rememberFact({
    key: 'iron_tip',
    content: 'Deep iron vein found at Y=16 east of base',
    topic: 'world',
    importance: 9,
  });
  mem1.saveChest({
    label: 'ore_chest',
    x: 102,
    y: 64,
    z: -41,
    contents: [{ name: 'iron_ingot', count: 14 }, { name: 'coal', count: 20 }],
  });
  mem1.addProtectedZone({
    name: 'starter_house',
    min: { x: 95, y: 63, z: -45 },
    max: { x: 105, y: 70, z: -35 },
    reason: 'Player house',
  });
  mem1.saveTask({
    id: 'task_resume_1',
    instruction: 'Collect 16 oak logs and return to base',
    requestedBy: 'Steve',
    status: 'paused',
    priority: 8,
    plan: [{ index: 0, title: 'Find oak trees', status: 'done' }],
    currentStep: 1,
  });
  mem1.close();

  // Reopen database to verify true persistence across restarts
  const mem2 = new MemoryManager(dbPath);
  const base = mem2.getBaseLocation();
  assert.equal(base.x, 100);
  assert.equal(base.z, -40);

  // Protected zone check
  assert.equal(mem2.isProtectedPosition({ x: 100, y: 65, z: -40 }).protected, true);
  assert.equal(mem2.isProtectedPosition({ x: 200, y: 65, z: 200 }).protected, false);

  // Selective retrieval returns capped relevant subset rather than entire DB
  const ctx = mem2.getRelevantContext({
    query: 'smelt iron ingot from ore chest',
    position: { x: 101, y: 64, z: -40 },
  });
  assert.ok(ctx.locations.length <= 5);
  assert.ok(ctx.facts.length <= 6);
  assert.equal(ctx.facts[0].key, 'iron_tip');
  assert.equal(ctx.chests[0].label, 'ore_chest');

  // Resumable tasks recovered on reconnect/restart
  const resumable = mem2.getActiveOrResumableTasks();
  assert.equal(resumable.length, 1);
  assert.equal(resumable[0].id, 'task_resume_1');

  mem2.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
