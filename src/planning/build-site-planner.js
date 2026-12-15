'use strict';

const { Vec3 } = require('vec3');

const AIR = new Set(['air', 'cave_air', 'void_air']);
const HAZARDS = new Set(['water', 'flowing_water', 'lava', 'flowing_lava', 'fire', 'soul_fire', 'powder_snow', 'cactus', 'magma_block']);
const GROUND = new Set(['grass_block', 'dirt', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'stone', 'deepslate', 'tuff', 'calcite',
  'granite', 'diorite', 'andesite', 'sand', 'red_sand', 'sandstone', 'red_sandstone', 'gravel', 'clay', 'mud', 'packed_mud',
  'snow_block', 'ice', 'packed_ice', 'blue_ice', 'netherrack', 'end_stone', 'basalt', 'blackstone', 'soul_sand', 'soul_soil', 'moss_block']);
const vegetation = name => /(?:_leaves|_log|_wood|_stem|_hyphae)$/.test(name) || ['mangrove_roots', 'azalea', 'flowering_azalea'].includes(name);
const ground = name => GROUND.has(name) || /(?:^|_)ore$/.test(name) || (!name.includes('glazed') && /(?:^|_)terracotta$/.test(name));
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function summedArea(values, width, length) {
  const stride = width + 1, sum = new Float64Array(stride * (length + 1));
  for (let z = 0; z < length; z++) {
    let row = 0;
    for (let x = 0; x < width; x++) { row += values[z * width + x]; sum[(z + 1) * stride + x + 1] = sum[z * stride + x + 1] + row; }
  }
  return (x, z, w, l) => sum[(z + l) * stride + x + w] - sum[z * stride + x + w] - sum[(z + l) * stride + x] + sum[z * stride + x];
}

/** Read-only terrain survey. Every candidate origin is considered at one-block
 * resolution, with summed-area tables so large plots do not rescan each window.
 */
