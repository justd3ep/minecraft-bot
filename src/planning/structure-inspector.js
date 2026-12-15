'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { checkBlockBreakPermission } = require('../utils/safety');
const { stopPathfinder } = require('../bot/plugins');
const { equipBestToolForBlock } = require('../tools/mining');
const { summarizeInventory } = require('../tools/inventory');
const { isCreative, ensureBuildItem, reachBuildTarget, prepareCreativeBreak, listExposedNeighbors } = require('../bot/creative');
const { clearCreativeTargets } = require('./creative-clear');
const {
  placeWithState,
  placeBlockSafely,
  isHorizontalDirectionalBlock,
  inferDefaultFacing,
  stairSupportBlock,
} = require('../builder/autobuild-policy');

const PASSABLE_REPLACEABLE = new Set([
  'air',
  'cave_air',
  'void_air',
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'snow',
  'dandelion',
  'poppy',
  'blue_orchid',
  'allium',
  'azure_bluet',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'vine',
  'dead_bush',
]);

const TERRAIN_DEBRIS_BLOCKS = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
  'sand',
  'red_sand',
  'gravel',
  'mud',
  'muddy_mangrove_roots',
  'stone',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'deepslate',
  'clay',
  'netherrack',
]);

const PROTECTED_UTILITY_BLOCKS = new Set([
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest',
  'furnace',
  'blast_furnace',
  'smoker',
  'crafting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'enchanting_table',
]);

const STRONG_ARCHITECTURAL_EXACT = new Set([
  'cobblestone',
  'mossy_cobblestone',
  'stone_bricks',
  'mossy_stone_bricks',
  'cracked_stone_bricks',
  'chiseled_stone_bricks',
  'bricks',
  'mud_bricks',
  'deepslate_bricks',
  'deepslate_tiles',
  'cobbled_deepslate',
  'polished_andesite',
  'polished_diorite',
  'polished_granite',
  'polished_deepslate',
  'polished_blackstone_bricks',
  'smooth_stone',
  'glass',
  'glass_pane',
  'tinted_glass',
  'bookshelf',
  'chest',
  'trapped_chest',
  'barrel',
  'furnace',
  'blast_furnace',
  'smoker',
  'crafting_table',
  'torch',
  'wall_torch',
  'lantern',
  'soul_lantern',
  'ladder',
  'scaffolding',
  'iron_bars',
]);

const LEGEND_SYMBOLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789';

function isPassableOrAir(name) {
  return !name || PASSABLE_REPLACEABLE.has(normalizeMinecraftName(name));
}

function isDoorBlock(name) {
  const n = normalizeMinecraftName(name);
  return n.endsWith('_door') || n === 'iron_door';
}

function isBedBlock(name) {
  return normalizeMinecraftName(name).endsWith('_bed');
}

function isLogBlock(name) {
  const n = normalizeMinecraftName(name);
  return (n.endsWith('_log') || n.endsWith('_stem') || n.endsWith('_wood') || n.endsWith('_hyphae'));
}

function isStrongArchitecturalBlock(name) {
  const n = normalizeMinecraftName(name);
  if (!n || isPassableOrAir(n) || TERRAIN_DEBRIS_BLOCKS.has(n)) return false;
  if (STRONG_ARCHITECTURAL_EXACT.has(n)) return true;
  if (
    n.endsWith('_planks') ||
    n.endsWith('_stairs') ||
    n.endsWith('_slab') ||
    n.endsWith('_door') ||
    n.endsWith('_trapdoor') ||
    n.endsWith('_fence') ||
    n.endsWith('_fence_gate') ||
    n.endsWith('_wall') ||
    n.endsWith('_bed') ||
    n.endsWith('_concrete') ||
    n.endsWith('_terracotta') ||
    n.endsWith('_wool') ||
    n.endsWith('_glass') ||
    n.endsWith('_glass_pane') ||
    n.startsWith('stripped_') ||
    n.endsWith('_carpet')
  ) {
    return true;
  }
  return false;
}

function isUtilityOrStationBlock(name) {
  const n = normalizeMinecraftName(name);
  return (
    PROTECTED_UTILITY_BLOCKS.has(n) ||
    isDoorBlock(n) ||
    isBedBlock(n) ||
    n === 'torch' ||
    n === 'wall_torch' ||
    n === 'lantern'
  );
}

function coordKey(x, y, z) {
  return `${x},${y},${z}`;
}

function parseCoordKey(key) {
  const [x, y, z] = key.split(',').map(Number);
  return { x, y, z };
}

/**
 * Automatically locate and cluster the nearest man-made structure around a point,
 * excluding wild isolated trees and natural ground terrain.
 */
