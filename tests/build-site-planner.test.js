'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { createBuildingTools } = require('../src/tools/building');
const { buildConfig } = require('../src/utils/config');

function terrainBot(elevation, { position = new Vec3(0, 90, 0), extra = () => null, loaded = () => true } = {}) {
  let reads = 0;
  const bot = { entity: { position }, game: { dimension: 'overworld', minY: 0, height: 128 }, version: '1.21.11',
    blockAt(p) {
      reads++;
      if (!loaded(p.x, p.z)) return null;
      const name = extra(p) || (p.y <= elevation(p.x, p.z) ? 'grass_block' : 'air');
      return { name, position: p.clone(), boundingBox: ['air', 'water', 'short_grass'].includes(name) ? 'empty' : 'block' };
    },
    dig() { throw Error('Site survey must not destroy anything'); },
  };
  return { bot, reads: () => reads };
}

function siteTool(memoryManager) {
  return createBuildingTools({ config: buildConfig(), memoryManager }).find(tool => tool.name === 'find_flat_build_site');
}

test('sees lower flat land from a hill and prefers it over excavating the current hillside', async () => {
  const { bot } = terrainBot((x, z) => x >= 12 ? 64 : 100 + (Math.abs(x + z) % 4), { position: new Vec3(0, 104, 0) });
  const result = await siteTool().execute({ width: 10, length: 10, height: 8, radius: 28 }, { bot });
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.bestSite.originY, 65);
  assert.ok(result.bestSite.originX >= 12); assert.equal(result.bestSite.cutBlocks, 0); assert.equal(result.bestSite.fillBlocks, 0);
  assert.equal(result.bestSite.requiresTerraforming, false);
});

test('hovering far above the landscape does not hide the ground below the old +/-8 height band', async () => {
  const { bot } = terrainBot(() => 20, { position: new Vec3(0, 115, 0) });
  const result = await siteTool().execute({ width: 7, length: 9, height: 8, radius: 8 }, { bot });
  assert.equal(result.bestSite.originY, 21); assert.equal(result.survey.heightRange.minY, 0);
});

test('one-block search resolution finds an exact 50x50 clearing that a three-block grid misses', async t => {
  const inside = (x, z) => x >= 13 && x <= 62 && z >= -17 && z <= 32;
  const { bot, reads } = terrainBot((x, z) => inside(x, z) ? 64 : 80 + ((x + z) % 3 + 3) % 3);
  const result = await siteTool().execute({ width: 50, length: 50, height: 8, radius: 48 }, { bot });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.bestSite.originX, 13); assert.equal(result.bestSite.originZ, -17);
  assert.equal(result.bestSite.originY, 65); assert.equal(result.bestSite.estimatedPreparationBlocks, 0);
  assert.equal(result.survey.resolution, 1);
  t.diagnostic(`50x50 footprint found at (13,65,-17); ${result.survey.surveyedColumns} cached columns, ${reads()} block reads.`);
});

test('search includes land west and north, with the full footprint fitting inside the level patch', async () => {
  const inside = (x, z) => x >= -23 && x <= -14 && z >= -19 && z <= -10;
  const { bot } = terrainBot((x, z) => inside(x, z) ? 64 : 70 + ((x + z) % 2 + 2) % 2);
  const result = await siteTool().execute({ width: 10, length: 10, height: 6, radius: 28 }, { bot });
  assert.equal(result.ok, true); assert.equal(result.bestSite.originX, -23); assert.equal(result.bestSite.originZ, -19);
});

test('a central hill inside a large footprint cannot be mistaken for level corners', async () => {
  const { bot } = terrainBot((x, z) => Math.abs(x) <= 3 && Math.abs(z) <= 3 ? 90 : 64);
  const result = await siteTool().execute({ width: 50, length: 50, height: 8, radius: 6 }, { bot });
  assert.equal(result.ok, false); assert.equal(result.errorCode, 'NO_FLAT_SITE_FOUND');
  assert.ok(result.alternatives.every(site => site.cutBlocks > 0 || site.fillBlocks > 0));
});

