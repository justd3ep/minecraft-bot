'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { UNBREAKABLE_OR_HAZARD_BLOCKS, checkBlockBreakPermission } = require('../utils/safety');
const { stopPathfinder } = require('../bot/plugins');
const { gotoWithGuard } = require('../bot/navigation-guard');
const { rememberNavigationFailure } = require('../bot/navigation-failures');
const {
  isCreative,
  ensureBuildItem,
  prepareCreativeBreak,
  clearBody,
  flyTo,
  flyNear,
  reachBuildTarget,
  throttleCreativeAction,
} = require('../bot/creative');
const {
  placeWithState,
  isInteractiveBlock,
  clickWithinReach,
} = require('../builder/autobuild-policy');
const { matchesBlock } = require('../builder/schematic-library');
const { blockStateToSurvivalItem } = require('../builder/skill-adapter');

const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);
const LIQUID_NAMES = new Set(['water', 'flowing_water', 'lava', 'flowing_lava']);
const HAZARD_NAMES = new Set([
  ...LIQUID_NAMES,
  'fire',
  'soul_fire',
  'cactus',
  'sweet_berry_bush',
  'magma_block',
  'powder_snow',
  'wither_rose',
]);
const GRAVITY_NAMES = new Set(['sand', 'red_sand', 'gravel', 'dragon_egg', 'anvil', 'chipped_anvil', 'damaged_anvil']);

const PROTECTED_FIXTURE_EXACT = new Set([
  'chest',
  'trapped_chest',
  'ender_chest',
  'barrel',
  'furnace',
  'blast_furnace',
  'smoker',
  'crafting_table',
  'enchanting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'beacon',
  'spawner',
  'trial_spawner',
  'vault',
  'respawn_anchor',
  'jukebox',
  'lectern',
  'stonecutter',
  'loom',
  'smithing_table',
  'cartography_table',
  'grindstone',
  'crafter',
  'shulker_box',
  'lantern',
  'soul_lantern',
  'copper_lantern',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'redstone_torch',
  'redstone_wall_torch',
  'flower_pot',
  'bell',
  'brewing_stand',
  'cauldron',
  'hopper',
  'dispenser',
  'dropper',
  'observer',
]);

const CARDINAL_STEPS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

function coordKey(p) {
  return `${p.x},${p.y},${p.z}`;
}

function getBlockProps(block) {
  if (!block) return {};
  return block.getProperties?.() || block._properties || {};
}

function isOpenableEntryBlock(block) {
  if (!block) return false;
  const name = normalizeMinecraftName(block.name);
  if (!name || name.includes('iron')) return false;
  return name.endsWith('_door') || name.endsWith('_fence_gate') || name.endsWith('_trapdoor') || name === 'door';
}

function isBlockOpen(block) {
  const props = getBlockProps(block);
  if (props.open === true || props.open === 'true') return true;
  if (props.open === false || props.open === 'false') return false;
  return block?.boundingBox === 'empty';
}

function isPassableBlock(block, { treatOpenDoorPassable = true } = {}) {
  if (!block) return false;
  const name = normalizeMinecraftName(block.name);
  if (!name || AIR_NAMES.has(name)) return true;
  if (HAZARD_NAMES.has(name)) return false;
  if (treatOpenDoorPassable && isOpenableEntryBlock(block) && isBlockOpen(block)) return true;
  return block.boundingBox === 'empty';
}

function isStandableFloor(block) {
  if (!block) return false;
  const name = normalizeMinecraftName(block.name);
  if (!name || AIR_NAMES.has(name) || HAZARD_NAMES.has(name)) return false;
  return block.boundingBox === 'block' || /_(?:slab|stairs|carpet)$/.test(name);
}

function isSafeUtilityOrFixture(name) {
  if (!name) return false;
  if (PROTECTED_FIXTURE_EXACT.has(name)) return true;
  return (
    name.startsWith('potted_') ||
    name.endsWith('_shulker_box') ||
    name.endsWith('_bed') ||
    name.endsWith('_door') ||
    name.endsWith('_sign') ||
    name.endsWith('_hanging_sign') ||
    name.endsWith('_banner') ||
    name.endsWith('_cauldron')
  );
}

function isFragileNoDropBlock(name) {
  return (
    name === 'glass' ||
    name === 'tinted_glass' ||
    name.endsWith('_stained_glass') ||
    name === 'glass_pane' ||
    name.endsWith('_stained_glass_pane') ||
    name === 'ice' ||
    name === 'packed_ice' ||
    name === 'blue_ice' ||
    name === 'glowstone' ||
    name === 'sea_lantern' ||
    name === 'bookshelf' ||
    name === 'chiseled_bookshelf' ||
    name === 'amethyst_cluster'
  );
}