function detectStructureBounds(bot, {
  centerX,
  centerY,
  centerZ,
  searchRadius = 14,
  minX: requestedMinX,
  maxX: requestedMaxX,
  minY: requestedMinY,
  maxY: requestedMaxY,
  minZ: requestedMinZ,
  maxZ: requestedMaxZ,
} = {}) {
  if (!bot || !bot.entity) {
    return { ok: false, errorCode: 'BOT_NOT_SPAWNED', error: 'Bot is not spawned.' };
  }

  const pos = bot.entity.position.floored();
  const axisCenter = (center, min, max, fallback) =>
    Number.isFinite(center)
      ? Math.floor(center)
      : Number.isFinite(min) && Number.isFinite(max)
        ? Math.floor((min + max) / 2)
        : Number.isFinite(min)
          ? min
          : Number.isFinite(max)
            ? max
            : fallback;
  const cx = axisCenter(centerX, requestedMinX, requestedMaxX, pos.x);
  const cy = axisCenter(centerY, requestedMinY, requestedMaxY, pos.y);
  const cz = axisCenter(centerZ, requestedMinZ, requestedMaxZ, pos.z);
  const r = Math.max(4, Math.min(24, Math.floor(searchRadius || 14)));
  const minScanY = Math.max(-64, requestedMinY ?? (requestedMaxY !== undefined ? requestedMaxY - 15 : cy - 4));
  const maxScanY = Math.min(319, requestedMaxY ?? (requestedMinY !== undefined ? requestedMinY + 15 : cy + 12));
  const minScanX = requestedMinX ?? cx - r;
  const maxScanX = requestedMaxX ?? cx + r;
  const minScanZ = requestedMinZ ?? cz - r;
  const maxScanZ = requestedMaxZ ?? cz + r;
  if (
    minScanX > maxScanX ||
    minScanZ > maxScanZ ||
    minScanY > maxScanY ||
    maxScanX - minScanX > 48 ||
    maxScanZ - minScanZ > 48 ||
    maxScanY - minScanY > 32
  ) {
    return {
      ok: false,
      errorCode: 'INVALID_STRUCTURE_BOUNDS',
      error: 'Detection bounds are reversed or too large. Provide ordered bounds near the target structure.',
    };
  }

  const strongMap = new Map();
  const logCandidates = [];

  for (let x = minScanX; x <= maxScanX; x++) {
    for (let z = minScanZ; z <= maxScanZ; z++) {
      for (let y = minScanY; y <= maxScanY; y++) {
        const blk = bot.blockAt(new Vec3(x, y, z));
        if (!blk) continue;
        const name = normalizeMinecraftName(blk.name);
        if (isStrongArchitecturalBlock(name)) {
          strongMap.set(coordKey(x, y, z), { x, y, z, name });
        } else if (isLogBlock(name)) {
          logCandidates.push({ x, y, z, name });
        }
      }
    }
  }

  if (strongMap.size === 0) {
    return {
      ok: false,
      errorCode: 'NO_STRUCTURE_FOUND',
      error: `No built structure blocks (planks, cobblestone, doors, chests, bricks, etc.) found within ${r} blocks of (${cx}, ${cy}, ${cz}).`,
    };
  }

  // Include structural logs/pillars directly near strong architectural blocks (within 2 blocks horizontally/vertically),
  // while leaving wild forest trees untouched.
  const archMap = new Map(strongMap);
  let addedLog = true;
  let pass = 0;
  while (addedLog && pass < 4) {
    addedLog = false;
    pass += 1;
    for (const logPos of logCandidates) {
      const k = coordKey(logPos.x, logPos.y, logPos.z);
      if (archMap.has(k)) continue;
      let nearArch = false;
      for (let dx = -2; dx <= 2 && !nearArch; dx++) {
        for (let dy = -1; dy <= 1 && !nearArch; dy++) {
          for (let dz = -2; dz <= 2; dz++) {
            const nk = coordKey(logPos.x + dx, logPos.y + dy, logPos.z + dz);
            const neighbor = archMap.get(nk);
            if (neighbor && (dx * dx + dy * dy + dz * dz) <= 5) {
              nearArch = true;
              break;
            }
          }
        }
      }
      if (nearArch) {
        archMap.set(k, logPos);
        addedLog = true;
      }
    }
  }

  // Cluster connected blocks (allowing <=2 block gap horizontally so creeper/damage holes don't split one house).
  const visited = new Set();
  const clusters = [];

  for (const [startKey, startNode] of archMap.entries()) {
    if (visited.has(startKey)) continue;
    const queue = [startNode];
    visited.add(startKey);
    const cluster = [];

    let minX = startNode.x;
    let maxX = startNode.x;
    let minY = startNode.y;
    let maxY = startNode.y;
    let minZ = startNode.z;
    let maxZ = startNode.z;

    while (queue.length > 0 && cluster.length < 2000) {
      const curr = queue.shift();
      cluster.push(curr);
      if (curr.x < minX) minX = curr.x;
      if (curr.x > maxX) maxX = curr.x;
      if (curr.y < minY) minY = curr.y;
      if (curr.y > maxY) maxY = curr.y;
      if (curr.z < minZ) minZ = curr.z;
      if (curr.z > maxZ) maxZ = curr.z;

      for (let dx = -2; dx <= 2; dx++) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dz = -2; dz <= 2; dz++) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            const nx = curr.x + dx;
            const ny = curr.y + dy;
            const nz = curr.z + dz;
            const nk = coordKey(nx, ny, nz);
            if (visited.has(nk) || !archMap.has(nk)) continue;
            // Keep bounding box focused on one building rather than chaining whole villages
            if (
              Math.max(maxX, nx) - Math.min(minX, nx) > 22 ||
              Math.max(maxZ, nz) - Math.min(minZ, nz) > 22 ||
              Math.max(maxY, ny) - Math.min(minY, ny) > 15
            ) {
              continue;
            }
            visited.add(nk);
            queue.push(archMap.get(nk));
          }
        }
      }
    }

    // Score clusters by structural mass vs distance to requested center
    const centerClusterX = (minX + maxX) / 2;
    const centerClusterY = (minY + maxY) / 2;
    const centerClusterZ = (minZ + maxZ) / 2;
    const dist = Math.hypot(centerClusterX - cx, centerClusterY - cy, centerClusterZ - cz);
    const strongCount = cluster.filter((c) => isStrongArchitecturalBlock(c.name)).length;
    if (strongCount === 0) continue;

    clusters.push({
      cluster,
      strongCount,
      dist,
      score: Math.min(cluster.length, 80) * 1.5 - dist * 2.2,
      bounds: { minX, maxX, minY, maxY, minZ, maxZ },
    });
  }

  if (clusters.length === 0) {
    return {
      ok: false,
      errorCode: 'NO_STRUCTURE_FOUND',
      error: `Found only isolated blocks near (${cx}, ${cy}, ${cz}), no coherent structure cluster.`,
    };
  }

  const mergedClusters = _mergeSameBuildingClusters(clusters, cx, cy, cz);
  mergedClusters.sort((a, b) => b.score - a.score);
  const chosen = _refineOuterSpurs(archMap, mergedClusters[0].bounds);

  return {
    ok: true,
    bounds: chosen,
    clusterCount: mergedClusters.length,
  };
}

/**
 * Reunite wall segments/corners of one damaged building separated by blast/damage craters up to 6 blocks wide.
 */
function _mergeSameBuildingClusters(clusters, cx, cy, cz) {
  const items = clusters.map((c) => ({ ...c, bounds: { ...c.bounds } }));
  let changed = true;
  while (changed && items.length > 1) {
    changed = false;
    outer: for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i].bounds;
        const b = items[j].bounds;
        const gapX = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX) - 1);
        const gapZ = Math.max(0, Math.max(a.minZ - b.maxZ, b.minZ - a.maxZ) - 1);
        const yOverlap = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY) >= 0;
        if (!yOverlap || gapX > 6 || gapZ > 6) continue;

        const mMinX = Math.min(a.minX, b.minX);
        const mMaxX = Math.max(a.maxX, b.maxX);
        const mMinY = Math.min(a.minY, b.minY);
        const mMaxY = Math.max(a.maxY, b.maxY);
        const mMinZ = Math.min(a.minZ, b.minZ);
        const mMaxZ = Math.max(a.maxZ, b.maxZ);
        if (mMaxX - mMinX + 1 > 18 || mMaxZ - mMinZ + 1 > 18 || mMaxY - mMinY + 1 > 14) continue;

        const mergedCluster = [...items[i].cluster, ...items[j].cluster];
        const strongCount = items[i].strongCount + items[j].strongCount;
        const dist = Math.hypot((mMinX + mMaxX) / 2 - cx, (mMinY + mMaxY) / 2 - cy, (mMinZ + mMaxZ) / 2 - cz);
        items[i] = {
          cluster: mergedCluster,
          strongCount,
          dist,
          score: Math.min(mergedCluster.length, 100) * 1.5 - dist * 2.2,
          bounds: { minX: mMinX, maxX: mMaxX, minY: mMinY, maxY: mMaxY, minZ: mMinZ, maxZ: mMaxZ },
        };
        items.splice(j, 1);
        changed = true;
        break outer;
      }
    }
  }
  return items;
}

/**
 * Trim single stray non-frame blocks protruding 1 block outside a genuine wall/door line
 * (e.g. stray cobblestone placed in front of a house doorway).
 */
function _refineOuterSpurs(archMap, rawBounds) {
  const b = { ...rawBounds };
  const countSlice = (axis, val) => {
    let count = 0;
    let hasAnchor = false;
    for (let y = b.minY; y <= b.maxY; y++) {
      if (axis === 'x') {
        for (let z = b.minZ; z <= b.maxZ; z++) {
          const node = archMap.get(coordKey(val, y, z));
          if (node) {
            count += 1;
            if (isDoorBlock(node.name) || isLogBlock(node.name) || isUtilityOrStationBlock(node.name)) {
              hasAnchor = true;
            }
          }
        }
      } else {
        for (let x = b.minX; x <= b.maxX; x++) {
          const node = archMap.get(coordKey(x, y, val));
          if (node) {
            count += 1;
            if (isDoorBlock(node.name) || isLogBlock(node.name) || isUtilityOrStationBlock(node.name)) {
              hasAnchor = true;
            }
          }
        }
      }
    }
    return { count, hasAnchor };
  };

  if (b.maxZ - b.minZ + 1 >= 5) {
    const outerS = countSlice('z', b.maxZ);
    const innerS = countSlice('z', b.maxZ - 1);
    if (outerS.count <= 2 && !outerS.hasAnchor && (innerS.hasAnchor || innerS.count >= 4)) b.maxZ -= 1;

    const outerN = countSlice('z', b.minZ);
    const innerN = countSlice('z', b.minZ + 1);
    if (outerN.count <= 2 && !outerN.hasAnchor && (innerN.hasAnchor || innerN.count >= 4)) b.minZ += 1;
  }
  if (b.maxX - b.minX + 1 >= 5) {
    const outerE = countSlice('x', b.maxX);
    const innerE = countSlice('x', b.maxX - 1);
    if (outerE.count <= 2 && !outerE.hasAnchor && (innerE.hasAnchor || innerE.count >= 4)) b.maxX -= 1;

    const outerW = countSlice('x', b.minX);
    const innerW = countSlice('x', b.minX + 1);
    if (outerW.count <= 2 && !outerW.hasAnchor && (innerW.hasAnchor || innerW.count >= 4)) b.minX += 1;
  }
  return b;
}

/**
 * Normalize explicit or auto-detected bounds into clamped { minX, maxX, minY, maxY, minZ, maxZ }.
 */