async function findBuildSites(bot, { width, length, height, centerX, centerY, centerZ, radius = 48, memoryManager, abortSignal }) {
  const minY = bot.game?.minY ?? -64, worldHeight = bot.game?.height ?? 384, maxY = minY + worldHeight - 1;
  const cx = centerX, cz = centerZ, dimension = bot.game?.dimension || 'overworld';
  const minX = cx - radius - Math.floor(width / 2), minZ = cz - radius - Math.floor(length / 2);
  const sizeX = radius * 2 + width, sizeZ = radius * 2 + length;
  const columns = Array(sizeX * sizeZ), ys = new Float64Array(columns.length), squares = new Float64Array(columns.length);
  const invalid = new Uint8Array(columns.length), plants = new Uint16Array(columns.length);
  let unloadedColumns = 0, surveyedColumns = 0;
  const cancelled = () => abortSignal?.aborted || (bot.game?.dimension || 'overworld') !== dimension;
  for (let z = 0; z < sizeZ; z++) {
    if (cancelled()) return { ok: false, errorCode: 'CANCELLED', error: 'Terrain survey cancelled or dimension changed.' };
    for (let x = 0; x < sizeX; x++) {
      const wx = minX + x, wz = minZ + z, index = z * sizeX + x;
      // Read loaded chunk block types directly when available; constructing a
      // prismarine Block for every air cell in the sky is unnecessarily costly.
      const chunk = bot.world?.getColumnAt?.(new Vec3(wx, 0, wz));
      const fast = chunk && typeof chunk.getBlockType === 'function' && bot.registry?.blocks;
      const p = new Vec3(fast ? wx & 15 : wx, maxY, fast ? wz & 15 : wz);
      const col = { surfaceY: null, unknown: false, unsafe: false, vegetation: [] };
      if (bot.world?.getColumnAt && !chunk) col.unknown = true;
      else for (let y = maxY; y >= minY; y--) {
        p.y = y;
        const block = fast ? bot.registry.blocks[chunk.getBlockType(p)] : bot.blockAt(p);
        if (!block) { col.unknown = true; break; }
        const name = block.name;
        if (AIR.has(name)) continue;
        if (HAZARDS.has(name)) { col.unsafe = true; break; }
        if (vegetation(name)) { col.vegetation.push(y); continue; }
        if (ground(name) && block.boundingBox !== 'empty') { col.surfaceY = y; break; }
        // Thin plants/flowers/snow are cheap removable ground cover. Other
        // non-natural blocks indicate an existing structure; do not build over it.
        if (block.boundingBox !== 'empty') { col.unsafe = true; break; }
      }
      if (col.unknown) unloadedColumns++;
      if (col.surfaceY !== null && !col.unknown && !col.unsafe) {
        if (col.surfaceY + height > maxY) col.unsafe = true;
        for (let y = col.surfaceY; !col.unsafe && memoryManager && y <= col.surfaceY + height; y++) {
          if (memoryManager.isProtectedPosition(new Vec3(wx, y, wz), dimension).protected) col.unsafe = true;
        }
      }
      columns[index] = col; surveyedColumns++;
      invalid[index] = col.unknown || col.unsafe || col.surfaceY === null ? 1 : 0;
      ys[index] = col.surfaceY ?? 0; squares[index] = ys[index] ** 2;
      plants[index] = col.vegetation.filter(y => y > col.surfaceY && y <= col.surfaceY + height).length;
    }
    if (z % 8 === 7) await nextTurn();
  }
  const badSum = summedArea(invalid, sizeX, sizeZ), ySum = summedArea(ys, sizeX, sizeZ);
  const squareSum = summedArea(squares, sizeX, sizeZ), plantSum = summedArea(plants, sizeX, sizeZ);
  const area = width * length, candidates = [];
  for (let z = 0; z <= radius * 2; z++) for (let x = 0; x <= radius * 2; x++) {
    if (badSum(x, z, width, length)) continue;
    const sum = ySum(x, z, width, length), sq = squareSum(x, z, width, length);
    const flat = sq * area === sum * sum, variance = Math.max(0, sq / area - (sum / area) ** 2);
    const distance = Math.hypot(minX + x + width / 2 - cx, minZ + z + length / 2 - cz);
    candidates.push({ x, z, flat, variance, plants: plantSum(x, z, width, length), distance,
      estimate: Math.sqrt(variance) * area * 12 + plantSum(x, z, width, length) });
  }
  candidates.sort((a, b) => Number(b.flat) - Number(a.flat) || a.estimate - b.estimate || a.distance - b.distance);
  const sites = [];
  for (const candidate of candidates.slice(0, 64)) {
    if (cancelled()) return { ok: false, errorCode: 'CANCELLED', error: 'Terrain survey cancelled or dimension changed.' };
    const heights = [];
    for (let z = 0; z < length; z++) for (let x = 0; x < width; x++) heights.push(columns[(candidate.z + z) * sizeX + candidate.x + x].surfaceY);
    heights.sort((a, b) => a - b);
    // A low quantile prefers a small amount of cutting over large floating foundations.
    const groundY = heights[Math.floor((heights.length - 1) / 3)], originY = groundY + 1;
    let cut = 0, fill = 0, blocked = false;
    for (const y of heights) { cut += Math.max(0, y - groundY); fill += Math.max(0, groundY - y); }
    const originX = minX + candidate.x, originZ = minZ + candidate.z;
    // Check the full final build volume for protection, including upper floors;
    // sparse corner sampling can miss a narrow protected strip or chest.
    if (memoryManager) for (let z = 0; z < length && !blocked; z++) for (let x = 0; x < width && !blocked; x++) {
      for (let y = originY; y < originY + height; y++) if (memoryManager.isProtectedPosition(new Vec3(originX + x, y, originZ + z), dimension).protected) { blocked = true; break; }
    }
    if (blocked) continue;
    sites.push({ originX, originY, originZ, airBelowCount: fill, terrainBumpBlocks: cut,
      cutBlocks: cut, fillBlocks: fill, vegetationBlocks: candidate.plants,
      estimatedPreparationBlocks: cut + fill + candidate.plants,
      elevationRange: heights.at(-1) - heights[0], distanceFromCenter: Math.round(candidate.distance * 10) / 10,
      flatEnoughDirect: cut === 0 && fill === 0, requiresTerraforming: cut > 0 || fill > 0,
      score: cut * 4 + fill * 8 + candidate.plants + candidate.distance * 0.01 });
  }
  sites.sort((a, b) => Number(a.requiresTerraforming) - Number(b.requiresTerraforming) || a.score - b.score);
  return { ok: true, sites, survey: { surveyedColumns, unloadedColumns, candidateCount: candidates.length,
    heightRange: { minY, maxY }, center: { x: cx, y: centerY, z: cz }, radius, resolution: 1 } };
}

module.exports = { findBuildSites };