test('uneven-only results require explicit terraforming and do not overwrite the saved base by default', async () => {
  const { bot } = terrainBot((x, z) => 64 + ((x + z) % 2 + 2) % 2);
  const saved = [], memory = { isProtectedPosition: () => ({ protected: false }), saveLocation: item => { saved.push(item); return item; } };
  const tool = siteTool(memory), args = { width: 5, length: 5, height: 4, radius: 6 };
  const rejected = await tool.execute(args, { bot });
  assert.equal(rejected.ok, false); assert.equal(saved.length, 0);
  const allowed = await tool.execute({ ...args, allowTerraforming: true }, { bot });
  assert.equal(allowed.ok, true); assert.equal(allowed.bestSite.requiresTerraforming, true);
  assert.ok(allowed.bestSite.terrainBumpBlocks > 0); assert.equal(saved.length, 2);
});

test('tree trunks and leaves do not become fake ground; bare level land beats clearing a forest', async () => {
  const { bot } = terrainBot(() => 64, { extra: p => p.x < 10 && p.y >= 65 && p.y <= 72 ? (p.y < 70 ? 'oak_log' : 'oak_leaves') : null });
  const result = await siteTool().execute({ width: 8, length: 8, height: 8, radius: 24 }, { bot });
  assert.equal(result.bestSite.originY, 65); assert.ok(result.bestSite.originX >= 10);
  assert.equal(result.bestSite.vegetationBlocks, 0);
});

test('water and existing architecture are excluded, including glazed terracotta', async () => {
  const { bot } = terrainBot(() => 64, { extra: p => p.y === 65 && p.x < 0 ? 'water' : p.y === 65 && p.x < 10 ? 'white_glazed_terracotta' : null });
  const result = await siteTool().execute({ width: 6, length: 6, height: 5, radius: 24 }, { bot });
  assert.equal(result.ok, true); assert.ok(result.bestSite.originX >= 10);
});

test('one unknown cell disqualifies an otherwise exact footprint instead of assuming the missing land is usable', async () => {
  const { bot } = terrainBot(() => 64, { loaded: (x, z) => x >= 0 && x <= 7 && z >= 0 && z <= 7 && !(x === 7 && z === 7) });
  const result = await siteTool().execute({ width: 8, length: 8, height: 5, radius: 8 }, { bot });
  assert.equal(result.ok, false); assert.ok(result.survey.unloadedColumns > 0);
});

test('narrow protected columns and the actual dimension are checked throughout the chosen build volume', async () => {
  const { bot } = terrainBot(() => 64); bot.game.dimension = 'the_end';
  const memory = { isProtectedPosition: (p, dimension) => {
    assert.equal(dimension, 'the_end'); return { protected: p.x === 0 && p.z === 0 && p.y === 69 };
  }, saveLocation: item => item };
  const result = await siteTool(memory).execute({ width: 8, length: 8, height: 8, radius: 12 }, { bot });
  assert.equal(result.ok, true);
  const s = result.bestSite;
  assert.equal(s.originX <= 0 && s.originX + 7 >= 0 && s.originZ <= 0 && s.originZ + 7 >= 0, false);
});

test('loaded chunk block-type fast path agrees with the ordinary world reader', async () => {
  const elevation = x => x >= 6 ? 64 : 80 + Math.abs(x % 3);
  const regular = terrainBot(elevation), fast = terrainBot(elevation);
  const blocks = [{ name: 'air', boundingBox: 'empty' }, { name: 'grass_block', boundingBox: 'block' }];
  fast.bot.registry = { blocks };
  fast.bot.world = { getColumnAt: p => ({ getBlockType: local => local.y <= elevation(Math.floor(p.x / 16) * 16 + local.x) ? 1 : 0 }) };
  const args = { width: 5, length: 5, height: 6, radius: 12 };
  const a = await siteTool().execute(args, { bot: regular.bot }), b = await siteTool().execute(args, { bot: fast.bot });
  assert.deepEqual(a.bestSite, b.bestSite); assert.equal(fast.reads(), 0);
});

test('survey yields for cancellation and never saves a cancelled site', async () => {
  const { bot } = terrainBot(() => 64), controller = new AbortController(); let saved = 0;
  const memory = { isProtectedPosition: () => ({ protected: false }), saveLocation: () => { saved++; } };
  setImmediate(() => controller.abort());
  const result = await siteTool(memory).execute({ width: 20, length: 20, height: 8, radius: 24 }, { bot, abortSignal: controller.signal });
  assert.equal(result.errorCode, 'CANCELLED'); assert.equal(saved, 0);
});