function isHazardAdjacent(bot, pos) {
  for (const [dx, dy, dz] of [
    [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0],
  ]) {
    const n = bot.blockAt?.(pos.offset(dx, dy, dz));
    if (!n) continue;
    const clean = normalizeMinecraftName(n.name);
    if (LIQUID_NAMES.has(clean)) return true;
    if (dy === 1 && (GRAVITY_NAMES.has(clean) || clean.endsWith('_concrete_powder'))) return true;
  }
  return false;
}

function isSafeEscapeBlock(bot, block, { config = null, memoryManager = null, creative = false, requireRestorableProtected = true } = {}) {
  if (!block || !block.position) return { ok: false, reason: 'missing block' };
  const name = normalizeMinecraftName(block.name);
  if (!name || AIR_NAMES.has(name)) return { ok: true, air: true };
  if (UNBREAKABLE_OR_HAZARD_BLOCKS.has(name) || HAZARD_NAMES.has(name)) {
    return { ok: false, reason: `hazard or unbreakable ${name}` };
  }
  if (block.diggable === false) return { ok: false, reason: `${name} not diggable` };
  if (isSafeUtilityOrFixture(name)) return { ok: false, reason: `protected fixture ${name}` };
  if (isHazardAdjacent(bot, block.position)) return { ok: false, reason: `adjacent liquid/falling block at ${name}` };
  if (config?.safety?.allowBlockBreaking === false) {
    return { ok: false, reason: 'ALLOW_BLOCK_BREAKING=false' };
  }

  if (!creative) {
    if (typeof block.canHarvest === 'function' && !block.canHarvest(bot.heldItem?.type ?? null)) {
      const items = bot.inventory?.items?.() || [];
      const anyHarvestable = items.some((it) => block.canHarvest(it.type));
      if (!anyHarvestable && block.digTime?.(null) === Infinity) {
        return { ok: false, reason: `cannot harvest ${name} in survival` };
      }
    }
    const check = checkBlockBreakPermission(bot, block, config || { safety: { allowBlockBreaking: true } }, memoryManager, {
      authorizedStructureBreak: Boolean(requireRestorableProtected),
    });
    if (!check.allowed) return { ok: false, reason: check.reason };
    const prot = memoryManager?.isProtectedPosition?.(block.position, bot.game?.dimension || 'overworld');
    if (prot?.protected && !config?.safety?.allowPlayerStructureBreaking && isFragileNoDropBlock(name)) {
      return { ok: false, reason: `fragile protected block ${name} cannot drop safely for restore` };
    }
  } else {
    const check = checkBlockBreakPermission(bot, block, config || { safety: { allowBlockBreaking: true } }, memoryManager, {
      authorizedStructureBreak: true,
    });
    if (!check.allowed) return { ok: false, reason: check.reason };
  }

  return { ok: true, air: false, name };
}

function hasOpenSkyColumn(bot, pos, heightCheck = 24) {
  const maxY = (bot.game?.minY ?? -64) + (bot.game?.height ?? 384) - 1;
  const topY = Math.min(maxY, pos.y + heightCheck);
  for (let y = pos.y + 1; y <= topY; y++) {
    const blk = bot.blockAt?.(new Vec3(pos.x, y, pos.z));
    if (!blk || !isPassableBlock(blk, { treatOpenDoorPassable: false })) return false;
  }
  return true;
}

function isBodyCellClear(bot, pos, { creative = false } = {}) {
  const foot = bot.blockAt?.(pos);
  const head = bot.blockAt?.(pos.offset(0, 1, 0));
  if (!isPassableBlock(foot) || !isPassableBlock(head)) return false;
  if (creative && typeof clearBody === 'function') {
    const probe = pos.offset(0.5, 0, 0.5);
    const closedDoorAtFoot = isOpenableEntryBlock(foot) && isBlockOpen(foot);
    const closedDoorAtHead = isOpenableEntryBlock(head) && isBlockOpen(head);
    if (!closedDoorAtFoot && !closedDoorAtHead && !clearBody(bot, probe)) {
      return false;
    }
  }
  return true;
}

function findSurvivalLanding(bot, x, baseY, z, maxDrop = 3) {
  for (const dy of [0, -1, 1, -2, -3]) {
    if (dy < -maxDrop) continue;
    const p = new Vec3(x, baseY + dy, z);
    const foot = bot.blockAt?.(p);
    const head = bot.blockAt?.(p.offset(0, 1, 0));
    const below = bot.blockAt?.(p.offset(0, -1, 0));
    if (!isPassableBlock(foot) || !isPassableBlock(head)) continue;
    if (dy === 1) {
      const topClear = bot.blockAt?.(p.offset(0, 1, 0));
      if (!isPassableBlock(topClear)) continue;
    }
    if (isStandableFloor(below)) return p;
  }
  return null;
}

function findDropLandingY(bot, x, y, z, maxDrop = 3) {
  for (let dy = 0; dy >= -maxDrop; dy--) {
    const p = new Vec3(x, y + dy, z);
    const foot = bot.blockAt?.(p);
    const head = bot.blockAt?.(p.offset(0, 1, 0));
    const below = bot.blockAt?.(p.offset(0, -1, 0));
    if (!isPassableBlock(foot) || !isPassableBlock(head)) continue;
    if (isStandableFloor(below)) return p;
  }
  return null;
}