function normalizeBounds(bounds) {
  let minX = Math.floor(Math.min(bounds.minX, bounds.maxX));
  let maxX = Math.floor(Math.max(bounds.minX, bounds.maxX));
  let minY = Math.floor(Math.min(bounds.minY, bounds.maxY));
  let maxY = Math.floor(Math.max(bounds.minY, bounds.maxY));
  let minZ = Math.floor(Math.min(bounds.minZ, bounds.maxZ));
  let maxZ = Math.floor(Math.max(bounds.minZ, bounds.maxZ));

  // Clamp oversized regions so tool output remains compact and accurate
  if (maxX - minX + 1 > 24) maxX = minX + 23;
  if (maxZ - minZ + 1 > 24) maxZ = minZ + 23;
  if (maxY - minY + 1 > 16) maxY = minY + 15;

  return {
    minX,
    maxX,
    minY,
    maxY,
    minZ,
    maxZ,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
    length: maxZ - minZ + 1,
  };
}

/**
 * Scan a 3D bounding box layer-by-layer and compute structural completeness, ASCII floorplans,
 * roof coverage, wall gaps, stations, and foreign debris.
 */
function scanStructureRegion(bot, rawBounds, { maxLayers = 10 } = {}) {
  const b = normalizeBounds(rawBounds);
  const archCounts = {};
  const terrainCounts = {};
  const grid = new Map();
  const stationsFound = [];
  let unknownBlockCount = 0;

  for (let y = b.minY; y <= b.maxY; y++) {
    for (let z = b.minZ; z <= b.maxZ; z++) {
      for (let x = b.minX; x <= b.maxX; x++) {
        const blk = bot.blockAt(new Vec3(x, y, z));
        if (!blk) unknownBlockCount += 1;
        const name = blk ? normalizeMinecraftName(blk.name) : 'air';
        grid.set(coordKey(x, y, z), {
          x,
          y,
          z,
          name,
          boundingBox: blk?.boundingBox || 'empty',
        });
        if (isPassableOrAir(name)) continue;
        if (TERRAIN_DEBRIS_BLOCKS.has(name)) {
          terrainCounts[name] = (terrainCounts[name] || 0) + 1;
        } else {
          archCounts[name] = (archCounts[name] || 0) + 1;
          if (isUtilityOrStationBlock(name)) {
            const props = blk?.getProperties?.() || {};
            stationsFound.push({
              name,
              x,
              y,
              z,
              ...(props.facing ? { facing: props.facing } : {}),
              ...(props.type ? { type: props.type } : {}),
            });
          }
        }
      }
    }
  }

  // Assign deterministic ASCII characters ordered by frequency
  const sortedArchNames = Object.entries(archCounts)
    .sort((a, bItem) => bItem[1] - a[1])
    .map(([name]) => name);

  const symbolByBlock = new Map();
  const legend = {
    '.': 'air/open',
    '#': 'terrain_or_dirt_debris',
  };
  sortedArchNames.forEach((name, idx) => {
    const sym = LEGEND_SYMBOLS[idx] || '+';
    symbolByBlock.set(name, sym);
    legend[sym] = name;
  });

  const isBoxWideEnough = b.width >= 3 && b.length >= 3;
  const wallLayerStats = [];
  const missingPerimeterSamples = [];
  const missingSides = { N: 0, S: 0, E: 0, W: 0 };
  let totalMissingPerimeter = 0;
  const interiorOrDoorwayDebris = [];

  // Determine wall bottom Y (lowest Y containing perimeter architectural blocks or doors)
  let wallBottomY = b.minY;
  for (let y = b.minY; y <= b.maxY; y++) {
    let archOnLayer = 0;
    for (let z = b.minZ; z <= b.maxZ; z++) {
      for (let x = b.minX; x <= b.maxX; x++) {
        const cell = grid.get(coordKey(x, y, z));
        if (cell && !isPassableOrAir(cell.name) && !TERRAIN_DEBRIS_BLOCKS.has(cell.name)) {
          archOnLayer += 1;
        }
      }
    }
    if (archOnLayer > 0) {
      wallBottomY = y;
      break;
    }
  }

  // Determine if top layer looks like a roof layer vs missing roof above walls
  const topLayerY = b.maxY;
  const hasSeparateFloor = b.height >= 4 && wallBottomY === b.minY
    ? (() => {
        // Check if minY is a solid floor platform (high interior fill + cobblestone/planks)
        let interiorSolid = 0;
        let interiorTotal = 0;
        for (let z = b.minZ + 1; z <= b.maxZ - 1; z++) {
          for (let x = b.minX + 1; x <= b.maxX - 1; x++) {
            interiorTotal += 1;
            const c = grid.get(coordKey(x, b.minY, z));
            if (c && !isPassableOrAir(c.name) && !TERRAIN_DEBRIS_BLOCKS.has(c.name)) interiorSolid += 1;
          }
        }
        return interiorTotal > 0 && interiorSolid / interiorTotal >= 0.55;
      })()
    : false;

  const firstWallY = hasSeparateFloor ? b.minY + 1 : wallBottomY;
  const wallTopY = Math.max(firstWallY, topLayerY - 1);

  const doorPositions = stationsFound.filter((s) => isDoorBlock(s.name));
  const doorColumns = new Set(doorPositions.map((d) => `${d.x},${d.z}`));

  // Inspect each layer for compact ASCII visualization + perimeter/roof checks
  const layers = [];
  const lowestRelevantY = Math.max(b.minY, firstWallY - 1);
  const layerStepStart = Math.max(lowestRelevantY, b.maxY - Math.max(1, maxLayers) + 1);

  for (let y = b.minY; y <= b.maxY; y++) {
    const rows = [];
    let perimeterTotal = 0;
    let perimeterFilled = 0;
    let totalCells = 0;
    let archSolidCells = 0;

    for (let z = b.minZ; z <= b.maxZ; z++) {
      let rowStr = '';
      for (let x = b.minX; x <= b.maxX; x++) {
        totalCells += 1;
        const cell = grid.get(coordKey(x, y, z));
        const name = cell ? cell.name : 'air';

        let ch = '.';
        if (!isPassableOrAir(name)) {
          if (TERRAIN_DEBRIS_BLOCKS.has(name)) {
            ch = '#';
          } else {
            ch = symbolByBlock.get(name) || '+';
            archSolidCells += 1;
          }
        }
        rowStr += ch;

        const onBorder = x === b.minX || x === b.maxX || z === b.minZ || z === b.maxZ;
        if (onBorder && isBoxWideEnough) {
          perimeterTotal += 1;
          const isValidWallBlock = !isPassableOrAir(name) && !TERRAIN_DEBRIS_BLOCKS.has(name);
          const isDoorColumnOpenHead = doorColumns.has(`${x},${z}`) && y <= firstWallY + 1;
          if (isValidWallBlock || isDoorColumnOpenHead) {
            perimeterFilled += 1;
          } else if (y >= firstWallY && y <= wallTopY) {
            totalMissingPerimeter += 1;
            const sides = [];
            if (z === b.minZ) { sides.push('N'); missingSides.N += 1; }
            if (z === b.maxZ) { sides.push('S'); missingSides.S += 1; }
            if (x === b.minX) { sides.push('W'); missingSides.W += 1; }
            if (x === b.maxX) { sides.push('E'); missingSides.E += 1; }
            if (missingPerimeterSamples.length < 12) {
              missingPerimeterSamples.push(`${x},${y},${z},${sides.join('') || 'edge'}`);
            }
          }
        }

        // Flag natural dirt/grass/stone inside wall levels (floor+1 / floor+2 interior)
        if (!onBorder && isBoxWideEnough && y >= firstWallY && y <= firstWallY + 1 && TERRAIN_DEBRIS_BLOCKS.has(name)) {
          if (interiorOrDoorwayDebris.length < 25) {
            interiorOrDoorwayDebris.push({
              name,
              x,
              y,
              z,
              reason: `Terrain/debris block "${name}" inside house interior`,
            });
          }
        }
      }
      rows.push({ z, cells: rowStr });
    }

    const solidPct = Math.round((archSolidCells / Math.max(1, totalCells)) * 100);
    const perimeterPct = perimeterTotal > 0 ? Math.round((perimeterFilled / perimeterTotal) * 100) : 100;

    let role = 'wall';
    if (y === b.minY && hasSeparateFloor) role = 'floor';
    else if (y === topLayerY && b.height >= 3) role = 'roof_level';
    else if (y === firstWallY) role = 'walls_bottom';

    if (y >= firstWallY && y <= wallTopY) {
      wallLayerStats.push({
        y,
        perimeterPct,
        missingPerimeterCount: Math.max(0, perimeterTotal - perimeterFilled),
      });
    }

    if (y >= layerStepStart) {
      layers.push({
        y,
        role,
        solidPct,
        perimeterPct,
        rows: rows.map((r) => `${r.z}:${r.cells}`),
      });
    }
  }

  // Analyze roof coverage at topLayerY (and check if structure height is too short to have a roof)
  let roofCovered = 0;
  const totalRoofCells = b.width * b.length;
  const missingRoofSamples = [];
  let totalMissingRoof = 0;

  for (let z = b.minZ; z <= b.maxZ; z++) {
    for (let x = b.minX; x <= b.maxX; x++) {
      const cell = grid.get(coordKey(x, topLayerY, z));
      const covered = cell && !isUtilityOrStationBlock(cell.name) &&
        (cell.boundingBox === 'block' || /_(stairs|slab)$/.test(cell.name)) &&
        !isPassableOrAir(cell.name) && !TERRAIN_DEBRIS_BLOCKS.has(cell.name);
      if (covered) {
        roofCovered += 1;
      } else if (isBoxWideEnough) {
        totalMissingRoof += 1;
        if (missingRoofSamples.length < 12) {
          missingRoofSamples.push(`${x},${topLayerY},${z}`);
        }
      }
    }
  }

  const roofCoveragePct = Math.round((roofCovered / Math.max(1, totalRoofCells)) * 100);

  // Check doorway obstructions right outside/beside doors (e.g., stray cobblestone in front of door!)
  for (const door of doorPositions) {
    const checkOffsets = [
      { dx: 1, dz: 0 },
      { dx: -1, dz: 0 },
      { dx: 0, dz: 1 },
      { dx: 0, dz: -1 },
    ];
    for (const off of checkOffsets) {
      for (let dy = 0; dy <= 1; dy++) {
        const px = door.x + off.dx;
        const py = door.y + dy;
        const pz = door.z + off.dz;
        const blk = bot.blockAt(new Vec3(px, py, pz));
        if (!blk) continue;
        const name = normalizeMinecraftName(blk.name);
        // Only flag stray non-matching blocks directly in front/back of doorway perpendicular to wall
        const onSameBorder =
          ((door.z === b.minZ || door.z === b.maxZ) && off.dz === 0) ||
          ((door.x === b.minX || door.x === b.maxX) && off.dx === 0);
        if (onSameBorder) continue;
        if (!isPassableOrAir(name) && !isUtilityOrStationBlock(name) && blk.boundingBox === 'block') {
          if (interiorOrDoorwayDebris.length < 25) {
            interiorOrDoorwayDebris.push({
              name,
              x: px,
              y: py,
              z: pz,
              reason: `Solid block "${name}" directly blocking doorway at (${door.x}, ${door.y}, ${door.z})`,
            });
          }
        }
      }
    }
  }

  // Also flag single-block architectural/cobblestone protrusions or low wall check
  const paletteEntries = Object.entries(archCounts)
    .filter(([name]) => !isUtilityOrStationBlock(name))
    .sort((a, bItem) => bItem[1] - a[1]);
  const dominantWallMaterial = paletteEntries[0]?.[0] || 'oak_planks';
  const accentMaterials = paletteEntries.slice(0, 4).map(([name, count]) => ({ name, count }));

  const issues = [];
  if (unknownBlockCount > 0) issues.push(`${unknownBlockCount} blocks are unloaded; move closer and scan again.`);
  if (!isBoxWideEnough) issues.push('Footprint is too narrow to verify an enclosed house.');
  if (b.height < 3) {
    issues.push(`Structure height is only ${b.height} blocks (needs >= 3-4 blocks for standing room + roof).`);
  }
  if (totalMissingPerimeter > 0) {
    const damagedLayers = wallLayerStats
      .filter((w) => w.missingPerimeterCount > 0)
      .map((w) => `y=${w.y} (${w.perimeterPct}% intact, ${w.missingPerimeterCount} missing)`)
      .join(', ');
    issues.push(`Perimeter walls have ${totalMissingPerimeter} missing gap block(s): ${damagedLayers}.`);
  }
  if (isBoxWideEnough && totalMissingRoof > 0) {
    issues.push(
      `Roof at y=${topLayerY} is only ${roofCoveragePct}% covered (${totalMissingRoof}/${totalRoofCells} blocks open to sky).`
    );
  }
  if (interiorOrDoorwayDebris.length > 0) {
    issues.push(
      `${interiorOrDoorwayDebris.length} debris/obstruction block(s) found inside footprint or blocking doorway.`
    );
  }
  if (isBoxWideEnough && doorPositions.length === 0) {
    issues.push('No door detected in perimeter walls.');
  }
  if (isBoxWideEnough && !stationsFound.some((s) => s.name === 'torch' || s.name === 'wall_torch' || s.name === 'lantern')) {
    issues.push('No torches or lanterns found inside structure (risk of mob spawning).');
  }

  const isIntact =
    issues.filter((msg) => !msg.includes('No torches')).length === 0 &&
    totalMissingPerimeter === 0 &&
    (!isBoxWideEnough || totalMissingRoof === 0) &&
    interiorOrDoorwayDebris.length === 0;

  return {
    ok: true,
    bounds: {
      min: { x: b.minX, y: b.minY, z: b.minZ },
      max: { x: b.maxX, y: b.maxY, z: b.maxZ },
      width: b.width,
      height: b.height,
      length: b.length,
    },
    dominantPalette: {
      primaryMaterial: dominantWallMaterial,
      materials: accentMaterials,
    },
    stationsFound: stationsFound.slice(0, 12),
    damageReport: {
      isIntact,
      overallVerdict: unknownBlockCount > 0 ? 'UNVERIFIED' : isIntact ? 'INTACT' : 'DAMAGED_OR_INCOMPLETE',
      unknownBlockCount,
      assessmentMethod: 'Rectangular enclosure heuristic; confirm bounds, intentional openings, and roof shape before edits.',
      wallBottomY: firstWallY,
      wallTopY,
      wallRangeY: `${firstWallY}..${wallTopY}`,
      totalMissingPerimeter,
      missingWallsBySide: missingSides,
      roofY: topLayerY,
      roofCoveragePct,
      totalMissingRoof,
      debrisCount: interiorOrDoorwayDebris.length,
      issues,
      missingPerimeterCoordinates: missingPerimeterSamples.slice(0, 8).map((sample) => {
        const [x, y, z, side] = sample.split(',');
        return { x: Number(x), y: Number(y), z: Number(z), side };
      }),
      missingRoofCoordinates: missingRoofSamples.slice(0, 8).map((sample) => {
        const [x, y, z] = sample.split(',');
        return { x: Number(x), y: Number(y), z: Number(z) };
      }),
      interiorOrDoorwayDebris: interiorOrDoorwayDebris.slice(0, 12),
    },
    legend,
    layers,
  };
}

