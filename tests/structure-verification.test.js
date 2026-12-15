'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { scanStructureRegion, executeStructureEdits } = require('../src/planning/structure-inspector');
const { SkillLoader } = require('../src/skills/skill-loader');
const { Planner } = require('../src/ai/planner');
const { createPerceptionTools } = require('../src/tools/perception');
const { ToolRegistry } = require('../src/tools/registry');

const bounds = { minX: 0, maxX: 4, minY: 0, maxY: 3, minZ: 0, maxZ: 4 };
function house() {
  const world = new Map();
  for (let y = 0; y <= 3; y++) {
    for (let x = 0; x <= 4; x++) {
      for (let z = 0; z <= 4; z++) {
        if (y === 3 || x === 0 || x === 4 || z === 0 || z === 4) world.set(`${x},${y},${z}`, 'oak_planks');
      }
    }
  }
  world.set('2,0,0', 'oak_door');
  world.set('2,1,0', 'oak_door');
  const bot = { blockAt(p) {
    const name = world.get(`${p.x},${p.y},${p.z}`) || 'air';
    return { name, position: p, boundingBox: ['air', 'torch'].includes(name) ? 'empty' : 'block' };
  } };
  return { world, bot };
}

test('scan_structure honors the five bounds from the reported repair failure and infers only maxY', async () => {
  const world = new Map();
  const key = p => `${p.x},${p.y},${p.z}`;
  for (let x = -165; x <= -159; x++) {
    for (let z = -52; z <= -44; z++) {
      for (let y = 67; y <= 72; y++) {
        if (y === 67 || y === 72 || x === -165 || x === -159 || z === -52 || z === -44) {
          world.set(`${x},${y},${z}`, 'oak_planks');
        }
      }
    }
  }
  // Nearby construction/terrain must not expand the supplied footprint.
  for (let x = -170; x <= -155; x++) {
    for (let z = -58; z <= -42; z++) world.set(`${x},65,${z}`, 'cobblestone');
  }
  world.delete('-165,69,-48');
  world.delete('-162,72,-48');
  const bot = { entity: { position: new Vec3(-144, 68, -38) }, blockAt(p) {
    const name = world.get(key(p)) || 'air';
    return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' };
  } };
  const registry = new ToolRegistry();
  registry.registerMany(createPerceptionTools({}));
  const args = { minX: -165, maxX: -159, minZ: -52, maxZ: -44, minY: 67, maxLayers: 8 };
  const scan = await registry.executeTool('scan_structure', args, { bot });
  assert.equal(scan.ok, true);
  assert.deepEqual(scan.bounds.min, { x: -165, y: 67, z: -52 });
  assert.deepEqual(scan.bounds.max, { x: -159, y: 72, z: -44 });
  assert.equal(scan.bounds.width, 7);
  assert.equal(scan.bounds.length, 9);
  assert.equal(scan.boundsSource, 'mixed');
  assert.deepEqual(scan.inferredBounds, ['maxY']);
  assert.deepEqual(scan.damageReport.missingRoofCoordinates, [{ x: -162, y: 72, z: -48 }]);
  assert.ok(scan.damageReport.missingPerimeterCoordinates.some(p => p.x === -165 && p.y === 69 && p.z === -48));
  const rescan = await registry.executeTool('scan_structure', scan.rescanArgs, { bot });
  assert.deepEqual(rescan.bounds, scan.bounds);
  assert.equal(rescan.boundsSource, 'explicit');
  const missing = await registry.executeTool('scan_structure', { ...args, minX: 100, maxX: 106 }, { bot });
  assert.equal(missing.ok, false);
  assert.equal(missing.errorCode, 'NO_STRUCTURE_FOUND');
  const reversed = await registry.executeTool('scan_structure', { ...scan.rescanArgs, maxX: -170 }, { bot });
  assert.equal(reversed.ok, false);
  assert.equal(reversed.errorCode, 'INVALID_STRUCTURE_BOUNDS');
});

test('a single roof hole or torch cannot pass enclosure verification', () => {
  const { world, bot } = house();
  assert.equal(scanStructureRegion(bot, bounds).damageReport.isIntact, true);
  for (const name of ['air', 'torch']) {
    world.set('2,3,2', name);
    const report = scanStructureRegion(bot, bounds).damageReport;
    assert.equal(report.roofCoveragePct, 96);
    assert.equal(report.totalMissingRoof, 1);
    assert.equal(report.isIntact, false);
  }
});

test('unloaded interior cells cannot be certified intact', () => {
  const { bot } = house();
  const read = bot.blockAt;
  bot.blockAt = p => p.x === 2 && p.y === 1 && p.z === 2 ? null : read(p);
  const report = scanStructureRegion(bot, bounds).damageReport;
  assert.equal(report.isIntact, false);
  assert.equal(report.overallVerdict, 'UNVERIFIED');
  assert.equal(report.unknownBlockCount, 1);
});

test('repair cannot report success when placement resolves but the block is absent', async () => {
  const { bot } = house();
  bot.entity = { position: new Vec3(2, 1, 4) };
  bot.inventory = { items: () => [{ name: 'oak_planks', count: 10 }] };
  bot.equip = async () => {};
  bot.placeBlock = async () => {};
  const result = await executeStructureEdits(bot, {
    operations: [{ op: 'place', block: 'oak_planks', x: 2, y: 1, z: 3 }],
  }, {});
  assert.equal(result.ok, false);
  assert.equal(result.placedCount, 0);
  assert.equal(result.failedCount, 1);
});

test('skill triggers match whole words and phrases, not substrings', () => {
  const loader = new SkillLoader('skills');
  loader.reloadIfChanged = () => {};
  loader._skills = [{ id: 'ore', name: 'ore', description: '', triggers: ['ore'], enabled: true, body: 'Mine ores', priority: 1 }];
  assert.equal(loader.getRelevantSkills('restore the house').length, 0);
  assert.equal(loader.getRelevantSkills('find ores').length, 1);
});

test('repair completion requires a successful scan after the last edit across cycles', async () => {
  let events = [];
  const planner = new Planner({
    config: { minecraft: { username: 'test' }, safety: {}, ai: {} },
    toolCaller: { async runCycle({ onToolResult }) {
      for (const [name, result] of events) await onToolResult({ toolCall: { name }, result });
      return { status: 'completed', finalText: 'House is fine', messages: [],
        executedTools: events.map(([name, result]) => ({ name, result })) };
    } },
  });
  const task = { instruction: 'fix this house', plan: [], currentStep: 0 };
  const run = () => planner.runReasoningCycle({ task, conversationHistory: [] });
  assert.equal((await run()).status, 'blocked');
  events = [['scan_structure', { ok: true, damageReport: { isIntact: false } }]];
  assert.equal((await run()).status, 'budget_exhausted');
  events = [['scan_structure', { ok: true, damageReport: { isIntact: true } }]];
  assert.equal((await run()).status, 'blocked');
  events = [['edit_structure', { ok: true, placedCount: 1 }]];
  assert.equal((await run()).status, 'budget_exhausted');
  events = [];
  assert.equal((await run()).status, 'blocked');
  events = [['scan_structure', { ok: true, damageReport: { isIntact: true } }]];
  assert.equal((await run()).status, 'completed');
});