function collectSeedCells(bot, origin, creative) {
  const seeds = [origin];
  if (isBodyCellClear(bot, origin, { creative })) return seeds;
  for (const [dx, dy, dz] of [
    [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0],
  ]) {
    const adj = origin.offset(dx, dy, dz);
    if (isBodyCellClear(bot, adj, { creative })) seeds.push(adj);
  }
  return seeds;
}

/**
 * Flood-fill from the bot's current position to determine if it is sealed inside
 * an enclosed room/building without an open path to outside air or the horizon.
 */
function analyzeEnclosure(bot, { radius = 16, maxCells = 2400, maxUp = 8, maxDown = 5, target = null } = {}) {
  if (!bot?.entity?.position || typeof bot.blockAt !== 'function') {
    return { enclosed: false, reachedHorizon: false, openSkyExit: null, closedDoors: [], visited: new Map(), start: null };
  }

  const creative = isCreative(bot);
  const start = bot.entity.position.floored();
  const targetFloored = target ? new Vec3(Math.floor(target.x), Math.floor(target.y), Math.floor(target.z)) : null;

  const visited = new Map();
  const queue = [];
  const closedDoors = new Map();
  let reachedHorizon = false;
  let reachedTarget = false;
  let openSkyExit = null;

  const seeds = collectSeedCells(bot, start, creative);
  for (const s of seeds) {
    const k = coordKey(s);
    if (!visited.has(k)) {
      visited.set(k, s);
      queue.push(s);
    }
  }

  const recordClosedDoorsAround = (p) => {
    for (const [dx, dy, dz] of [
      [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
      [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1],
      [0, 1, 0], [0, 2, 0], [0, -1, 0],
    ]) {
      const dPos = p.offset(dx, dy, dz);
      const blk = bot.blockAt?.(dPos);
      if (!isOpenableEntryBlock(blk) || isBlockOpen(blk)) continue;
      // Normalize door coordinates to lower half when bottom+top share same block type
      const below = normalizeMinecraftName(blk.name).endsWith('_door') ? bot.blockAt?.(dPos.offset(0, -1, 0)) : null;
      const basePos = below && normalizeMinecraftName(below.name) === normalizeMinecraftName(blk.name) ? dPos.offset(0, -1, 0) : dPos;
      const dk = coordKey(basePos);
      if (closedDoors.has(dk)) continue;
      const baseBlk = basePos.equals(dPos) ? blk : below;
      const isTrapdoor = normalizeMinecraftName(baseBlk.name).endsWith('_trapdoor');
      let farPos = null;
      if (isTrapdoor) {
        const up = p.y >= basePos.y ? basePos.offset(0, -1, 0) : basePos.offset(0, 1, 0);
        if (isPassableBlock(bot.blockAt?.(up))) farPos = up;
      } else {
        const horiz = new Vec3(Math.sign(basePos.x - p.x), 0, Math.sign(basePos.z - p.z));
        if (horiz.x !== 0 && horiz.z !== 0) horiz.z = 0;
        const candidateOut = basePos.plus(horiz);
        const foot = bot.blockAt?.(candidateOut);
        const head = bot.blockAt?.(candidateOut.offset(0, 1, 0));
        if (isPassableBlock(foot) && isPassableBlock(head)) farPos = candidateOut;
      }
      closedDoors.set(dk, {
        doorPos: basePos,
        blockName: normalizeMinecraftName(baseBlk.name),
        insideStandPos: p,
        outsidePos: farPos,
        distance: p.distanceTo(start),
        targetDistance: targetFloored ? basePos.distanceTo(targetFloored) : p.distanceTo(start),
      });
    }
  };

  for (let head = 0; head < queue.length && visited.size < maxCells; head++) {
    const p = queue[head];
    recordClosedDoorsAround(p);

    if (targetFloored && p.distanceTo(targetFloored) <= 1.8) {
      reachedTarget = true;
    }
    if (Math.abs(p.x - start.x) >= radius || Math.abs(p.z - start.z) >= radius) {
      reachedHorizon = true;
      if (!creative || openSkyExit) break;
    }
    if (creative && !openSkyExit && hasOpenSkyColumn(bot, p, 24)) {
      openSkyExit = p;
      break;
    }

    if (creative) {
      for (const [dx, dy, dz] of [
        [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0],
      ]) {
        const np = p.offset(dx, dy, dz);
        if (Math.abs(np.x - start.x) > radius || Math.abs(np.z - start.z) > radius) continue;
        if (np.y - start.y > maxUp || start.y - np.y > maxDown) continue;
        const nk = coordKey(np);
        if (visited.has(nk)) continue;
        if (!isBodyCellClear(bot, np, { creative: true })) continue;
        visited.set(nk, np);
        queue.push(np);
      }
    } else {
      for (const [dx, dz] of CARDINAL_STEPS) {
        const nx = p.x + dx;
        const nz = p.z + dz;
        if (Math.abs(nx - start.x) > radius || Math.abs(nz - start.z) > radius) continue;
        const nextCell = findSurvivalLanding(bot, nx, p.y, nz, 2);
        if (!nextCell) continue;
        if (nextCell.y > p.y && !isPassableBlock(bot.blockAt?.(p.offset(0, 2, 0)))) continue;
        if (nextCell.y - start.y > maxUp || start.y - nextCell.y > maxDown) continue;
        const nk = coordKey(nextCell);
        if (visited.has(nk)) continue;
        visited.set(nk, nextCell);
        queue.push(nextCell);
      }
      // Allow ladder/vine climbing in survival
      const here = bot.blockAt?.(p);
      const hereName = normalizeMinecraftName(here?.name || '');
      if (hereName === 'ladder' || hereName === 'vine' || hereName === 'scaffolding') {
        for (const dy of [1, -1]) {
          const np = p.offset(0, dy, 0);
          if (np.y - start.y > maxUp || start.y - np.y > maxDown) continue;
          const nk = coordKey(np);
          if (visited.has(nk)) continue;
          if (!isBodyCellClear(bot, np, { creative: false })) continue;
          visited.set(nk, np);
          queue.push(np);
        }
      }
    }
  }

  const skyOpenNow = creative && Boolean(openSkyExit);
  const exhaustedAsLargeOpen = !creative && reachedHorizon;
  const enclosed = creative ? (!skyOpenNow && !reachedHorizon && !reachedTarget) : (!exhaustedAsLargeOpen && !reachedTarget);

  const doors = [...closedDoors.values()].sort(
    (a, b) => Number(Boolean(b.outsidePos)) - Number(Boolean(a.outsidePos)) || a.targetDistance - b.targetDistance || a.distance - b.distance
  );

  return {
    enclosed,
    creative,
    start,
    reachedHorizon,
    reachedTarget,
    openSkyExit,
    closedDoors: doors,
    visited,
  };
}

function pickBestBreachPlan(bot, analysis, { config = null, memoryManager = null, target = null } = {}) {
  const { creative, visited, start } = analysis;
  const targetVec = target ? new Vec3(target.x, target.y, target.z) : null;
  const candidates = [];
  const seenKeys = new Set();

  const insideList = [...visited.values()];
  if (insideList.length === 0) insideList.push(start);

  // 1. Horizontal wall breaches (works for both Creative & Survival)
  for (const p of insideList) {
    for (const [dx, dz] of CARDINAL_STEPS) {
      for (const wallThickness of [1, 2]) {
        const outX = p.x + dx * (wallThickness + 1);
        const outZ = p.z + dz * (wallThickness + 1);
        let outsidePos = null;
        if (creative) {
          for (const dy of [0, 1, -1]) {
            const candidateOut = new Vec3(outX, p.y + dy, outZ);
            if (!visited.has(coordKey(candidateOut)) && isBodyCellClear(bot, candidateOut, { creative: true })) {
              outsidePos = candidateOut;
              break;
            }
          }
        } else {
          const drop = findDropLandingY(bot, outX, p.y, outZ, 3);
          if (drop && !visited.has(coordKey(drop))) {
            outsidePos = drop;
          }
        }
        if (!outsidePos) continue;

        const minY = Math.min(p.y, outsidePos.y);
        const maxHeadY = Math.max(p.y + 1, outsidePos.y + 1);
        const rawPositions = [];
        for (let step = 1; step <= wallThickness; step++) {
          const wx = p.x + dx * step;
          const wz = p.z + dz * step;
          for (let wy = minY; wy <= maxHeadY; wy++) {
            rawPositions.push(new Vec3(wx, wy, wz));
          }
        }

        const toBreak = [];
        let valid = true;
        let materialPenalty = 0;
        for (const bp of rawPositions) {
          const blk = bot.blockAt?.(bp);
          const safety = isSafeEscapeBlock(bot, blk, {
            config,
            memoryManager,
            creative,
            requireRestorableProtected: true,
          });
          if (!safety.ok) {
            valid = false;
            break;
          }
          if (!safety.air) {
            if (isFragileNoDropBlock(safety.name)) materialPenalty += creative ? 8 : 60;
            if (isOpenableEntryBlock(blk)) materialPenalty += 12;
            toBreak.push({
              pos: bp.clone(),
              blockName: safety.name,
              properties: { ...getBlockProps(blk) },
            });
          }
        }
        if (!valid || toBreak.length === 0) continue;

        const planKey = `H:${toBreak.map((b) => coordKey(b.pos)).join('|')}->${coordKey(outsidePos)}`;
        if (seenKeys.has(planKey)) continue;
        seenKeys.add(planKey);

        const openAirOutside = hasOpenSkyColumn(bot, outsidePos, 10);
        const distFromBot = p.distanceTo(start);
        const targetDist = targetVec ? outsidePos.distanceTo(targetVec) : outsidePos.distanceTo(start);
        const score =
          toBreak.length * 10 +
          materialPenalty +
          (openAirOutside ? 0 : 12) +
          distFromBot * 1.4 +
          targetDist * 0.4;

        candidates.push({
          kind: 'horizontal',
          standPos: p.clone(),
          outsidePos,
          toBreak,
          score,
        });
      }
    }

    // 2. Creative vertical skylight/roof exit (ideal for tall towers or enclosed ceilings)
    if (creative) {
      const ceilingBreak = [];
      let blockedRoof = false;
      let roofExit = null;
      for (let dy = 2; dy <= 5; dy++) {
        const cp = p.offset(0, dy, 0);
        const blk = bot.blockAt?.(cp);
        const safety = isSafeEscapeBlock(bot, blk, {
          config,
          memoryManager,
          creative: true,
          requireRestorableProtected: true,
        });
        if (!safety.ok) {
          blockedRoof = true;
          break;
        }
        if (!safety.air) {
          ceilingBreak.push({
            pos: cp.clone(),
            blockName: safety.name,
            properties: { ...getBlockProps(blk) },
          });
        } else if (ceilingBreak.length > 0 && hasOpenSkyColumn(bot, cp, 12) && isBodyCellClear(bot, cp, { creative: true })) {
          roofExit = cp;
          break;
        }
      }
      if (!blockedRoof && ceilingBreak.length > 0 && ceilingBreak.length <= 3 && roofExit) {
        const planKey = `V:${ceilingBreak.map((b) => coordKey(b.pos)).join('|')}->${coordKey(roofExit)}`;
        if (!seenKeys.has(planKey)) {
          seenKeys.add(planKey);
          const distFromBot = p.distanceTo(start);
          const targetDist = targetVec ? roofExit.distanceTo(targetVec) : roofExit.distanceTo(start);
          const targetPenalty = targetVec && targetVec.y <= p.y + 1 ? 6 : -4;
          const score = ceilingBreak.length * 10 + targetPenalty + distFromBot * 1.2 + targetDist * 0.35;
          candidates.push({
            kind: 'vertical',
            standPos: p.clone(),
            outsidePos: roofExit,
            toBreak: ceilingBreak,
            score,
          });
        }
      }
    }
  }

  candidates.sort((a, b) => a.score - b.score);
  return candidates;
}

async function moveInternalStep(bot, dest, { config = null, abortSignal = null, creative = false, timeoutMs = 6000, exact = false } = {}) {
  const target = dest.offset ? dest.offset(0.5, 0, 0.5) : new Vec3(dest.x + 0.5, dest.y, dest.z + 0.5);
  if (creative && typeof bot.creative?.startFlying === 'function') {
    await flyNear(bot, target, {
      range: exact ? 0.5 : 1.5,
      timeoutMs,
      abortSignal,
      maxDistance: config?.safety?.maxNavigationDistance || 250,
    });
    return;
  }
  if (bot.entity?.position?.distanceTo(target) <= (exact ? 0.8 : 1.2)) return;
  if (typeof bot.pathfinder?.goto === 'function') {
    const goal = exact
      ? new goals.GoalBlock(Math.floor(dest.x), Math.floor(dest.y), Math.floor(dest.z))
      : new goals.GoalNear(dest.x, dest.y, dest.z, 1);
    try {
      await gotoWithGuard(bot, goal, {
        timeoutMs,
        timeoutMessage: 'Escape step timed out',
        abortSignal,
      });
    } catch (err) {
      if (!abortSignal?.aborted) rememberNavigationFailure(bot, 'escape', dest, err.code || 'ESCAPE_STEP_FAILED');
      throw err;
    }
    return;
  }
  if (typeof bot.setControlState === 'function') {
    if (typeof bot.lookAt === 'function') {
      await bot.lookAt(target.offset(0, 1, 0)).catch(() => {});
    }
    bot.setControlState('forward', true);
    await new Promise((resolve) => setTimeout(resolve, 450));
    bot.setControlState('forward', false);
  }
}

async function waitForDoorOpenState(bot, doorPos, expectedOpen = true, timeoutMs = 400) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const blk = bot.blockAt?.(doorPos);
    if (blk && isBlockOpen(blk) === expectedOpen) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return Boolean(bot.blockAt?.(doorPos) && isBlockOpen(bot.blockAt(doorPos)) === expectedOpen);
}