/**
 * Compute required placement list and clear targets from high-level edit operations.
 */
function expandEditOperations(bot, operations) {
  const clearMap = new Map();
  const placeMap = new Map();
  const warnings = [];
  const stairFlights = [];
  const reservedStairAir = new Set();
  const reservedStairSolids = new Set();
  const deferredFacingKeys = [];
  let blockedStairCellSkipped = false;

  for (const opSpec of operations || []) {
    const op = normalizeMinecraftName(opSpec.op);
    if (!op) continue;

    if (op === 'clear') {
      const minX = Math.floor(Math.min(opSpec.minX ?? opSpec.x, opSpec.maxX ?? opSpec.minX ?? opSpec.x));
      const maxX = Math.floor(Math.max(opSpec.minX ?? opSpec.x, opSpec.maxX ?? opSpec.minX ?? opSpec.x));
      const minY = Math.floor(Math.min(opSpec.minY ?? opSpec.y, opSpec.maxY ?? opSpec.minY ?? opSpec.y));
      const maxY = Math.floor(Math.max(opSpec.minY ?? opSpec.y, opSpec.maxY ?? opSpec.minY ?? opSpec.y));
      const minZ = Math.floor(Math.min(opSpec.minZ ?? opSpec.z, opSpec.maxZ ?? opSpec.minZ ?? opSpec.z));
      const maxZ = Math.floor(Math.max(opSpec.minZ ?? opSpec.z, opSpec.maxZ ?? opSpec.minZ ?? opSpec.z));

      if (![minX, maxX, minY, maxY, minZ, maxZ].every(Number.isFinite)) {
        warnings.push('Skipped clear op missing valid coordinates.');
        continue;
      }

      const onlySet = Array.isArray(opSpec.onlyBlocks) && opSpec.onlyBlocks.length > 0
        ? new Set(opSpec.onlyBlocks.map(normalizeMinecraftName))
        : null;
      const isPointClear = Number.isInteger(opSpec.x) && opSpec.minX === undefined;

      for (let y = minY; y <= maxY; y++) {
        for (let z = minZ; z <= maxZ; z++) {
          for (let x = minX; x <= maxX; x++) {
            const blk = bot.blockAt(new Vec3(x, y, z));
            if (!blk) continue;
            const name = normalizeMinecraftName(blk.name);
            if (!name || ['air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava'].includes(name)) continue;
            if (!onlySet && !isPointClear && isPassableOrAir(name)) continue;
            if (onlySet && !onlySet.has(name)) continue;
            if (!onlySet && isUtilityOrStationBlock(name)) continue;
            clearMap.set(coordKey(x, y, z), { x, y, z, expectedName: name });
          }
        }
      }
      continue;
    }

    if (op === 'place') {
      const block = normalizeMinecraftName(opSpec.block);
      const x = Math.floor(opSpec.minX ?? opSpec.x);
      const y = Math.floor(opSpec.minY ?? opSpec.y);
      const z = Math.floor(opSpec.minZ ?? opSpec.z);
      if (!block || ![x, y, z].every(Number.isFinite)) {
        warnings.push('Skipped place op missing block or coordinates.');
        continue;
      }
      const key = coordKey(x, y, z);
      const explicitFacing = opSpec.facing ? String(opSpec.facing).toLowerCase() : null;
      const explicitHalf = opSpec.half ? String(opSpec.half).toLowerCase() : null;
      placeMap.set(key, {
        x,
        y,
        z,
        block,
        ...(explicitFacing ? { facing: explicitFacing } : {}),
        ...(explicitHalf ? { half: explicitHalf } : {}),
        replaceExisting: Boolean(opSpec.replaceExisting),
      });
      if (!explicitFacing && isHorizontalDirectionalBlock(block)) {
        deferredFacingKeys.push(key);
      }
      continue;
    }

    if (op === 'stairs') {
      const block = normalizeMinecraftName(opSpec.block);
      const direction = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }[opSpec.direction];
      const { x, y, z, steps } = opSpec;
      if (!block || !direction || ![x, y, z, steps].every(Number.isInteger) || steps < 2 || steps > 16) {
        warnings.push('Skipped stairs op: provide block, x/y/z, 2..16 steps, and direction.');
        continue;
      }
      const isStairBlock = block.endsWith('_stairs');
      const supportBlock = isStairBlock
        ? normalizeMinecraftName(opSpec.supportBlock || stairSupportBlock(block, bot?.registry))
        : block;
      const treads = [];
      for (let i = 0; i < steps; i++) {
        const stepX = x + direction[0] * i;
        const stepZ = z + direction[1] * i;
        for (let rise = 0; rise <= i; rise++) {
          const isTread = rise === i;
          const target = {
            x: stepX,
            y: y + rise,
            z: stepZ,
            block: isTread ? block : supportBlock,
            ...(isTread && isStairBlock ? { facing: opSpec.direction, half: 'bottom' } : {}),
            replaceExisting: Boolean(opSpec.replaceExisting),
          };
          const k = coordKey(target.x, target.y, target.z);
          placeMap.set(k, target);
          reservedStairSolids.add(k);
          reservedStairAir.delete(k);
        }
        const tread = { x: stepX, y: y + i, z: stepZ };
        treads.push(tread);
        for (let dy = 1; dy <= 2; dy++) {
          const headKey = coordKey(tread.x, tread.y + dy, tread.z);
          reservedStairAir.add(headKey);
          const existingPlanned = placeMap.get(headKey);
          if (existingPlanned && existingPlanned._fromSpanFill) {
            placeMap.delete(headKey);
            blockedStairCellSkipped = true;
          }
          const worldBlk = bot?.blockAt?.(new Vec3(tread.x, tread.y + dy, tread.z));
          const worldName = normalizeMinecraftName(worldBlk?.name);
          if (worldBlk && worldBlk.boundingBox === 'block' && !isPassableOrAir(worldName) && !isUtilityOrStationBlock(worldName)) {
            clearMap.set(headKey, { x: tread.x, y: tread.y + dy, z: tread.z, expectedName: worldName });
          }
        }
      }
      stairFlights.push({
        x, y, z, steps, direction: opSpec.direction,
        dx: direction[0], dz: direction[1], block, treads,
      });
      continue;
    }

    const minX = Math.floor(Math.min(opSpec.minX, opSpec.maxX ?? opSpec.minX));
    const maxX = Math.floor(Math.max(opSpec.minX, opSpec.maxX ?? opSpec.minX));
    const minY = Math.floor(Math.min(opSpec.minY ?? opSpec.y, opSpec.maxY ?? opSpec.minY ?? opSpec.y));
    const maxY = Math.floor(Math.max(opSpec.minY ?? opSpec.y, opSpec.maxY ?? opSpec.minY ?? opSpec.y));
    const minZ = Math.floor(Math.min(opSpec.minZ, opSpec.maxZ ?? opSpec.minZ));
    const maxZ = Math.floor(Math.max(opSpec.minZ, opSpec.maxZ ?? opSpec.minZ));
    const block = normalizeMinecraftName(opSpec.block);
    const pillarBlock = opSpec.pillarMaterial ? normalizeMinecraftName(opSpec.pillarMaterial) : block;

    if (!block || ![minX, maxX, minY, maxY, minZ, maxZ].every(Number.isFinite)) {
      warnings.push(`Skipped "${op}" op missing block or valid box coordinates.`);
      continue;
    }

    if ((maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1) > 1500) {
      warnings.push(`Skipped "${op}" op: region exceeds 1500 blocks safety cap.`);
      continue;
    }

    // Track door columns with exact Y coordinates when repairing walls so we never brick over an existing doorway!
    const existingDoorCols = new Map();
    if (op === 'walls') {
      for (let y = minY; y <= maxY; y++) {
        for (let z = minZ; z <= maxZ; z++) {
          for (let x = minX; x <= maxX; x++) {
            const onBorder = x === minX || x === maxX || z === minZ || z === maxZ;
            if (!onBorder) continue;
            const blk = bot.blockAt(new Vec3(x, y, z));
            if (blk && isDoorBlock(blk.name)) {
              const colKey = `${x},${z}`;
              const prevMin = existingDoorCols.get(colKey);
              existingDoorCols.set(colKey, prevMin === undefined ? y : Math.min(prevMin, y));
            }
          }
        }
      }
    }

    for (let y = minY; y <= maxY; y++) {
      for (let z = minZ; z <= maxZ; z++) {
        for (let x = minX; x <= maxX; x++) {
          const cellKey = coordKey(x, y, z);
          if (reservedStairAir.has(cellKey)) {
            blockedStairCellSkipped = true;
            continue;
          }
          if (reservedStairSolids.has(cellKey)) {
            continue;
          }
          if (op === 'walls') {
            const isEdgeX = x === minX || x === maxX;
            const isEdgeZ = z === minZ || z === maxZ;
            if (!isEdgeX && !isEdgeZ) continue;
            // Preserve doorway opening (both lower & upper blocks of the door) if a door already sits in that column
            const doorBaseY = existingDoorCols.get(`${x},${z}`);
            if (doorBaseY !== undefined && y >= doorBaseY && y <= doorBaseY + 1) {
              continue;
            }
            const isCorner = isEdgeX && isEdgeZ;
            placeMap.set(cellKey, {
              x,
              y,
              z,
              block: isCorner ? pillarBlock : block,
              replaceExisting: Boolean(opSpec.replaceExisting),
              _fromSpanFill: true,
            });
          } else {
            // roof, floor, or fill_air
            placeMap.set(cellKey, {
              x,
              y,
              z,
              block,
              replaceExisting:
                op === 'floor' ? Boolean(opSpec.replaceNaturalGround || opSpec.replaceExisting) : Boolean(opSpec.replaceExisting),
              onlyReplaceTerrain: op === 'floor' && Boolean(opSpec.replaceNaturalGround) && !opSpec.replaceExisting,
              _fromSpanFill: true,
            });
          }
        }
      }
    }
  }

  for (const key of deferredFacingKeys) {
    const entry = placeMap.get(key);
    if (!entry || entry.facing) continue;
    const inferred = inferDefaultFacing(bot, new Vec3(entry.x, entry.y, entry.z), entry.block, placeMap);
    if (inferred) entry.facing = inferred;
  }

  const placeTargets = Array.from(placeMap.values()).map(({ _fromSpanFill, ...rest }) => rest);
  if (blockedStairCellSkipped) {
    warnings.push('Preserved stair headroom opening by skipping overlapping floor/roof cells above placed stairs.');
  }

  return {
    clearTargets: Array.from(clearMap.values()),
    placeTargets,
    stairFlights,
    warnings,
  };
}

