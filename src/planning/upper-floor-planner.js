'use strict';

const { Vec3 } = require('vec3');
const { expandEditOperations } = require('./structure-inspector');
const { isCreative } = require('../bot/creative');

const key = p => `${p.x},${p.y},${p.z}`;
const fixture = name => /(?:chest|furnace|smoker|barrel|anvil|crafting_table|_door|_bed|torch|lantern|_sign|ladder|enchanting_table)/.test(name || '');
const fullMaterial = name => /(?:_planks|_bricks|_tiles|_concrete|_terracotta)$/.test(name || '') ||
  ['cobblestone', 'cobbled_deepslate', 'stone', 'bricks', 'smooth_stone', 'polished_andesite', 'polished_diorite', 'polished_granite'].includes(name);
const air = block => block && ['air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'snow'].includes(block.name);

/** Plan a straight staircase to a flat roof/floor using world geometry, without an LLM. */
function planUpperFloor(bot, bounds, { maxBlocks = 400 } = {}) {
  const { minX, maxX, minY, maxY, minZ, maxZ } = bounds;
  const fail = (errorCode, error, extra = {}) => ({ ok: false, errorCode, error, ...extra });
  if (!bot?.blockAt || ![minX, maxX, minY, maxY, minZ, maxZ].every(Number.isInteger) ||
      maxX - minX < 3 || maxZ - minZ < 3 || maxX - minX > 23 || maxZ - minZ > 23 ||
      maxY - minY < 3 || maxY - minY > 15) {
    return fail('UPPER_FLOOR_LAYOUT_UNSUPPORTED', 'Provide full house bounds up to 24x24x16 with room for an interior staircase.');
  }
  const read = p => bot.blockAt(new Vec3(p.x, p.y, p.z));
  const area = (maxX - minX - 1) * (maxZ - minZ - 1);
  const planes = [];
  for (let y = minY; y <= maxY; y++) {
    const counts = {};
    let covered = 0;
    for (let x = minX + 1; x < maxX; x++) for (let z = minZ + 1; z < maxZ; z++) {
      const block = read({ x, y, z });
      if (!block) return fail('UNLOADED_BUILD_AREA', 'Load the entire house before planning an upper floor.');
      if (fullMaterial(block.name) && block.boundingBox === 'block') {
        covered++; counts[block.name] = (counts[block.name] || 0) + 1;
      }
    }
    if (covered / area >= 0.8) planes.push({ y, counts });
  }
  const base = planes[0];
  const slab = planes.find(p => base && p.y >= base.y + 3);
  if (!base || !slab) return fail('UPPER_FLOOR_LAYOUT_UNSUPPORTED',
    'No flat floor and upper slab were found. This local planner requires a flat roof; preserve pitched roofs and use an explicit custom design.');
  for (let x = minX + 1; x < maxX; x++) for (let z = minZ + 1; z < maxZ; z++) {
    for (let y = slab.y + 1; y <= slab.y + 2; y++) {
      const block = read({ x, y, z });
      if (!block) return fail('UNLOADED_BUILD_AREA', 'Load the space above the upper slab before construction.');
      if (!air(block) && !fixture(block.name)) return fail('UPPER_FLOOR_LAYOUT_UNSUPPORTED',
        'Structural blocks above this slab may belong to a pitched roof or another storey. Preserve them and use an explicit custom layout.');
    }
  }
  const steps = slab.y - base.y;
  if (steps > 12) return fail('UPPER_FLOOR_LAYOUT_UNSUPPORTED', 'The height requires a multi-flight staircase.');
  const inventory = {};
  for (const item of bot.inventory?.items() || []) inventory[item.name] = (inventory[item.name] || 0) + item.count;
  const slabMaterial = Object.entries(slab.counts).sort((a, b) => b[1] - a[1])[0][0];
  const materials = [...new Set([slabMaterial, ...Object.keys(inventory).filter(fullMaterial)])];
  let best = null;
  let alreadyAccessible = false;
  for (const material of materials) {
    for (const [direction, dx, dz] of [['north', 0, -1], ['south', 0, 1], ['east', 1, 0], ['west', -1, 0]]) {
      for (let x = minX + 1; x < maxX; x++) for (let z = minZ + 1; z < maxZ; z++) {
        const endX = x + dx * (steps - 1), endZ = z + dz * (steps - 1);
        if (endX <= minX || endX >= maxX || endZ <= minZ || endZ >= maxZ) continue;
        const supports = new Map(), clear = new Map(), holes = new Set();
        let valid = true;
        for (let i = 0; i < steps && valid; i++) {
          const tread = { x: x + dx * i, y: base.y + 1 + i, z: z + dz * i };
          for (let y = base.y + 1; y <= tread.y; y++) {
            const p = { x: tread.x, y, z: tread.z }, existing = read(p);
            if (!existing || fixture(existing.name) || (!air(existing) && !fullMaterial(existing.name))) { valid = false; break; }
            supports.set(key(p), { op: 'place', ...p, block: fullMaterial(existing.name) ? existing.name : material });
          }
          for (let dy = 1; dy <= 2 && valid; dy++) {
            const p = { x: tread.x, y: tread.y + dy, z: tread.z }, block = read(p);
            if (!block || fixture(block.name) || (!air(block) && !fullMaterial(block.name))) { valid = false; break; }
            if (p.y === slab.y) holes.add(`${p.x},${p.z}`);
            if (!air(block)) clear.set(key(p), { op: 'clear', ...p, onlyBlocks: [block.name] });
          }
        }
        if (!valid) continue;
        // Preserve existing mixed-material roof blocks and leave the stair opening clear.
        const floor = [];
        for (let fx = minX + 1; fx < maxX; fx++) for (let fz = minZ + 1; fz < maxZ; fz++) {
          if (holes.has(`${fx},${fz}`)) continue;
          const p = { x: fx, y: slab.y, z: fz }, block = read(p);
          if (!block || fixture(block.name) || (!air(block) && !fullMaterial(block.name))) { valid = false; break; }
          floor.push({ op: 'place', ...p, block: fullMaterial(block.name) ? block.name : slabMaterial });
        }
        if (!valid) continue;
        const operations = [...clear.values(), ...supports.values(), ...floor];
        const expanded = expandEditOperations(bot, operations);
        if (expanded.placeTargets.length > maxBlocks) continue;
        const neededMaterials = {};
        for (const p of expanded.placeTargets) {
          if (read(p)?.name !== p.block) neededMaterials[p.block] = (neededMaterials[p.block] || 0) + 1;
        }
        const missingMaterials = {};
        for (const [name, count] of Object.entries(neededMaterials)) {
          if (!isCreative(bot) && (inventory[name] || 0) < count) missingMaterials[name] = count - (inventory[name] || 0);
        }
        const missingCount = Object.values(missingMaterials).reduce((a, b) => a + b, 0);
        const newCount = Object.values(neededMaterials).reduce((a, b) => a + b, 0);
        if (!newCount && !clear.size) { alreadyAccessible = true; continue; }
        const distance = bot.entity?.position?.distanceTo(new Vec3(x, base.y + 1, z)) || 0;
        const score = missingCount * 10000 + clear.size * 10 + newCount + distance * 0.1;
        if (!best || score < best.score) best = { ok: true, score, bounds, baseY: base.y, floorY: slab.y,
          direction, steps, operations, targets: expanded.placeTargets, neededMaterials, missingMaterials,
          clearCount: clear.size, newCount };
      }
    }
  }
  if (alreadyAccessible) return fail('UPPER_FLOOR_ALREADY_ACCESSIBLE', 'This flat upper slab already has stair access. Adding a further storey requires an explicit new floor height; no duplicate staircase was built.');
  if (!best) return fail('UPPER_FLOOR_LAYOUT_UNSUPPORTED', 'No straight interior stair route preserves fixtures and two blocks of headroom. A custom layout is needed.');
  if (Object.keys(best.missingMaterials).length) return fail('MISSING_BUILD_MATERIALS',
    'Materials are missing for the upper floor. No blocks have been removed or placed.',
    { missingMaterials: best.missingMaterials, neededMaterials: best.neededMaterials });
  return best;
}

module.exports = { planUpperFloor };