async function tryExitThroughDoors(bot, analysis, { config = null, logger = null, abortSignal = null, closeAfterExit = false, target = null } = {}) {
  if (typeof bot.activateBlock !== 'function') return { escaped: false };
  const creative = analysis.creative;
  const triedDoors = new Set();
  let currentAnalysis = analysis;

  for (let hop = 0; hop < 3; hop++) {
    let openedAny = false;
    for (const doorInfo of currentAnalysis.closedDoors.slice(0, 4)) {
      if (abortSignal?.aborted) break;
      const dk = coordKey(doorInfo.doorPos);
      if (triedDoors.has(dk)) continue;
      triedDoors.add(dk);
      const doorBlk = bot.blockAt?.(doorInfo.doorPos);
      if (!doorBlk || !isOpenableEntryBlock(doorBlk)) continue;
      const wasClosed = !isBlockOpen(doorBlk);
      if (!wasClosed) continue;

      try {
        if (bot.entity.position.distanceTo(doorInfo.doorPos) > 3.2) {
          await moveInternalStep(bot, doorInfo.insideStandPos, { config, abortSignal, creative, timeoutMs: 5000 }).catch(() => {});
        }
        if (bot.entity.position.distanceTo(doorInfo.doorPos) > 4.2) continue;

        if (typeof bot.lookAt === 'function') {
          await bot.lookAt(doorInfo.doorPos.offset(0.5, 0.5, 0.5)).catch(() => {});
        }
        await bot.activateBlock(doorBlk);
        await waitForDoorOpenState(bot, doorInfo.doorPos, true, 300);

        const exitStep = doorInfo.outsidePos || doorInfo.doorPos.offset(
          Math.sign(doorInfo.doorPos.x - doorInfo.insideStandPos.x),
          0,
          Math.sign(doorInfo.doorPos.z - doorInfo.insideStandPos.z)
        );
        if (exitStep) {
          const dirX = Math.sign(exitStep.x - doorInfo.doorPos.x);
          const dirZ = Math.sign(exitStep.z - doorInfo.doorPos.z);
          const beyond = exitStep.offset(dirX, 0, dirZ);
          const dest = creative
            ? (isBodyCellClear(bot, beyond, { creative }) ? beyond : exitStep)
            : (findDropLandingY(bot, beyond.x, beyond.y, beyond.z, 2) ||
              findDropLandingY(bot, exitStep.x, exitStep.y, exitStep.z, 2) ||
              exitStep);
          await moveInternalStep(bot, dest, { config, abortSignal, creative, timeoutMs: 5000 }).catch(() => {});
          openedAny = true;
        }

        if (closeAfterExit) {
          const liveDoor = bot.blockAt?.(doorInfo.doorPos);
          if (liveDoor && isBlockOpen(liveDoor) && bot.entity.position.distanceTo(doorInfo.doorPos) >= 1.1) {
            await bot.activateBlock(liveDoor).catch(() => {});
          }
        }

        const after = analyzeEnclosure(bot, { radius: 16, maxCells: 1600, target });
        if (!after.enclosed) {
          logger?.info?.(`[escape] Opened ${doorInfo.blockName} at (${doorInfo.doorPos.x}, ${doorInfo.doorPos.y}, ${doorInfo.doorPos.z}) to exit enclosure.`);
          return { escaped: true, method: 'door', doorPos: doorInfo.doorPos };
        }
        currentAnalysis = after;
        break;
      } catch (_err) {
        // Try next candidate door
      }
    }
    if (!openedAny) break;
  }
  return { escaped: false };
}