function previewStructureEdits(bot, operations) {
  const expanded = expandEditOperations(bot, operations);
  const changes = [];
  const unloaded = [];
  for (const target of expanded.clearTargets) {
    const block = bot.blockAt(new Vec3(target.x, target.y, target.z));
    if (!block) unloaded.push({ x: target.x, y: target.y, z: target.z });
    else changes.push({ action: 'clear', x: target.x, y: target.y, z: target.z, before: normalizeMinecraftName(block.name), after: 'air' });
  }
  for (const target of expanded.placeTargets) {
    const block = bot.blockAt(new Vec3(target.x, target.y, target.z));
    if (!block) unloaded.push({ x: target.x, y: target.y, z: target.z });
    else if (normalizeMinecraftName(block.name) !== target.block) {
      changes.push({ action: 'place', x: target.x, y: target.y, z: target.z,
        before: normalizeMinecraftName(block.name), after: target.block });
    }
  }
  return {
    clearCount: expanded.clearTargets.length,
    placeCount: expanded.placeTargets.length,
    changeCount: changes.length,
    changes: changes.slice(0, 64),
    truncated: changes.length > 64,
    unloaded: unloaded.slice(0, 12),
    warnings: expanded.warnings,
  };
}

function findInventoryBlockItem(bot, blockName) {
  const clean = normalizeMinecraftName(blockName);
  return (bot.inventory?.items() || []).find((i) => normalizeMinecraftName(i.name) === clean) || null;
}