function findInventoryRestoreItem(bot, blockName, properties) {
  const items = bot.inventory?.items?.() || [];
  const mapped = blockStateToSurvivalItem(blockName, properties);
  const desiredName = normalizeMinecraftName(mapped?.item || blockName);
  return items.find((it) => normalizeMinecraftName(it?.name) === desiredName) ||
    items.find((it) => normalizeMinecraftName(it?.name) === normalizeMinecraftName(blockName)) ||
    null;
}

async function restoreBreachedBlocks(bot, breached, { config = null, logger = null, abortSignal = null } = {}) {
  if (!breached.length || typeof bot.placeBlock !== 'function') return { restored: 0, failed: breached.length };
  const creative = isCreative(bot);
  const ordered = [...breached].sort((a, b) => a.pos.y - b.pos.y);
  let restored = 0;
  let lastActionAt = 0;

  // Up to two passes so upper wall block can use lower restored block as reference
  const pending = [...ordered];
  for (let pass = 0; pass < 2 && pending.length > 0; pass++) {
    for (let i = 0; i < pending.length; ) {
      if (abortSignal?.aborted) break;
      const cell = pending[i];
      const live = bot.blockAt?.(cell.pos);
      if (live && !AIR_NAMES.has(normalizeMinecraftName(live.name)) && matchesBlock(live, { block: cell.blockName, properties: cell.properties }, { ignoreProperties: true, placement: true })) {
        pending.splice(i, 1);
        restored += 1;
        continue;
      }

      // Skip placing inside bot hitbox
      const feet = bot.entity?.position?.floored?.();
      if (feet && feet.x === cell.pos.x && feet.z === cell.pos.z && (cell.pos.y === feet.y || cell.pos.y === feet.y + 1)) {
        i += 1;
        continue;
      }

      // Find adjacent solid reference block (prefer non-interactive, fall back to interactive)
      let ref = null;
      let interactiveRef = null;
      for (const [dx, dy, dz] of [
        [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0],
      ]) {
        const neighbor = bot.blockAt?.(cell.pos.offset(dx, dy, dz));
        if (!neighbor || neighbor.boundingBox !== 'block') continue;
        const candidate = { referenceBlock: neighbor, faceVector: new Vec3(-dx, -dy, -dz) };
        if (!isInteractiveBlock(neighbor.name)) { ref = candidate; break; }
        if (!interactiveRef) interactiveRef = candidate;
      }
      ref = ref || interactiveRef;
      if (!ref) {
        i += 1;
        continue;
      }

      let item = null;
      if (creative) {
        const mapped = blockStateToSurvivalItem(cell.blockName, cell.properties);
        item = await ensureBuildItem(bot, mapped?.item || cell.blockName, { abortSignal }).catch(() => null);
      } else {
        item = findInventoryRestoreItem(bot, cell.blockName, cell.properties);
      }
      if (!item) {
        i += 1;
        continue;
      }

      try {
        if (creative && !clickWithinReach(bot, ref.referenceBlock, ref.faceVector, 4.2)) {
          await reachBuildTarget(bot, cell.pos, { referenceBlock: ref.referenceBlock, faceVector: ref.faceVector, config, abortSignal, timeoutMs: 4000 });
        }
        await bot.equip(item, 'hand');
        if (creative) lastActionAt = await throttleCreativeAction(bot, config, lastActionAt, abortSignal);
        await placeWithState(bot, ref.referenceBlock, ref.faceVector, { block: cell.blockName }, cell.properties || {}, { abortSignal });
        const after = bot.blockAt?.(cell.pos);
        if (after && !AIR_NAMES.has(normalizeMinecraftName(after.name))) {
          pending.splice(i, 1);
          restored += 1;
          continue;
        }
      } catch (_err) {
        // Retry next pass or leave unresolved
      }
      i += 1;
    }
  }

  if (logger && restored > 0) {
    logger.info(`[escape] Restored ${restored}/${ordered.length} temporary breach block(s) after exiting enclosure.`);
  }
  return { restored, failed: pending.length };
}