function findSolidReference(bot, pos, half = null) {
  const offsets = half === 'top'
    ? [
        new Vec3(0, 1, 0),
        new Vec3(1, 0, 0),
        new Vec3(-1, 0, 0),
        new Vec3(0, 0, 1),
        new Vec3(0, 0, -1),
        new Vec3(0, -1, 0),
      ]
    : [
        new Vec3(0, -1, 0),
        new Vec3(1, 0, 0),
        new Vec3(-1, 0, 0),
        new Vec3(0, 0, 1),
        new Vec3(0, 0, -1),
        new Vec3(0, 1, 0),
      ];
  for (const dir of offsets) {
    const neighbor = bot.blockAt(pos.plus(dir));
    if (neighbor && neighbor.boundingBox === 'block') {
      return { referenceBlock: neighbor, faceVector: dir.scaled(-1) };
    }
  }
  return null;
}

function verifyStairFlightsAccessibility(bot, stairFlights) {
  if (!bot?.blockAt || !Array.isArray(stairFlights) || stairFlights.length === 0) {
    return { checked: false, ok: true, blockedCells: [] };
  }
  const blockedCells = [];
  for (const flight of stairFlights) {
    for (const tread of flight.treads || []) {
      const treadBlk = bot.blockAt(new Vec3(tread.x, tread.y, tread.z));
      if (!treadBlk || isPassableOrAir(normalizeMinecraftName(treadBlk.name))) {
        blockedCells.push({ x: tread.x, y: tread.y, z: tread.z, reason: 'Missing stair step block' });
      }
      for (let dy = 1; dy <= 2; dy++) {
        const abovePos = new Vec3(tread.x, tread.y + dy, tread.z);
        const above = bot.blockAt(abovePos);
        if (above && !isPassableOrAir(normalizeMinecraftName(above.name)) && above.boundingBox === 'block') {
          blockedCells.push({ x: abovePos.x, y: abovePos.y, z: abovePos.z, block: above.name, reason: 'Blocked 2-block stair headroom' });
        }
      }
    }
    const top = flight.treads?.[flight.treads.length - 1];
    if (top) {
      const exitCandidates = [
        [flight.dx, flight.dz],
        [-flight.dz, flight.dx],
        [flight.dz, -flight.dx],
      ];
      const hasOpenExit = exitCandidates.some(([exDx, exDz]) => {
        const adjUpFloor = bot.blockAt(new Vec3(top.x + exDx, top.y + 1, top.z + exDz));
        const hasUpperFloorStep = adjUpFloor && adjUpFloor.boundingBox === 'block' && !isPassableOrAir(normalizeMinecraftName(adjUpFloor.name));
        const landingY = hasUpperFloorStep ? top.y + 1 : top.y;
        const feet = bot.blockAt(new Vec3(top.x + exDx, landingY + 1, top.z + exDz));
        const head = bot.blockAt(new Vec3(top.x + exDx, landingY + 2, top.z + exDz));
        const feetOpen = !feet || isPassableOrAir(normalizeMinecraftName(feet.name)) || feet.boundingBox !== 'block';
        const headOpen = !head || isPassableOrAir(normalizeMinecraftName(head.name)) || head.boundingBox !== 'block';
        return feetOpen && headOpen;
      });
      if (!hasOpenExit) {
        blockedCells.push({
          x: top.x + flight.dx,
          y: top.y + 1,
          z: top.z + flight.dz,
          reason: 'Top stair exit is obstructed by solid blocks',
        });
      }
    }
  }
  return { checked: true, ok: blockedCells.length === 0, blockedCells: blockedCells.slice(0, 8) };
}

/**
 * Execute batch clearing and repair placements safely with edge-connected wave bridging.
 */
async function executeStructureEdits(
  bot,
  { operations, authorizedStructureBreak = false },
  { config, memoryManager, logger, abortSignal } = {}
) {
  const { clearTargets, placeTargets, stairFlights, warnings } = expandEditOperations(bot, operations);
  if (clearTargets.length === 0 && placeTargets.length === 0) {
    return {
      ok: false,
      errorCode: 'NO_VALID_EDITS',
      error: warnings[0] || 'No valid clear or placement operations specified.',
      warnings,
    };
  }

  // Clear operations may remove an existing house. Confirm that all requested
  // replacement materials are available before the first destructive action.
  if (clearTargets.length > 0 && placeTargets.length > 0 && !isCreative(bot)) {
    const available = summarizeInventory(bot).counts;
    const required = {};
    for (const target of placeTargets) {
      const existing = bot.blockAt(new Vec3(target.x, target.y, target.z));
      if (normalizeMinecraftName(existing?.name) !== target.block) {
        required[target.block] = (required[target.block] || 0) + 1;
      }
    }
    const missingMaterials = Object.fromEntries(Object.entries(required)
      .filter(([name, count]) => (available[name] || 0) < count)
      .map(([name, count]) => [name, count - (available[name] || 0)]));
    if (Object.keys(missingMaterials).length > 0) {
      return {
        ok: false,
        errorCode: 'MISSING_BUILD_MATERIALS',
        error: 'Gather replacement blocks before clearing part of the structure.',
        neededMaterials: required,
        missingMaterials,
        clearedCount: 0,
      };
    }
  }

  let clearedCount = 0;
  let clearSkipped = 0;
  const clearFailed = [];
  const changes = [];

  // 1. Sweep creative targets locally; retain per-block history for safe rollback.
  if (isCreative(bot) && clearTargets.length) {
    const sweepTargets = [];
    const before = new Map();
    for (const target of clearTargets) {
      const pos = new Vec3(target.x, target.y, target.z);
      const block = bot.blockAt(pos);
      if (block && ['air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava'].includes(normalizeMinecraftName(block.name))) {
        clearSkipped++;
        continue;
      }
      sweepTargets.push(pos);
      if (block) before.set(pos.toString(), { name: block.name, properties: { ...(block.getProperties?.() || {}) } });
    }
    const sweep = await clearCreativeTargets(bot, sweepTargets, {
      config, memoryManager, logger, abortSignal,
      maxBlocks: Math.max(1, sweepTargets.length),
      authorizedStructureBreak: (block) => authorizedStructureBreak || TERRAIN_DEBRIS_BLOCKS.has(normalizeMinecraftName(block?.name)) || PASSABLE_REPLACEABLE.has(normalizeMinecraftName(block?.name)),
      canBreak: block => isUtilityOrStationBlock(normalizeMinecraftName(block?.name)) && !authorizedStructureBreak
        ? { allowed: false, reason: `Protected station "${block.name}"` } : { allowed: true },
    });
    clearedCount = sweep.clearedCount;
    const failureReasons = new Map((sweep.failedSample || []).map(f => [`${f.x},${f.y},${f.z}`, f.reason]));
    for (const pos of sweepTargets) {
      const old = before.get(pos.toString());
      const current = bot.blockAt(pos);
      if (old && current && ['air', 'cave_air', 'void_air'].includes(normalizeMinecraftName(current.name))) {
        changes.push({ position: { x: pos.x, y: pos.y, z: pos.z }, before: old,
          after: { name: current.name, properties: { ...(current.getProperties?.() || {}) } } });
      } else if (!current || !['air', 'cave_air', 'void_air'].includes(normalizeMinecraftName(current.name))) {
        clearFailed.push({ x: pos.x, y: pos.y, z: pos.z,
          reason: failureReasons.get(`${pos.x},${pos.y},${pos.z}`) || 'Target remains after creative clearing' });
      }
    }
  } else for (const target of clearTargets) {
    if (abortSignal?.aborted) {
      stopPathfinder(bot);
      return { ok: false, errorCode: 'CANCELLED', error: 'Structure edit cancelled.' };
    }
    const pos = new Vec3(target.x, target.y, target.z);
    const blk = bot.blockAt(pos);
    const blkName = normalizeMinecraftName(blk?.name);
    if (!blk || !blkName || ['air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava'].includes(blkName)) {
      clearSkipped += 1;
      continue;
    }
    if (isUtilityOrStationBlock(blkName) && !authorizedStructureBreak) {
      clearFailed.push({ x: target.x, y: target.y, z: target.z, reason: `Protected station "${blkName}"` });
      continue;
    }

    const isNaturalDebris = TERRAIN_DEBRIS_BLOCKS.has(blkName) || PASSABLE_REPLACEABLE.has(blkName);
    const perm = checkBlockBreakPermission(bot, blk, config, memoryManager, {
      authorizedStructureBreak: authorizedStructureBreak || isNaturalDebris,
    });
    if (!perm.allowed) {
      clearFailed.push({ x: target.x, y: target.y, z: target.z, reason: perm.reason });
      continue;
    }

    if (isCreative(bot)) {
      try {
        await reachBuildTarget(bot, pos, { abortSignal, config });
      } catch (err) {
        clearFailed.push({ x: target.x, y: target.y, z: target.z, reason: err.message });
        continue;
      }
    } else if (bot.entity.position.distanceTo(pos) > 4.2) {
      let navTimer = null;
      try {
        await Promise.race([
          bot.pathfinder.goto(new goals.GoalNear(target.x, target.y, target.z, 3)),
          new Promise((_, reject) => {
            navTimer = setTimeout(() => reject(new Error('Nav timed out')), 4500);
          }),
        ]);
      } catch (_err) {
        stopPathfinder(bot);
      } finally {
        if (navTimer) clearTimeout(navTimer);
      }
    }

    try {
      if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', clearedCount };
      const beforeBlock = { name: blk.name, properties: { ...(blk.getProperties?.() || {}) } };
      await equipBestToolForBlock(bot, blk);
      await bot.dig(blk);
      const afterBlk = bot.blockAt(pos);
      if (isCreative(bot) && (!afterBlk || normalizeMinecraftName(afterBlk.name) === blkName)) {
        throw new Error('Server did not confirm creative block removal.');
      }
      changes.push({
        position: { x: pos.x, y: pos.y, z: pos.z },
        before: beforeBlock,
        after: { name: afterBlk?.name || 'air', properties: { ...(afterBlk?.getProperties?.() || {}) } },
      });
      clearedCount += 1;
    } catch (err) {
      clearFailed.push({ x: target.x, y: target.y, z: target.z, reason: err.message });
    }
  }

  // 2. Filter placement queue & compute needed materials upfront
  const pendingPlacements = [];
  let alreadyCorrect = 0;
  let occupiedSkipped = 0;
  const neededCounts = {};

  for (const target of placeTargets) {
    const pos = new Vec3(target.x, target.y, target.z);
    const existing = bot.blockAt(pos);
    const existingName = existing ? normalizeMinecraftName(existing.name) : 'air';

    if (existingName === target.block) {
      alreadyCorrect += 1;
      continue;
    }

    const isAirLike = isPassableOrAir(existingName);
    const canReplace =
      isAirLike ||
      (target.onlyReplaceTerrain && TERRAIN_DEBRIS_BLOCKS.has(existingName)) ||
      (target.replaceExisting && !isUtilityOrStationBlock(existingName));

    if (!canReplace) {
      occupiedSkipped += 1;
      continue;
    }

    pendingPlacements.push({ ...target, needsDigFirst: !isAirLike });
    neededCounts[target.block] = (neededCounts[target.block] || 0) + 1;
  }

  const invCounts = summarizeInventory(bot).counts;
  const missingMaterials = {};
  let anyPlaceable = false;
  for (const [mat, needed] of Object.entries(neededCounts)) {
    const held = invCounts[mat] || 0;
    if (isCreative(bot) && bot.creative?.setInventorySlot && bot.registry?.itemsByName?.[mat]) {
      anyPlaceable = true;
      continue;
    }
    if (held > 0) anyPlaceable = true;
    if (held < needed) {
      missingMaterials[mat] = needed - held;
    }
  }

  if (pendingPlacements.length > 0 && !anyPlaceable) {
    return {
      ok: false,
      errorCode: 'MISSING_BUILD_MATERIALS',
      error: `Missing building materials in inventory to apply repair placements.`,
      clearedCount,
      neededMaterials: neededCounts,
      missingMaterials,
      alreadyCorrect,
    };
  }

  // Group bottom-to-top by Y, then iteratively bridge inward from supported solid neighbors
  pendingPlacements.sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);

  let remaining = [...pendingPlacements];
  let placedCount = 0;
  const placeFailed = [];
  const maxPasses = 8;

  for (let pass = 0; pass < maxPasses && remaining.length > 0; pass++) {
    const nextRemaining = [];
    let progressInPass = false;

    for (const step of remaining) {
      if (abortSignal?.aborted) {
        stopPathfinder(bot);
        return {
          ok: false,
          errorCode: 'CANCELLED',
          error: 'Structure edit cancelled.',
          clearedCount,
          placedCount,
        };
      }

      const targetPos = new Vec3(step.x, step.y, step.z);
      let item;
      try {
        item = await ensureBuildItem(bot, step.block, { abortSignal });
        if (isCreative(bot) && step.needsDigFirst) {
          await reachBuildTarget(bot, targetPos, { abortSignal, config });
        }
      } catch (err) {
        placeFailed.push({ x: step.x, y: step.y, z: step.z, block: step.block, reason: err.message });
        continue;
      }
      if (!item) {
        placeFailed.push({ x: step.x, y: step.y, z: step.z, block: step.block, reason: `Out of ${step.block}` });
        continue;
      }

      if (step.needsDigFirst) {
        const blk = bot.blockAt(targetPos);
        if (blk && !isPassableOrAir(blk.name)) {
          const perm = checkBlockBreakPermission(bot, blk, config, memoryManager, {
            authorizedStructureBreak: authorizedStructureBreak || TERRAIN_DEBRIS_BLOCKS.has(normalizeMinecraftName(blk.name)),
          });
          if (!perm.allowed) {
            placeFailed.push({ x: step.x, y: step.y, z: step.z, block: step.block, reason: perm.reason });
            continue;
          }
          try {
            await equipBestToolForBlock(bot, blk);
            await bot.dig(blk);
            if (isCreative(bot) && (!bot.blockAt(targetPos) || bot.blockAt(targetPos).name === blk.name)) {
              throw new Error('Server did not confirm creative block removal.');
            }
          } catch (digErr) {
            placeFailed.push({ x: step.x, y: step.y, z: step.z, block: step.block, reason: digErr.message });
            continue;
          }
        }
      }

      const ref = findSolidReference(bot, targetPos, step.half);
      if (!ref) {
        nextRemaining.push(step);
        continue;
      }

      const dist = bot.entity.position.distanceTo(targetPos);
      if (isCreative(bot)) {
        try {
          await reachBuildTarget(bot, targetPos, { ...ref, abortSignal, config });
        } catch (err) {
          placeFailed.push({ x: step.x, y: step.y, z: step.z, block: step.block, reason: err.message });
          continue;
        }
      } else if (dist > 4.2 || dist < 1.3) {
        let navTimer = null;
        try {
          await Promise.race([
            bot.pathfinder.goto(new goals.GoalNear(step.x, step.y, step.z, 3)),
            new Promise((_, reject) => {
              navTimer = setTimeout(() => reject(new Error('Nav timed out')), 4500);
            }),
          ]);
        } catch (_err) {
          stopPathfinder(bot);
        } finally {
          if (navTimer) clearTimeout(navTimer);
        }
      }

      const botFeet = bot.entity.position.floored();
      if (!isCreative(bot) && botFeet.x === step.x && (botFeet.y === step.y || botFeet.y + 1 === step.y) && botFeet.z === step.z) {
        let outTimer = null;
        try {
          await Promise.race([
            bot.pathfinder.goto(new goals.GoalNear(step.x + 2, step.y, step.z + 2, 1)),
            new Promise((_, reject) => {
              outTimer = setTimeout(() => reject(new Error('Step-out timed out')), 3000);
            }),
          ]);
        } catch (_err) {
          stopPathfinder(bot);
        } finally {
          if (outTimer) clearTimeout(outTimer);
        }
      }

      try {
        if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', clearedCount, placedCount };
        const existingBefore = bot.blockAt(targetPos);
        const beforeSnap = existingBefore ? { name: existingBefore.name, properties: { ...(existingBefore.getProperties?.() || {}) } } : { name: 'air', properties: {} };
        await bot.equip(item, 'hand');
        const effectiveFacing = step.facing || (isHorizontalDirectionalBlock(step.block) ? inferDefaultFacing(bot, targetPos, step.block) : null);
        const effectiveHalf = step.half || null;
        if (effectiveFacing || effectiveHalf) {
          await placeWithState(
            bot,
            ref.referenceBlock,
            ref.faceVector,
            step,
            { ...(effectiveFacing ? { facing: effectiveFacing } : {}), ...(effectiveHalf ? { half: effectiveHalf } : {}) },
            { abortSignal }
          );
        } else {
          await placeBlockSafely(bot, ref.referenceBlock, ref.faceVector);
        }
        const actual = bot.blockAt(targetPos);
        const actualProps = actual?.getProperties?.() || {};
        const facingMismatch = effectiveFacing && step.facing && actualProps.facing && String(actualProps.facing) !== String(step.facing);
        if (!actual || normalizeMinecraftName(actual.name) !== normalizeMinecraftName(step.block) || facingMismatch) {
          placeFailed.push({
            x: step.x, y: step.y, z: step.z, block: step.block,
            reason: facingMismatch
              ? `Placed ${step.block} facing ${actualProps.facing}, expected ${step.facing}.`
              : 'Placement was not verified in the world.',
          });
          continue;
        }
        changes.push({
          position: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
          before: beforeSnap,
          after: { name: actual.name, properties: { ...(actual.getProperties?.() || {}) } },
        });
        placedCount += 1;
        progressInPass = true;
      } catch (placeErr) {
        placeFailed.push({ x: step.x, y: step.y, z: step.z, block: step.block, reason: placeErr.message });
      }
    }

    remaining = nextRemaining;
    if (!progressInPass) break;
  }

  for (const unattached of remaining) {
    placeFailed.push({
      x: unattached.x,
      y: unattached.y,
      z: unattached.z,
      block: unattached.block,
      reason: 'No adjacent solid reference block available',
    });
  }

  if (changes.length > 0 && memoryManager) {
    memoryManager.recordBuildEditHistory?.({
      dimension: bot.game?.dimension || 'overworld',
      description: `Edited structure (cleared=${clearedCount}, placed=${placedCount})`,
      changes,
    });
  }

  if (logger && (placedCount > 0 || clearedCount > 0)) {
    logger.info(`Structure edits complete: cleared=${clearedCount}, placed=${placedCount}, failed=${placeFailed.length + clearFailed.length}`);
  }

  const stairVerification = (placeFailed.length === 0 && clearFailed.length === 0)
    ? verifyStairFlightsAccessibility(bot, stairFlights)
    : { checked: false, ok: false, blockedCells: [] };

  const editOk = placeFailed.length === 0 && clearFailed.length === 0 && stairVerification.ok;
  return {
    ok: editOk,
    ...((placeFailed.length || clearFailed.length)
      ? { errorCode: 'STRUCTURE_EDIT_INCOMPLETE' }
      : !stairVerification.ok
        ? {
            errorCode: 'STAIR_HEADROOM_BLOCKED',
            error: `Placed stairs cannot be climbed cleanly: ${stairVerification.blockedCells.map((c) => `${c.reason} at (${c.x},${c.y},${c.z})`).join('; ')}`,
          }
        : {}),
    clearedCount,
    clearSkipped,
    placedCount,
    alreadyCorrect,
    occupiedSkipped,
    changeCount: changes.length,
    failedCount: clearFailed.length + placeFailed.length,
    missingMaterials,
    failedSample: [...clearFailed, ...placeFailed].slice(0, 6),
    ...(stairVerification.checked ? { stairVerification } : {}),
    warnings,
  };
}