/**
 * Detect whether the bot is boxed inside an enclosed room/building and escape cleanly:
 *   1. Open any reachable closed door / fence gate / trapdoor first.
 *   2. (Creative only) Fly out via an uncovered vertical skylight / open courtyard cell if present.
 *   3. Otherwise break 1-3 safe wall/ceiling blocks, step/fly outside, and immediately restore them.
 */
async function escapeEnclosure(bot, target = null, {
  config = null,
  memoryManager = null,
  logger = null,
  abortSignal = null,
  closeAfterExit = false,
  restoreBreach = true,
} = {}) {
  if (!bot?.entity?.position || typeof bot.blockAt !== 'function' || abortSignal?.aborted) {
    return { escaped: false, enclosed: false, reason: 'unavailable' };
  }

  const analysis = analyzeEnclosure(bot, { target });
  if (!analysis.enclosed) {
    return { escaped: false, enclosed: false, reason: 'not_enclosed' };
  }

  // 1. Try existing doors / gates / trapdoors first (non-destructive)
  const doorResult = await tryExitThroughDoors(bot, analysis, { config, logger, abortSignal, closeAfterExit, target });
  if (doorResult.escaped) {
    return { ...doorResult, enclosed: true };
  }

  // 2. If Creative found an open sky exit inside the reachable area, fly above it
  if (analysis.creative && analysis.openSkyExit && typeof bot.creative?.startFlying === 'function') {
    try {
      const aboveSky = analysis.openSkyExit.offset(0.5, 10, 0.5);
      await flyTo(bot, analysis.openSkyExit.offset(0.5, 1, 0.5), { abortSignal, timeoutMs: 6000, maxDistance: 64 });
      await flyTo(bot, aboveSky, { abortSignal, timeoutMs: 6000, maxDistance: 64 });
      logger?.info?.(`[escape] Flew out through open overhead shaft at (${analysis.openSkyExit.x}, ${analysis.openSkyExit.z}).`);
      return { escaped: true, enclosed: true, method: 'open_sky' };
    } catch (_err) {
      // Fall through to surgical breach + restore
    }
  }

  // 3. Surgical temporary breach + exit + immediate restore
  if (typeof bot.dig !== 'function' || config?.safety?.allowBlockBreaking === false) {
    return { escaped: false, enclosed: true, reason: 'breaking_disabled' };
  }

  const plans = pickBestBreachPlan(bot, analysis, { config, memoryManager, target });
  if (plans.length === 0) {
    return { escaped: false, enclosed: true, reason: 'no_safe_breach' };
  }

  const { equipBestToolForBlock } = require('../tools/mining');
  let lastDigAt = 0;

  for (const plan of plans.slice(0, 3)) {
    if (abortSignal?.aborted) break;
    const breached = [];
    let failedDig = false;

    try {
      if (bot.entity.position.distanceTo(plan.standPos) > 2.2) {
        await moveInternalStep(bot, plan.standPos, { config, abortSignal, creative: analysis.creative, timeoutMs: 5000 }).catch(() => {});
      }

      for (const targetCell of plan.toBreak) {
        if (abortSignal?.aborted) { failedDig = true; break; }
        const live = bot.blockAt?.(targetCell.pos);
        if (!live || AIR_NAMES.has(normalizeMinecraftName(live.name))) continue;

        if (analysis.creative) {
          if (bot.entity.position.distanceTo(targetCell.pos) > 4.2 && typeof flyTo === 'function') {
            await reachBuildTarget(bot, targetCell.pos, { config, abortSignal, timeoutMs: 4000 }).catch(() => {});
          }
          await prepareCreativeBreak(bot);
          lastDigAt = await throttleCreativeAction(bot, config, lastDigAt, abortSignal);
        } else {
          await equipBestToolForBlock(bot, live).catch(() => {});
        }

        await bot.dig(live);
        const after = bot.blockAt?.(targetCell.pos);
        if (after && !AIR_NAMES.has(normalizeMinecraftName(after.name))) {
          failedDig = true;
          break;
        }
        breached.push(targetCell);
      }

      if (failedDig || breached.length === 0) {
        if (restoreBreach && breached.length > 0) {
          await restoreBreachedBlocks(bot, breached, { config, logger, abortSignal }).catch(() => {});
        }
        continue;
      }

      // Move cleanly outside the breached opening
      const awayX = Math.sign(plan.outsidePos.x - plan.standPos.x);
      const awayZ = Math.sign(plan.outsidePos.z - plan.standPos.z);
      const stepBeyond = plan.outsidePos.offset(awayX, 0, awayZ);
        const clearOutside = plan.kind === 'horizontal'
        ? (analysis.creative
            ? (isBodyCellClear(bot, stepBeyond, { creative: true }) ? stepBeyond : plan.outsidePos)
            : (findDropLandingY(bot, stepBeyond.x, stepBeyond.y, stepBeyond.z, 2) || plan.outsidePos))
        : plan.outsidePos;
      await moveInternalStep(bot, clearOutside, { config, abortSignal, creative: analysis.creative, timeoutMs: 6000, exact: true }).catch(() => {});
      const curAfterStep = bot.entity?.position?.floored?.();
      if (curAfterStep && breached.some((b) => b.pos.x === curAfterStep.x && b.pos.z === curAfterStep.z)) {
        await moveInternalStep(bot, plan.outsidePos.offset(awayX, 0, awayZ), { config, abortSignal, creative: analysis.creative, timeoutMs: 4000, exact: true }).catch(() => {});
      }
      if (!analysis.creative) {
        // Brief pause for Survival item entity pickup; step closer to drop if item not yet in inventory
        await new Promise((resolve) => setTimeout(resolve, 250));
        for (const b of breached) {
          if (!findInventoryRestoreItem(bot, b.blockName, b.properties) && bot.entities) {
            const dropEntity = Object.values(bot.entities).find((e) =>
              e?.position &&
              (normalizeMinecraftName(e.name) === 'item' || e.type === 'object') &&
              e.position.distanceTo(b.pos) <= 3.5
            );
            if (dropEntity) {
              await moveInternalStep(bot, dropEntity.position.floored(), { config, abortSignal, creative: false, timeoutMs: 3000, exact: true }).catch(() => {});
              await moveInternalStep(bot, clearOutside, { config, abortSignal, creative: false, timeoutMs: 3000, exact: true }).catch(() => {});
            }
          }
        }
      }

      let restoreStats = { restored: 0, failed: 0 };
      if (restoreBreach) {
        restoreStats = await restoreBreachedBlocks(bot, breached, { config, logger, abortSignal });
      }

      logger?.info?.(
        `[escape] Breached ${breached.length} block(s) (${breached.map((b) => b.blockName).join(', ')}) to exit enclosure -> restored=${restoreStats.restored}.`
      );
      return {
        escaped: true,
        enclosed: true,
        method: `breach_${plan.kind}`,
        breachedCount: breached.length,
        restoredCount: restoreStats.restored,
        restoreFailedCount: restoreStats.failed,
      };
    } catch (_err) {
      if (restoreBreach && breached.length > 0) {
        await restoreBreachedBlocks(bot, breached, { config, logger, abortSignal }).catch(() => {});
      }
    }
  }

  return { escaped: false, enclosed: true, reason: 'escape_attempts_failed' };
}

module.exports = {
  analyzeEnclosure,
  escapeEnclosure,
  isSafeEscapeBlock,
  restoreBreachedBlocks,
};