function computeSavedBlueprintRepairDiff(bot, savedStructure) {
  if (!bot || !savedStructure?.origin || !Array.isArray(savedStructure.blocks)) return null;
  const origin = savedStructure.origin;
  const missingBlocks = [];
  const mismatchedBlocks = [];
  let matchingBlocks = 0;

  for (const step of savedStructure.blocks) {
    const x = origin.x + step.dx;
    const y = origin.y + step.dy;
    const z = origin.z + step.dz;
    const live = bot.blockAt(new Vec3(x, y, z));
    if (!live) continue;
    const liveName = normalizeMinecraftName(live.name);
    if (liveName === normalizeMinecraftName(step.block)) {
      matchingBlocks += 1;
    } else if (isPassableOrAir(liveName)) {
      missingBlocks.push({ op: 'place', x, y, z, block: step.block });
    } else {
      mismatchedBlocks.push({ x, y, z, current: liveName, expected: step.block });
    }
  }

  return {
    blueprintName: savedStructure.blueprintName,
    origin,
    totalSavedBlocks: savedStructure.blocks.length,
    matchingBlocks,
    missingCount: missingBlocks.length,
    mismatchedCount: mismatchedBlocks.length,
    confidence: savedStructure.blocks.length > 0
      ? Number((matchingBlocks / savedStructure.blocks.length).toFixed(2))
      : 0,
    exactOperations: missingBlocks.slice(0, 100),
    mismatchedSample: mismatchedBlocks.slice(0, 15),
  };
}

module.exports = {
  expandEditOperations,
  previewStructureEdits,
  computeSavedBlueprintRepairDiff,
  detectStructureBounds,
  scanStructureRegion,
  executeStructureEdits,
  isStrongArchitecturalBlock,
  TERRAIN_DEBRIS_BLOCKS,
};
