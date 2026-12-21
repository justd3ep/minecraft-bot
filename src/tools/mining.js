'use strict';

const { Vec3 } = require('vec3');
const { rankWalkRoutes } = require('../survival/route-probe');
const { goals } = require('mineflayer-pathfinder');
const { checkBlockBreakPermission, evaluateSurvivalState } = require('../utils/safety');
const { normalizeMinecraftName } = require('../utils/validation');
const { stopPathfinder } = require('../bot/plugins');
const {
  findConnectedVein,
  flatStrategyLayers,
  tunnelLikeStrategyLayers,
  getHeadingVectors,
} = require('../planning/veinminer-pattern');
const { countItem, summarizeInventory } = require('./inventory');
const { isCreative, prepareCreativeBreak, reachBuildTarget, flyTo, listExposedNeighbors } = require('../bot/creative');
const { navigateMiningGoal, miningTravelBudget } = require('./mining-navigation');
const { navigationFailure, rememberNavigationFailure } = require('../bot/navigation-failures');

const NATURAL_ACCESS_BLOCKS = new Set([
  'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium',
  'sand', 'red_sand', 'gravel', 'mud', 'clay', 'stone', 'cobblestone',
  'deepslate', 'tuff', 'granite', 'diorite', 'andesite', 'calcite', 'dripstone_block',
  'blackstone', 'basalt', 'end_stone', 'netherrack', 'snow_block', 'oak_leaves', 'birch_leaves',
  'spruce_leaves', 'jungle_leaves', 'acacia_leaves', 'dark_oak_leaves',
  'mangrove_leaves', 'cherry_leaves',
]);

const UNREACHABLE_COOLDOWN_MS = 90000;
const botUnreachableCache = new WeakMap();

function getBotUnreachableMap(bot) {
  if (!bot || typeof bot !== 'object') return new Map();
  let map = botUnreachableCache.get(bot);
  if (!map) {
    map = new Map();
    botUnreachableCache.set(bot, map);
  }
  const now = Date.now();
  for (const [k, expiresAt] of map.entries()) {
    const pos = new Vec3(...k.split(',').map(Number));
    const newlyReachable = bot.entity?.position && bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= 4.3 &&
      typeof bot.blockAt === 'function' && isBlockExposed(bot, pos);
    if (expiresAt <= now || newlyReachable) map.delete(k);
  }
  return map;
}

function markCoordUnreachable(bot, pos, ttlMs = UNREACHABLE_COOLDOWN_MS) {
  if (!pos) return;
  const map = getBotUnreachableMap(bot);
  const key = `${pos.x},${pos.y},${pos.z}`;
  map.set(key, Date.now() + ttlMs);
  if (map.size > 500) {
    const oldestKey = map.keys().next().value;
    if (oldestKey) map.delete(oldestKey);
  }
}

function scoreBlockCandidate(bot, pos, botPos, isLogBlock) {
  const dist = botPos.distanceTo(pos);
  const exposedBonus = isBlockExposed(bot, pos) ? 20 : 0;
  const dy = pos.y - Math.floor(botPos.y);
  let verticalPenalty = 0;
  if (dy > 3.5) {
    // Strongly deprioritize high floating/canopy blocks above standing reach
    verticalPenalty = 28 + (dy - 3.5) * 8;
  } else if (isLogBlock && dy < -3) {
    verticalPenalty = 10 + Math.abs(dy + 3) * 3;
  } else if (!isLogBlock && dy < -3) {
    // Scanning loaded chunks sees buried ores through solid terrain. A deep ore
    // is an access project, not a nearby exposed pickup.
    verticalPenalty = 12 + Math.abs(dy + 3) * 3;
  } else if (!isLogBlock && pos.y <= -60) {
    // Near bedrock floor, ores are often pinned behind unbreakable bedrock
    verticalPenalty = 8;
  }

  let upperTrunkPenalty = 0;
  if (isLogBlock && typeof bot.blockAt === 'function') {
    const below = bot.blockAt(pos.offset(0, -1, 0));
    const current = bot.blockAt(pos);
    if (below && current && below.type === current.type) {
      // Prefer lower trunk logs before upper tree blocks
      upperTrunkPenalty = 5;
    }
  }

  return dist - exposedBonus + verticalPenalty + upperTrunkPenalty;
}

function hasAdjacentHazard(bot, pos) {
  const dirs = [
    new Vec3(1, 0, 0),
    new Vec3(-1, 0, 0),
    new Vec3(0, 1, 0),
    new Vec3(0, -1, 0),
    new Vec3(0, 0, 1),
    new Vec3(0, 0, -1),
  ];
  for (const d of dirs) {
    const neighbor = bot.blockAt(pos.plus(d));
    if (neighbor && (neighbor.name === 'lava' || neighbor.name === 'flowing_lava')) {
      return `Adjacent lava detected near (${pos.x}, ${pos.y}, ${pos.z})`;
    }
  }
  return null;
}

function getTargetDropItemName(blockName) {
  const map = {
    stone: 'cobblestone',
    deepslate: 'cobbled_deepslate',
    iron_ore: 'raw_iron',
    deepslate_iron_ore: 'raw_iron',
    gold_ore: 'raw_gold',
    deepslate_gold_ore: 'raw_gold',
    copper_ore: 'raw_copper',
    deepslate_copper_ore: 'raw_copper',
    coal_ore: 'coal',
    deepslate_coal_ore: 'coal',
    diamond_ore: 'diamond',
    deepslate_diamond_ore: 'diamond',
    emerald_ore: 'emerald',
    deepslate_emerald_ore: 'emerald',
    redstone_ore: 'redstone',
    deepslate_redstone_ore: 'redstone',
    lapis_ore: 'lapis_lazuli',
    deepslate_lapis_ore: 'lapis_lazuli',
    grass_block: 'dirt',
    carrots: 'carrot',
    potatoes: 'potato',
    beetroots: 'beetroot',
  };
  return map[blockName] || blockName;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isBlockExposed(bot, pos) {
  const dirs = [
    new Vec3(1, 0, 0),
    new Vec3(-1, 0, 0),
    new Vec3(0, 1, 0),
    new Vec3(0, -1, 0),
    new Vec3(0, 0, 1),
    new Vec3(0, 0, -1),
  ];
  for (const d of dirs) {
    const neighbor = bot.blockAt(pos.plus(d));
    if (neighbor && neighbor.boundingBox === 'empty') {
      return true;
    }
  }
  return false;
}

function getToolFamily(itemName) {
  const n = String(itemName || '').toLowerCase();
  if (!n) return 'none';
  if (n.endsWith('_axe')) return 'axe';
  if (n.endsWith('_pickaxe')) return 'pickaxe';
  if (n.endsWith('_shovel')) return 'shovel';
  if (n.endsWith('_hoe')) return 'hoe';
  if (n.endsWith('_sword')) return 'sword';
  if (n === 'shears') return 'shears';
  if (n === 'flint_and_steel' || n === 'fishing_rod' || n === 'bow' || n === 'crossbow' || n === 'trident' || n === 'shield') {
    return 'utility';
  }
  return 'none';
}

function getPreferredToolFamilies(block) {
  const mat = String(block?.material || '').toLowerCase();
  const families = new Set();
  if (mat.includes('axe') && !mat.includes('pickaxe')) families.add('axe');
  if (mat.includes('pickaxe')) families.add('pickaxe');
  if (mat.includes('shovel')) families.add('shovel');
  if (mat.includes('hoe')) families.add('hoe');
  if (mat.includes('leaves')) {
    families.add('shears');
    families.add('hoe');
  }
  if (mat.includes('web') || block?.name === 'cobweb' || block?.name === 'bamboo' || block?.name === 'bamboo_sapling') {
    families.add('sword');
    if (mat.includes('web') || block?.name === 'cobweb') families.add('shears');
  }
  if (mat.includes('wool') || String(block?.name || '').endsWith('_wool')) {
    families.add('shears');
  }
  return families;
}

function computeBlockDigMs(bot, block, item) {
  if (typeof block?.digTime !== 'function') return Infinity;
  const enchants = Array.isArray(item?.enchants) ? item.enchants : [];
  const effects = bot?.entity?.effects || {};
  const creative = bot?.game?.gameMode === 'creative';
  return block.digTime(item ? item.type : null, creative, false, false, enchants, effects);
}

/**
 * Equip the proper tool for `block`:
 * - Enforces harvest capability (`requireHarvest`).
 * - Prefers matching tool family (axe/pickaxe/shovel/hoe/shears) and fastest dig speed.
 * - Never keeps a sword/pickaxe/shovel/wrong durability tool in hand when bare hand
 *   is just as fast (e.g. chopping wood or clearing leaves without an axe/shears).
 */
async function equipBestToolForBlock(bot, block, { requireHarvest = true } = {}) {
  if (!bot || !block) return;
  if (isCreative(bot)) {
    await prepareCreativeBreak(bot);
    return;
  }
  const effectiveRequireHarvest = requireHarvest;

  // Fallback for lightweight unit-test mock bots without prismarine-block methods
  if (typeof block.digTime !== 'function' || typeof block.canHarvest !== 'function') {
    if (bot.tool && typeof bot.tool.equipForBlock === 'function') {
      await bot.tool.equipForBlock(block, { requireHarvest: effectiveRequireHarvest });
    }
    return;
  }

  const invItems = typeof bot.inventory?.items === 'function' ? [...bot.inventory.items()] : [];
  const emptySlots =
    typeof bot.inventory?.emptySlotCount === 'function'
      ? bot.inventory.emptySlotCount()
      : Math.max(0, 36 - invItems.length);
  const handSlotIdx = typeof bot.getEquipmentDestSlot === 'function' ? bot.getEquipmentDestSlot('hand') : 36;
  const currentHand = bot.heldItem ?? bot.inventory?.slots?.[handSlotIdx] ?? null;

  const preferredFamilies = getPreferredToolFamilies(block);
  const candidates = [...invItems];
  const handAllowed = !effectiveRequireHarvest || block.canHarvest(null);
  if (handAllowed && (emptySlots >= 1 || currentHand == null)) {
    candidates.push(null);
  }

  const harvestable = effectiveRequireHarvest
    ? candidates.filter((item) => block.canHarvest(item ? item.type : null))
    : candidates;

  if (harvestable.length === 0) {
    throw new Error('Bot does not have a harvestable tool!');
  }

  const handDigMs = computeBlockDigMs(bot, block, null);
  const scored = harvestable.map((item) => {
    const family = item ? getToolFamily(item.name) : 'hand';
    const isDurabilityTool = family !== 'hand' && family !== 'none';
    const isPreferred = preferredFamilies.has(family);
    const rawDigMs = computeBlockDigMs(bot, block, item);
    // Do not let swords steal leaves/soft blocks unless sword is actually intended (cobweb/bamboo)
    const effectiveDigMs =
      family === 'sword' && !preferredFamilies.has('sword')
        ? Math.max(rawDigMs, handDigMs)
        : rawDigMs;

    // Lower score = better
    let penalty = 0;
    if (isDurabilityTool && !isPreferred && effectiveDigMs >= handDigMs) {
      // Strongly penalize wasting durability on a wrong tool (e.g. sword on wood)
      penalty = 50000;
    } else if (family === 'none' && item != null) {
      // Non-tool stack (dirt/cobble) is harmless if inventory is full, slightly behind empty hand
      penalty = 5;
    }

    return {
      item,
      family,
      isPreferred,
      score: effectiveDigMs + penalty,
    };
  });

  scored.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (a.isPreferred !== b.isPreferred) return a.isPreferred ? -1 : 1;
    // Prefer bare hand (null) over any non-preferred item on exact ties
    if ((a.item === null) !== (b.item === null)) return a.item === null ? -1 : 1;
    return 0;
  });

  const best = scored[0].item;
  if (best === null) {
    if (!currentHand) return;
    if (typeof bot.unequip === 'function' && emptySlots >= 1) {
      await bot.unequip('hand');
      return;
    }
    // Inventory full: swap held sword/tool out for a harmless non-tool item if possible
    const nonTool = harvestable.find((it) => it && getToolFamily(it.name) === 'none');
    if (nonTool && typeof bot.equip === 'function') {
      await bot.equip(nonTool, 'hand');
    }
    return;
  }

  if (currentHand && currentHand.type === best.type && currentHand.slot === best.slot) {
    return;
  }
  if (typeof bot.equip === 'function') {
    await bot.equip(best, 'hand');
  }
}

function accessDirections(feet, targetPos) {
  const dx = targetPos.x - feet.x;
  const dz = targetPos.z - feet.z;
  const x = Math.sign(dx) || 1;
  const z = Math.sign(dz) || 1;
  return Math.abs(dx) >= Math.abs(dz)
    ? [[x, 0], [0, z], [0, -z], [-x, 0]]
    : [[0, z], [x, 0], [-x, 0], [0, -z]];
}

function hasAccessSupport(bot, feet) {
  const support = bot.blockAt(feet.offset(0, -1, 0));
  return support?.boundingBox === 'block' && !/lava|water|magma|cactus|campfire/.test(support.name);
}

function findAccessStep(bot, feet, targetPos, config, memoryManager, visited) {
  const stepY = Math.sign(targetPos.y - feet.y);
  for (const [stepX, stepZ] of accessDirections(feet, targetPos)) {
    const nextFeet = feet.offset(stepX, stepY, stepZ);
    if (visited.has(nextFeet.toString()) || !hasAccessSupport(bot, nextFeet)) continue;
    const blocksToClear = [nextFeet.offset(0, 1, 0), nextFeet];
    if (stepY < 0) blocksToClear.unshift(nextFeet.offset(0, 2, 0));
    if (stepY > 0) blocksToClear.unshift(feet.offset(0, 2, 0));
    if (blocksToClear.some(p => p.equals(targetPos))) continue;
    const valid = blocksToClear.every(p => {
      const block = bot.blockAt(p);
      if (!block || /water|lava/.test(block.name) || hasAdjacentHazard(bot, p)) return false;
      if (block.boundingBox === 'empty') return true;
      if (!NATURAL_ACCESS_BLOCKS.has(block.name) && !block.name.endsWith('_ore')) return false;
      if (!checkBlockBreakPermission(bot, block, config, memoryManager).allowed) return false;
      if (/^(sand|red_sand|gravel)$|_concrete_powder$|anvil/.test(bot.blockAt(p.offset(0, 1, 0))?.name || '')) return false;
      return ![[1,0,0],[-1,0,0],[0,1,0],[0,0,1],[0,0,-1]].some(d => /water|lava/.test(bot.blockAt(p.offset(...d))?.name || ''));
    });
    if (valid) return { nextFeet, blocksToClear };
  }
  return null;
}

function findAccessDetour(bot, feet, targetPos, config, memoryManager, visited) {
  // Search only open, level ground. Commit to a side route only when it has a valid exit.
  const seen = new Set(visited);
  const queue = [{ position: feet, firstStep: null, depth: 0 }];
  for (const { position, firstStep, depth } of queue) {
    if (depth > 0 && findAccessStep(bot, position, targetPos, config, memoryManager, visited)) return firstStep;
    if (depth === 3) continue;
    for (const [dx, dz] of accessDirections(position, targetPos)) {
      const next = position.offset(dx, 0, dz);
      const key = next.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      if (!hasAccessSupport(bot, next)) continue;
      const open = [next, next.offset(0, 1, 0)].every(p => {
        const block = bot.blockAt(p);
        return block?.boundingBox === 'empty' && !/water|lava|fire|powder_snow/.test(block.name) && !hasAdjacentHazard(bot, p);
      });
      if (open) queue.push({ position: next, firstStep: firstStep || next, depth: depth + 1 });
    }
  }
  return null;
}

async function tunnelTowardTarget(bot, targetPos, config, memoryManager, abortSignal) {
  const original = bot.pathfinder?.movements;
  const accessMovements = original && Object.assign(Object.create(original), { canDig: false, allowParkour: false, allow1by1towers: false, maxDropDown: 1, scafoldingBlocks: [] });
  if (accessMovements) bot.pathfinder.setMovements?.(accessMovements);
  const visited = new Set();
  try {
    for (let steps = 0; steps < 32; steps++) {
      if (abortSignal?.aborted) throw Object.assign(new Error('Mining access cancelled.'), { code: 'CANCELLED' });
      const currentPos = bot.entity.position;
      const dist = currentPos.offset(0, bot.entity.eyeHeight || 1.62, 0).distanceTo(targetPos.offset(0.5, 0.5, 0.5));
      if (dist <= 4.2) return { steps };

      const feet = currentPos.floored();
      visited.add(feet.toString());
      const selected = findAccessStep(bot, feet, targetPos, config, memoryManager, visited);
      const nextFeet = selected?.nextFeet || findAccessDetour(bot, feet, targetPos, config, memoryManager, visited);
      if (!nextFeet) throw Object.assign(new Error('No safe supported mining approach after checking nearby ledges; find another entrance.'), { code: 'MINING_ACCESS_BLOCKED' });

      for (const digPos of selected?.blocksToClear || []) {
        const blk = bot.blockAt(digPos);
        if (!blk || blk.boundingBox === 'empty') continue;
        const perm = checkBlockBreakPermission(bot, blk, config, memoryManager);
        if (!perm.allowed) throw new Error(perm.reason);
        const hazard = hasAdjacentHazard(bot, digPos);
        if (hazard) throw new Error(hazard);

        await digSingleBlockWithAbort(bot, blk, abortSignal);
        if (bot.blockAt(digPos)?.type === blk.type) throw Object.assign(new Error('Server did not confirm the mining access block removal.'), { code: 'MINING_ACCESS_BLOCKED' });
      }

      await navigateMiningGoal(bot, new goals.GoalBlock(nextFeet.x, nextFeet.y, nextFeet.z), abortSignal, { maxMs: 3000, stallMs: 2200 });
      if (!bot.entity.position.floored().equals(nextFeet)) throw Object.assign(new Error('No verified movement into the mining access step.'), { code: 'MINING_ACCESS_BLOCKED' });
    }
    throw Object.assign(new Error('Mining access batch reached 32 steps; continue from the current position.'), { code: 'MINING_ACCESS_INCOMPLETE' });
  } finally {
    stopPathfinder(bot);
    if (accessMovements && bot.pathfinder.movements === accessMovements) bot.pathfinder.setMovements?.(original);
  }
}

function inspectSightline(bot, targetPos, feet = bot?.entity?.position) {
  if (!bot?.entity?.position || typeof bot.blockAt !== 'function') {
    return { blocked: false, blocker: null, aimPoint: targetPos.offset(0.5, 0.5, 0.5), blockerAim: null };
  }
  const targetBlk = bot.blockAt(targetPos);
  if (feet === bot.entity.position && typeof bot.canSeeBlock === 'function' && targetBlk && bot.canSeeBlock(targetBlk)) {
    return { blocked: false, blocker: null, aimPoint: targetPos.offset(0.5, 0.5, 0.5), blockerAim: null };
  }

  const eyeHeight = Number(bot.entity.eyeHeight) || 1.62;
  const eyePos = feet.offset(0, eyeHeight, 0);
  const targetCenter = targetPos.offset(0.5, 0.5, 0.5);

  if (typeof bot.world?.raycast === 'function') {
    const sampleOffsets = [
      new Vec3(0.5, 0.5, 0.5),
      new Vec3(0.5, 0.92, 0.5),
      new Vec3(0.5, 0.08, 0.5),
      new Vec3(0.92, 0.5, 0.5),
      new Vec3(0.08, 0.5, 0.5),
      new Vec3(0.5, 0.5, 0.92),
      new Vec3(0.5, 0.5, 0.08),
    ];
    let closestBlocker = null;
    let closestDist = Infinity;
    let closestBlockerAim = null;

    for (const off of sampleOffsets) {
      const aim = targetPos.plus(off);
      const dir = aim.minus(eyePos);
      const dist = dir.norm();
      if (dist <= 0.01) {
        return { blocked: false, blocker: null, aimPoint: aim, blockerAim: null };
      }
      const rayHit = bot.world.raycast(eyePos, dir.scale(1 / dist), dist + 0.25);
      if (rayHit && rayHit.position.equals(targetPos)) {
        return { blocked: false, blocker: null, aimPoint: aim, blockerAim: null };
      }
      if (rayHit && !rayHit.position.equals(targetPos)) {
        const hitBlk = bot.blockAt(rayHit.position) || rayHit;
        const hitPos = hitBlk?.position || rayHit.position;
        const hitDist = eyePos.distanceTo(hitPos.offset(0.5, 0.5, 0.5));
        // On center ray or closer hit, pick earliest obstruction cleanly
        if (!closestBlocker || hitDist < closestDist) {
          closestBlocker = hitBlk;
          closestDist = hitDist;
          closestBlockerAim = hitPos.offset(0.5, 0.5, 0.5);
        }
      }
    }
    return {
      blocked: Boolean(closestBlocker),
      blocker: closestBlocker,
      aimPoint: targetCenter,
      blockerAim: closestBlockerAim,
    };
  }

  // Fallback ray sample when world.raycast is absent (e.g. unit-test mocks)
  const delta = targetCenter.minus(eyePos);
  const dist = delta.norm();
  if (dist <= 0.6) {
    return { blocked: false, blocker: null, aimPoint: targetCenter, blockerAim: null };
  }
  const step = 0.35;
  const unit = delta.scaled(1 / dist);
  for (let d = 0.4; d < dist - 0.52; d += step) {
    const samplePos = eyePos.plus(unit.scaled(d)).floored();
    if (samplePos.equals(targetPos)) continue;
    const blk = bot.blockAt(samplePos);
    if (blk && blk.boundingBox !== 'empty' && blk.name !== 'air') {
      return {
        blocked: true,
        blocker: blk,
        aimPoint: targetCenter,
        blockerAim: blk.position.offset(0.5, 0.5, 0.5),
      };
    }
  }
  return { blocked: false, blocker: null, aimPoint: targetCenter, blockerAim: null };
}

function findBlockingBlock(bot, targetPos) {
  return inspectSightline(bot, targetPos).blocker;
}

function logReachableFrom(bot, target, feet = bot.entity.position) {
  const eye = feet.offset(0, Number(bot.entity.eyeHeight) || 1.62, 0);
  return !feet.floored().offset(0, -1, 0).equals(target) &&
    eye.distanceTo(target.offset(0.5, 0.5, 0.5)) <= 4.3 && !inspectSightline(bot, target, feet).blocked;
}

function logApproaches(bot, target) {
  const origin = bot.entity.position;
  const height = Math.floor(origin.y);
  const positions = [];
  const unsafe = /lava|water|magma|cactus|campfire|berry_bush|powder_snow|fire/;
  for (let dx = -3; dx <= 3; dx++) {
    for (let dz = -3; dz <= 3; dz++) {
      if (dx * dx + dz * dz > 12) continue;
      for (let y = target.y - 4; y <= target.y + 1; y++) {
        const feet = target.offset(dx, y - target.y, dz);
        const floor = bot.blockAt(feet.offset(0, -1, 0));
        if (floor?.boundingBox !== 'block' || unsafe.test(floor.name) || /(?:_log|_stem|_leaves|_fence|_wall)$/.test(floor.name)) continue;
        const open = [feet, feet.offset(0, 1, 0)].every(p => {
          const block = bot.blockAt(p);
          return block?.boundingBox === 'empty' && !unsafe.test(block.name);
        });
        if (!open) continue;
        const center = feet.offset(0.5, 0, 0.5);
        positions.push({ feet, center, score: origin.distanceTo(center) + Math.abs(y - height) * 1.5 });
      }
    }
  }
  positions.sort((a,b) => a.score - b.score);
  const stands = [];
  for (const { feet, center } of positions) {
    if (logReachableFrom(bot, target, center)) stands.push(feet);
    if (stands.length === 8) break;
  }
  return stands;
}

function preferWalkableBlocks(bot, blocks, kind = 'resource') {
  const routes = blocks.slice(0, 3).map(block => {
    if (logReachableFrom(bot, block.position)) return { block, stands: [], reachable: true };
    const stands = logApproaches(bot, block.position);
    return { block, stands, position: block.position, kind, goal: new goals.GoalCompositeAny(
      stands.map(p => new goals.GoalBlock(p.x, p.y, p.z))
    ) };
  });
  const direct = routes.filter(route => route.reachable).map(route => route.block);
  const walking = rankWalkRoutes(bot, routes.filter(route => route.stands.length)).map(route => route.block);
  return [...direct, ...walking, ...blocks.slice(3), ...routes.filter(route => !route.stands.length && !route.reachable).map(route => route.block)];
}

async function walkToHarvestStand(bot, target, stands, signal) {
  if (logReachableFrom(bot, target)) return;
  if (stands.length === 0) throw Object.assign(new Error('No supported footing gives a clear view of the block.'), { code: 'HARVEST_OUT_OF_REACH' });
  const locations = stands.map(stand => new goals.GoalBlock(stand.x, stand.y, stand.z));
  const goal = new goals.GoalCompositeAny(locations);
  const distance = bot.entity.position.distanceTo(stands[0]);
  await walkWithoutDigging(bot, goal, signal, Math.min(12000, miningTravelBudget(distance)));
  if (!logReachableFrom(bot, target)) throw Object.assign(new Error('The selected footing no longer gives clear reach to the block.'), { code: 'HARVEST_OUT_OF_REACH' });
}

async function walkWithoutDigging(bot, goal, signal, maxMs, { maxDropDown = 2 } = {}) {
  const pathfinder = bot.pathfinder;
  const original = pathfinder.movements;
  const movements = original && Object.assign(Object.create(original), {
    canDig: false,
    canOpenDoors: false,
    allow1by1towers: false,
    scafoldingBlocks: [],
    allowParkour: true,
    maxDropDown,
  });
  if (movements) pathfinder.setMovements(movements);
  try {
    await navigateMiningGoal(bot, goal, signal, { maxMs, stallMs: 6500 });
  } finally {
    if (movements && pathfinder.movements === movements) pathfinder.setMovements(original);
  }
}

async function digSingleBlockWithAbort(bot, blk, abortSignal, { aimPoint = null } = {}) {
  const pos = blk.position.clone();
  if (!isCreative(bot) && bot.entity?.position && pos.equals(bot.entity.position.floored().offset(0, -1, 0))) {
    throw Object.assign(new Error('Move onto adjacent supported ground before mining the block underfoot.'), { code: 'MINING_UNSAFE_FLOOR' });
  }

  const onAbortDig = () => {
    try {
      if (typeof bot.stopDigging === 'function') bot.stopDigging();
    } catch (_err) {
      // Ignore
    }
  };
  if (abortSignal) {
    if (abortSignal.aborted) throw new Error('Cancelled');
    abortSignal.addEventListener('abort', onAbortDig, { once: true });
  }
  try {
    for (let digAttempt = 0; digAttempt < 2; digAttempt++) {
      if (abortSignal?.aborted) throw new Error('Cancelled');
      if (bot.targetDigBlock && typeof bot.stopDigging === 'function') {
        bot.stopDigging();
        await sleep(60);
      }
      // A dig started during a jump/fall keeps Mineflayer's airborne (5x)
      // estimate for its entire duration, even if the bot lands immediately.
      stopPathfinder(bot);
      if (!isCreative(bot)) {
        for (const control of ['jump', 'forward', 'back', 'left', 'right', 'sprint']) bot.setControlState?.(control, false);
        const inWater = bot.entity?.isInWater || /water/.test(bot._getBlockAtEyeLevel?.()?.name || '');
        const waitUntil = Date.now() + 1000;
        while (bot.entity?.onGround === false && !inWater && Date.now() < waitUntil) {
          if (abortSignal?.aborted) throw Object.assign(new Error('Mining cancelled.'), { code: 'CANCELLED' });
          await sleep(25);
        }
        if (bot.entity?.onGround === false && !inWater) throw Object.assign(new Error('Land on supported ground before mining; refusing an airborne slow dig.'), { code: 'MINING_UNSTABLE_POSITION' });
      }
      await equipBestToolForBlock(bot, blk, { requireHarvest: true });
      const lookTarget = aimPoint || pos.offset(0.5, 0.5, 0.5);
      await bot.lookAt(lookTarget, true);

      try {
        const started = Date.now();
        const expectedMs = typeof bot.digTime === 'function' ? bot.digTime(blk) : computeBlockDigMs(bot, blk, bot.heldItem);
        const useRaycastFace = typeof bot.world?.raycast === 'function' && blk.boundingBox === 'block';
        if (useRaycastFace) {
          try {
            await bot.dig(blk, true, 'raycast');
          } catch (digErr) {
            // Retry with updated clear sightpoint or auto face when block is in view
            const sight = inspectSightline(bot, pos);
            if (!sight.blocker && String(digErr?.message || '').includes('Block not in view')) {
              await bot.lookAt(sight.aimPoint, true);
              await bot.dig(blk, true);
            } else {
              throw digErr;
            }
          }
        } else {
          await bot.dig(blk, true);
        }
        return { tool: bot.heldItem?.name || 'hand', expectedMs: Number.isFinite(expectedMs) ? expectedMs : null, elapsedMs: Date.now() - started,
          onGround: bot.entity?.onGround ?? null, inWater: Boolean(bot.entity?.isInWater) };
      } catch (err) {
        const msg = String(err?.message || '');
        if (digAttempt === 0 && !abortSignal?.aborted && msg.includes('Digging aborted')) {
          stopPathfinder(bot);
          await sleep(140);
          continue;
        }
        throw err;
      }
    }
  } finally {
    if (abortSignal) abortSignal.removeEventListener('abort', onAbortDig);
  }
}

async function moveWithinDigReach(bot, pos, config, memoryManager, abortSignal) {
  const originalFeet = bot.entity.position.floored();
  const supportPos = originalFeet.offset(0, -1, 0);
  const cover = findBlockingBlock(bot, pos);
  if (pos.equals(supportPos) || cover?.position?.equals(supportPos)) {
    let moved = false;
    const feet = originalFeet;
    for (const distance of [1, 2]) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const stand = feet.offset(dx * distance, 0, dz * distance);
      const floor = bot.blockAt(stand.offset(0, -1, 0));
      if (!floor || floor.boundingBox !== 'block' || /lava|water|magma|cactus|campfire/.test(floor.name)) continue;
      if (![stand, stand.offset(0, 1, 0)].every(p => bot.blockAt(p)?.boundingBox === 'empty')) continue;
      const previous = bot.entity.position.clone();
      await navigateMiningGoal(bot, new goals.GoalNear(stand.x, stand.y, stand.z, 0.6), abortSignal, { maxMs: 4000 });
      const newSupport = bot.entity.position.floored().offset(0, -1, 0);
      moved = previous.distanceTo(bot.entity.position) > 0.25 && !pos.equals(newSupport) && !findBlockingBlock(bot, pos)?.position?.equals(newSupport);
      if (moved) break;
    }
    if (moved) break;
    }
    if (!moved) throw Object.assign(new Error('No safe supported position to mine this floor ore from the side.'), { code: 'MINING_UNSAFE_FLOOR' });
  }
  const dist = bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5));
  if (dist <= 4.3) {
    const blocker = findBlockingBlock(bot, pos);
    if (!blocker) {
      return;
    }
    if ((NATURAL_ACCESS_BLOCKS.has(blocker.name) || blocker.name.endsWith('_ore')) &&
        checkBlockBreakPermission(bot, blocker, config, memoryManager).allowed && !hasAdjacentHazard(bot, blocker.position)) return;
    // Obstructed while within reach: try stepping into a clear view or closer (GoalNear(..., 2))
    if (bot.world && goals.GoalLookAtBlock) {
      let aroundTimer = null;
      try {
        await Promise.race([
          bot.pathfinder.goto(new goals.GoalLookAtBlock(pos, bot.world, { reach: 4 })),
          new Promise((_, reject) => {
            aroundTimer = setTimeout(() => reject(new Error('Walk-around timed out')), 2200);
          }),
        ]);
        if (!findBlockingBlock(bot, pos)) {
          return;
        }
      } catch (_err) {
        stopPathfinder(bot);
      } finally {
        if (aroundTimer) clearTimeout(aroundTimer);
      }
    }

    // If still far back (>= 2.8 blocks) with solid wall/buried ore in front, walk closer so fewer blockers block sightline
    if (bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 2.8) {
      let closeTimer = null;
      try {
        await Promise.race([
          bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 2)),
          new Promise((_, reject) => {
            closeTimer = setTimeout(() => reject(new Error('Close-in timed out')), 2500);
          }),
        ]);
      } catch (_err) {
        stopPathfinder(bot);
      } finally {
        if (closeTimer) clearTimeout(closeTimer);
      }
    }
    return;
  }

  try {
    await navigateMiningGoal(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 2), abortSignal, { maxMs: miningTravelBudget(dist) });
  } catch (err) {
    stopPathfinder(bot);
    const targetName = bot.blockAt(pos)?.name || '';
    const accessResource = targetName.endsWith('_ore') || ['stone', 'deepslate', 'cobblestone', 'cobbled_deepslate'].includes(targetName);
    if (!abortSignal?.aborted && accessResource && dist <= Math.min(64, config.safety.survivalSearchRadius ?? 64)) {
      await tunnelTowardTarget(bot, pos, config, memoryManager, abortSignal);
      const finalDist = bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5));
      if (finalDist <= 4.5) return;
    }
    throw err;
  } finally {
    if (abortSignal?.aborted) {
      stopPathfinder(bot);
    }
  }
}

function findMatchingDrops(bot, originPos, maxDistance, itemName = null) {
  return Object.values(bot.entities || {})
    .filter((e) => {
      if (!e || !e.position) return false;
      if (e.name !== 'item' && e.type !== 'object') return false;
      if (itemName && e.getDroppedItem?.()?.name !== itemName) return false;
      return originPos.distanceTo(e.position) <= maxDistance;
    })
    .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
}

async function pickupDropsNear(bot, originPos, maxDistance = 5, abortSignal = null, itemName = null) {
  let drops = findMatchingDrops(bot, originPos, maxDistance, itemName);
  // On servers with latency, dropped item entities can spawn 200-500ms after block break.
  if (itemName && drops.length === 0 && !abortSignal?.aborted) {
    for (let wait = 0; wait < 4 && drops.length === 0 && !abortSignal?.aborted; wait++) {
      await sleep(120);
      drops = findMatchingDrops(bot, originPos, Math.max(maxDistance, 7), itemName);
    }
  }

  for (const drop of drops.slice(0, itemName ? 8 : 3)) {
    if (abortSignal?.aborted) return;
    if (!bot.entities[drop.id]) continue;
    const dist = bot.entity.position.distanceTo(drop.position);
    if (dist <= (itemName ? 0.9 : 1.6)) {
      await sleep(180);
      continue;
    }
    if (itemName) {
      try {
        await walkWithoutDigging(
          bot,
          new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.8),
          abortSignal,
          3000,
          { maxDropDown: 2 }
        );
        await sleep(180);
      } catch {
        // Leave a drop if its path requires an unsafe or blocked approach.
      }
      continue;
    }
    if (dist <= 4.2) {
      try {
        await bot.lookAt(drop.position, true);
        if (abortSignal?.aborted) return;
        bot.setControlState('forward', true);
        await sleep(380);
        bot.setControlState('forward', false);
      } catch (_err) {
        bot.setControlState('forward', false);
      }
      continue;
    }
    let timer = null;
    try {
      await Promise.race([
        bot.pathfinder.goto(new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 1.0)),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 2000);
        }),
      ]);
    } catch (_err) {
      stopPathfinder(bot);
    } finally {
      if (timer) clearTimeout(timer);
      stopPathfinder(bot);
    }
  }
}

async function reconcileCollectedDrops(bot, { dropName, beforeCount, targetCount, brokenPositions, abortSignal, config }) {
  const deadline = Date.now() + 8000;
  const attempted = new Set();
  while (!abortSignal?.aborted && Date.now() < deadline) {
    if (countItem(bot, dropName) - beforeCount >= targetCount) break;
    if (evaluateSurvivalState(bot, config).shouldRetreat) break;

    const botPos = bot.entity.position;
    const drops = Object.values(bot.entities || {})
      .filter((e) => {
        if (!e || !e.position || attempted.has(e.id)) return false;
        if (e.name !== 'item' && e.type !== 'object') return false;
        if (e.getDroppedItem?.()?.name !== dropName) return false;
        return botPos.distanceTo(e.position) <= 16 ||
          brokenPositions.some((bp) => bp.distanceTo(e.position) <= 8);
      })
      .sort((a, b) => botPos.distanceTo(a.position) - botPos.distanceTo(b.position));

    if (drops.length === 0) break;
    const drop = drops[0];
    attempted.add(drop.id);
    if (bot.entity.position.distanceTo(drop.position) <= 1.2) {
      await sleep(220);
      continue;
    }
    try {
      await walkWithoutDigging(
        bot,
        new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.8),
        abortSignal,
        Math.min(4000, Math.max(800, deadline - Date.now())),
        { maxDropDown: 2 }
      );
      await sleep(220);
    } catch {
      // Skip unreachable drop and try remaining ones.
    }
  }
  if (!abortSignal?.aborted && countItem(bot, dropName) - beforeCount < targetCount) {
    await sleep(250);
  }
}

async function digBlockReliably(bot, block, config, memoryManager, abortSignal, { targetNames = null, logStands = null } = {}) {
  const pos = block.position.clone();
  if (isCreative(bot)) {
    let clearedBlockers = 0;
    const MAX_CREATIVE_ACCESS_CLEARS = 3;
    for (let accessTry = 0; accessTry <= MAX_CREATIVE_ACCESS_CLEARS; accessTry++) {
      try {
        await reachBuildTarget(bot, pos, { config, abortSignal });
        break;
      } catch (err) {
        if (!['BUILD_UNREACHABLE', 'FLIGHT_BLOCKED', 'FLIGHT_TIMEOUT', 'FLIGHT_NOT_VERIFIED'].includes(err.code) || accessTry === MAX_CREATIVE_ACCESS_CLEARS) {
          throw err;
        }
        const neighbors = listExposedNeighbors(bot, pos);
        let clearedOne = false;
        for (const candidate of neighbors) {
          if (!NATURAL_ACCESS_BLOCKS.has(candidate.block.name)) continue;
          const perm = checkBlockBreakPermission(bot, candidate.block, config, memoryManager);
          if (!perm.allowed || hasAdjacentHazard(bot, candidate.pos)) continue;
          try {
            await reachBuildTarget(bot, candidate.pos, { config, abortSignal });
            await prepareCreativeBreak(bot);
            const oldName = candidate.block.name;
            await digSingleBlockWithAbort(bot, candidate.block, abortSignal);
            for (let w = 0; w < 4 && bot.blockAt(candidate.pos)?.name === oldName; w++) await sleep(50);
            if (bot.blockAt(candidate.pos)?.name !== oldName) {
              clearedBlockers += 1;
              clearedOne = true;
              break;
            }
          } catch (_clearErr) {
            // Try next natural access blocker
          }
        }
        if (!clearedOne) throw err;
      }
    }
    if (!isCreative(bot)) {
      throw Object.assign(new Error('Creative mode ended; retry using survival tool checks.'), { code: 'GAME_MODE_CHANGED' });
    }
    const current = bot.blockAt(pos);
    if (!current || current.name !== block.name) {
      return { broken: false, clearedBlockers, extraTargetBreaks: 0, reason: 'Block changed before breaking.' };
    }
    await prepareCreativeBreak(bot);
    await digSingleBlockWithAbort(bot, current, abortSignal);
    // Creative normally produces no drops. Verify the actual block, not inventory gains.
    for (let attempt = 0; attempt < 4; attempt++) {
      if (abortSignal?.aborted) throw Object.assign(new Error('Mining cancelled.'), { code: 'CANCELLED' });
      const after = bot.blockAt(pos);
      if (after && after.name !== current.name) {
        return { broken: true, clearedBlockers, extraTargetBreaks: 0 };
      }
      await sleep(50);
    }
    return { broken: false, clearedBlockers, extraTargetBreaks: 0, reason: 'Server did not confirm creative block removal.' };
  }
  const originalType = block.type;
  const MAX_OBSTRUCTION_CLEARS = 8;
  let clearedBlockers = 0;
  let extraTargetBreaks = 0;

  if (logStands) await walkToHarvestStand(bot, pos, logStands, abortSignal);
  else await moveWithinDigReach(bot, pos, config, memoryManager, abortSignal);

  // Never dig blindly through walls: clear permitted obstructing blocks in front,
  // stepping into cleared pockets so buried/diagonal veins don't get stuck after 3 blocks.
  for (let clearAttempt = 0; !logStands && clearAttempt < MAX_OBSTRUCTION_CLEARS; clearAttempt++) {
    const sight = inspectSightline(bot, pos);
    const blocker = sight.blocker;
    if (!blocker || blocker.position.equals(pos)) break;

    const blockerDist = bot.entity.position.distanceTo(blocker.position.offset(0.5, 0.5, 0.5));
    if (blockerDist > 4.4 && typeof bot.pathfinder?.goto === 'function') {
      let stepTimer = null;
      try {
        await Promise.race([
          bot.pathfinder.goto(new goals.GoalNear(blocker.position.x, blocker.position.y, blocker.position.z, 2)),
          new Promise((_, reject) => {
            stepTimer = setTimeout(() => reject(new Error('Blocker approach timed out')), 2500);
          }),
        ]);
      } catch (_err) {
        stopPathfinder(bot);
      } finally {
        if (stepTimer) clearTimeout(stepTimer);
      }
    }

    const perm = checkBlockBreakPermission(bot, blocker, config, memoryManager);
    if (!perm.allowed) {
      return {
        broken: false,
        clearedBlockers,
        extraTargetBreaks,
        reason: `Target at (${pos.x}, ${pos.y}, ${pos.z}) is blocked by protected ${blocker.name} at (${blocker.position.x}, ${blocker.position.y}, ${blocker.position.z}): ${perm.reason}`,
      };
    }
    const hazard = hasAdjacentHazard(bot, blocker.position);
    if (hazard) {
      return {
        broken: false,
        clearedBlockers,
        extraTargetBreaks,
        reason: `Front block ${blocker.name} has hazard: ${hazard}`,
      };
    }

    const blockerPos = blocker.position.clone();
    const blockerType = blocker.type;
    const blockerName = blocker.name;
    await digSingleBlockWithAbort(bot, blocker, abortSignal, { aimPoint: sight.blockerAim });
    await sleep(140);

    const blockerAfter = bot.blockAt(blockerPos);
    if (blockerAfter && blockerAfter.type === blockerType) {
      return {
        broken: false,
        clearedBlockers,
        extraTargetBreaks,
        reason: `Obstructing ${blocker.name} at (${blockerPos.x}, ${blockerPos.y}, ${blockerPos.z}) did not break.`,
      };
    }

    clearedBlockers += 1;
    if (targetNames && targetNames.has(blockerName)) {
      extraTargetBreaks += 1;
      await pickupDropsNear(bot, blockerPos, 4, abortSignal);
    }

    // Step closer after clearing every 3 blocks so diagonal ceiling/floor corners don't keep blocking
    if (
      clearedBlockers % 3 === 0 &&
      bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 4.2 &&
      typeof bot.pathfinder?.goto === 'function'
    ) {
      let advanceTimer = null;
      try {
        await Promise.race([
          bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 1.8)),
          new Promise((_, reject) => {
            advanceTimer = setTimeout(() => reject(new Error('Pocket advance timed out')), 2000);
          }),
        ]);
      } catch (_err) {
        stopPathfinder(bot);
      } finally {
        if (advanceTimer) clearTimeout(advanceTimer);
      }
    }
  }

  const finalSight = inspectSightline(bot, pos);
  if (finalSight.blocker) {
    return {
      broken: false,
      clearedBlockers,
      extraTargetBreaks,
      reason: `Block at (${pos.x}, ${pos.y}, ${pos.z}) is still obstructed by ${finalSight.blocker.name} at (${finalSight.blocker.position.x}, ${finalSight.blocker.position.y}, ${finalSight.blocker.position.z}).`,
    };
  }

  const current = bot.blockAt(pos);
  if (!current || current.type !== originalType || current.name === 'air') {
    return {
      broken: extraTargetBreaks > 0,
      clearedBlockers,
      extraTargetBreaks,
      reason: 'Block disappeared before digging',
    };
  }

  const digging = await digSingleBlockWithAbort(bot, current, abortSignal, { aimPoint: finalSight.aimPoint });

  // Brief wait for server block break confirmation + item entity spawn
  await sleep(160);
  const after = bot.blockAt(pos);
  if (after && after.type === originalType) {
    return {
      broken: false,
      clearedBlockers,
      extraTargetBreaks,
      reason: `Block ${current.name} at (${pos.x}, ${pos.y}, ${pos.z}) did not break (server rollback, spawn protection, or out of reach).`,
    };
  }

  await pickupDropsNear(bot, pos, 5, abortSignal, logStands ? getTargetDropItemName(block.name) : null);
  return { broken: true, clearedBlockers, extraTargetBreaks, digging };
}

function createMiningTools({ config, memoryManager, logger }) {
  return [
    {
      name: 'mine_block',
      category: 'mining',
      description: 'Break a single block at coordinates or nearest blockType. Creative needs no mining tool and flies into reach; it normally yields no item drops. Survival requires a harvest-capable tool.',
      parameters: {
        type: 'object',
        properties: {
          blockType: { type: 'string', description: 'Block name if mining nearest matching block.' },
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
          authorizedStructureBreak: {
            type: 'boolean',
            default: false,
            description: 'Set true only when explicitly authorized by user to break a protected structure block.',
          },
        },
        additionalProperties: false,
      },
      async execute({ blockType, x, y, z, authorizedStructureBreak = false }, { bot, abortSignal, backgroundSurvival }) {
        let block = null;
        if (x !== undefined && y !== undefined && z !== undefined) {
          block = bot.blockAt(new Vec3(x, y, z));
        } else if (blockType) {
          const targetName = normalizeMinecraftName(blockType);
          const id = bot.registry.blocksByName[targetName]?.id;
          if (id === undefined) {
            return { ok: false, errorCode: 'UNKNOWN_BLOCK_TYPE', error: `Unknown block type "${blockType}".` };
          }
          block = bot.findBlock({ matching: id, maxDistance: 48 });
        } else {
          return {
            ok: false,
            errorCode: 'INVALID_ARGUMENTS',
            error: 'Provide either coordinates (x, y, z) or blockType.',
          };
        }

        if (!block || block.name === 'air') {
          return {
            ok: false,
            errorCode: 'BLOCK_NOT_FOUND',
            error: `Target block ${blockType || `at (${x}, ${y}, ${z})`} not found nearby.`,
          };
        }

        const perm = checkBlockBreakPermission(bot, block, config, memoryManager, {
          authorizedStructureBreak,
        });
        if (!perm.allowed) {
          return { ok: false, errorCode: 'BREAK_NOT_PERMITTED', error: perm.reason };
        }

        const hazard = hasAdjacentHazard(bot, block.position);
        if (hazard) {
          return { ok: false, errorCode: 'HAZARD_DETECTED', error: hazard };
        }

        try {
          await equipBestToolForBlock(bot, block, { requireHarvest: true });
        } catch (toolErr) {
          return {
            ok: false,
            errorCode: toolErr.code || 'INSUFFICIENT_TOOL_TIER',
            error: `Cannot ${isCreative(bot) ? 'break' : 'harvest'} ${block.name}: ${toolErr.message}`,
          };
        }

        if (abortSignal?.aborted) {
          return { ok: false, errorCode: 'CANCELLED', error: 'Mining cancelled.' };
        }

        const pos = block.position.clone();
        const minedName = block.name;
        const dropName = getTargetDropItemName(minedName);
        const checkedHarvest = Boolean(!isCreative(bot) && (backgroundSurvival || /_(log|wood|stem|hyphae)$/.test(minedName)));
        const beforeDropCount = checkedHarvest ? countItem(bot, dropName) : 0;
        if (checkedHarvest && navigationFailure(bot, 'harvest', pos)) {
          return { ok: false, errorCode: 'RECENT_ROUTE_FAILURE', error: 'This block recently failed from nearby. Choose another trunk or approach from a different location.' };
        }
        const stands = checkedHarvest ? (logReachableFrom(bot, pos) ? [] : logApproaches(bot, pos)) : null;
        let digResult;
        try {
          digResult = await digBlockReliably(bot, block, config, memoryManager, abortSignal, { logStands: stands });
        } catch (error) {
          if (checkedHarvest && !abortSignal?.aborted) rememberNavigationFailure(bot, 'harvest', pos, error.code || 'HARVEST_FAILED');
          if (!checkedHarvest || !/block not in view/i.test(error.message)) throw error;
          return { ok: false, errorCode: 'HARVEST_OUT_OF_VIEW', error: 'The target lost its clear sightline before digging.' };
        }
        if (!digResult.broken) {
          if (checkedHarvest && !abortSignal?.aborted) rememberNavigationFailure(bot, 'harvest', pos, 'DIG_FAILED');
          return {
            ok: false,
            errorCode: 'DIG_FAILED',
            error: digResult.reason,
          };
        }

        let collectedGain;
        let missingDrops;
        if (checkedHarvest) {
          collectedGain = countItem(bot, dropName) - beforeDropCount;
          if (collectedGain < 1 && !abortSignal?.aborted) {
            await pickupDropsNear(bot, pos, 8, abortSignal, dropName);
            collectedGain = countItem(bot, dropName) - beforeDropCount;
          }
          missingDrops = Math.max(0, 1 - collectedGain);
        }

        return {
          ok: true,
          minedBlock: minedName,
          ...(checkedHarvest ? { dropItem: dropName, collectedGain, missingDrops, pickupAttempted: collectedGain >= 1 } : {}),
          ...(isCreative(bot) ? { dropsExpected: false, source: 'creative_destruction' } : {}),
          position: { x: pos.x, y: pos.y, z: pos.z },
          digging: digResult.digging,
        };
      },
    },
    {
      name: 'collect_blocks',
      category: 'mining',
      description: 'In survival, mine and collect resource blocks. Creative destruction yields no resources: use creative_get_item for items or excavate_pattern/edit_structure to clear blocks.',
      timeoutMs: config.safety.maxMiningDurationMs + 15000,
      parameters: {
        type: 'object',
        properties: {
          blockType: {
            type: 'string',
            description: 'Minecraft block type (e.g. oak_log, spruce_log, iron_ore, coal_ore, stone).',
          },
          count: {
            type: 'integer',
            minimum: 1,
            maximum: 128,
            default: 8,
          },
          maxDistance: {
            type: 'integer',
            minimum: 8,
            maximum: 96,
            default: 48,
          },
          finishVein: { type: 'boolean', default: true, description: 'Finish the active connected ore vein, up to 32 extra ores within the time/safety budget. False collects only the requested block count.' },
        },
        required: ['blockType'],
        additionalProperties: false,
      },
      async execute({ blockType, count = 8, maxDistance = 48, finishVein = true }, { bot, abortSignal }) {
        if (isCreative(bot)) {
          return {
            ok: false,
            errorCode: 'CREATIVE_NO_DROPS',
            error: 'Creative breaking normally produces no item drops. Use creative_get_item to select resources, or excavate_pattern/edit_structure for intentional clearing.',
          };
        }
        const targetBlock = normalizeMinecraftName(blockType);
        const candidates = [targetBlock];
        if (targetBlock.endsWith('_ore') && !targetBlock.startsWith('deepslate_')) {
          candidates.push(`deepslate_${targetBlock}`);
        }

        const ids = candidates
          .map((n) => bot.registry.blocksByName[n]?.id)
          .filter((id) => id !== undefined);

        if (ids.length === 0) {
          return { ok: false, errorCode: 'UNKNOWN_BLOCK_TYPE', error: `Unknown block type "${blockType}".` };
        }

        const dropName = getTargetDropItemName(targetBlock);
        const startTime = Date.now();
        const maxDuration = config.safety.maxMiningDurationMs;
        // Stop cleanly ~6s before hard ToolRegistry timeout so minedCount is always returned
        const softDeadlineMs = maxDuration > 20000 ? maxDuration - 6000 : maxDuration;
        const beforeCount = countItem(bot, dropName);

        if (bot?.targetDigBlock && typeof bot.stopDigging === 'function') {
          try {
            bot.stopDigging();
          } catch (_err) {
            // Ignore
          }
        }

        const miningController = new AbortController();
        const onParentAbort = () => miningController.abort();
        if (abortSignal) {
          if (abortSignal.aborted) miningController.abort();
          else abortSignal.addEventListener('abort', onParentAbort, { once: true });
        }
        const softTimer = setTimeout(() => miningController.abort(), maxDuration);
        const loopSignal = miningController.signal;

        let minedCount = 0;
        let consecutiveFailures = 0;
        let stopReason = null;
        const skippedCoords = new Set();
        const failedClusterCenters = [];
        const brokenPositions = [];
        const unreachableMap = getBotUnreachableMap(bot);
        const isLogBlock = targetBlock.endsWith('_log') || targetBlock.endsWith('_stem');
        const candidateSet = new Set(candidates);
        const completeOreVein = finishVein && targetBlock.endsWith('_ore');
        const activeVein = new Map();
        const accessFailures = [];
        let lastDigging;
        let veinDiscoveryLimited = false;
        let veinQueue = [];

        const quarantineUnreachableCluster = (failedPos, cooldownMs) => {
          if (!failedPos) return;
          const fKey = `${failedPos.x},${failedPos.y},${failedPos.z}`;
          skippedCoords.add(fKey);
          markCoordUnreachable(bot, failedPos, cooldownMs);
          memoryManager?.experienceBrain?.smartBrain?.markUnreachableTarget?.(failedPos, 'COLLECT_UNREACHABLE', cooldownMs);
          failedClusterCenters.push(failedPos.clone());

          if (veinQueue.length > 0) {
            const currentPos = bot.entity?.position;
            const kept = [];
            for (const qPos of veinQueue) {
              const qKey = `${qPos.x},${qPos.y},${qPos.z}`;
              const nearFailed = qPos.distanceTo(failedPos) <= 4.5;
              const withinDirectReach = currentPos ? currentPos.distanceTo(qPos.offset(0.5, 0.5, 0.5)) <= 4.2 : false;
              if (nearFailed && !withinDirectReach) {
                skippedCoords.add(qKey);
                markCoordUnreachable(bot, qPos, cooldownMs);
              } else {
                kept.push(qPos);
              }
            }
            veinQueue = kept;
          }
        };

        try {
          while (minedCount < count || (completeOreVein && veinQueue.length > 0 && minedCount < count + 32)) {
            if (abortSignal?.aborted) {
              stopReason = 'CANCELLED';
              break;
            }
            if (Date.now() - startTime >= softDeadlineMs || loopSignal.aborted) {
              stopReason = 'MAX_MINING_DURATION_EXCEEDED';
              break;
            }

          const survival = evaluateSurvivalState(bot, config);
          if (survival.shouldRetreat) {
            stopReason = 'SURVIVAL_EMERGENCY';
            break;
          }

          if (summarizeInventory(bot).isFull && countItem(bot, dropName) === 0) {
            stopReason = 'INVENTORY_FULL';
            break;
          }

          const botPos = bot.entity.position;
          let block = null;
          let logStands = null;

          // 1. Continue mining the active connected vein (Veinminer BFS order) before jumping elsewhere
          while (veinQueue.length > 0 && !block) {
            const nextPos = veinQueue.shift();
            const key = `${nextPos.x},${nextPos.y},${nextPos.z}`;
            if (skippedCoords.has(key) || unreachableMap.has(key)) continue;
            const candidate = bot.blockAt(nextPos);
            if (!candidate || !candidateSet.has(candidate.name)) continue;
            const perm = checkBlockBreakPermission(bot, candidate, config, memoryManager);
            if (!perm.allowed || hasAdjacentHazard(bot, candidate.position)) {
              skippedCoords.add(key);
              continue;
            }
            block = candidate;
          }

          // 2. When active vein is finished, pick the best reachable seed block and expand its vein
          if (!block) {
            if (minedCount >= count) break;
            const positions = bot.findBlocks({
              matching: ids,
              maxDistance,
              count: 128,
            });

            const ranked = [];
            for (const p of positions) {
              const key = `${p.x},${p.y},${p.z}`;
              if (skippedCoords.has(key) || unreachableMap.has(key)) continue;
              if (isLogBlock && navigationFailure(bot, 'harvest', p)) {
                skippedCoords.add(key);
                continue;
              }
              if (
                failedClusterCenters.some((c) => p.distanceTo(c) <= 3.5) &&
                botPos.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.2
              ) {
                skippedCoords.add(key);
                continue;
              }
              const candidate = bot.blockAt(p);
              if (!candidate || candidate.name === 'air') continue;
              const perm = checkBlockBreakPermission(bot, candidate, config, memoryManager);
              if (!perm.allowed) {
                skippedCoords.add(key);
                continue;
              }
              if (hasAdjacentHazard(bot, candidate.position)) {
                skippedCoords.add(key);
                continue;
              }
              ranked.push({
                candidate,
                score: scoreBlockCandidate(bot, p, botPos, isLogBlock),
              });
            }

            ranked.sort((a, b) => a.score - b.score);
            if (ranked.length > 1 && bot.pathfinder?.getPathFromTo) {
              const blocks = preferWalkableBlocks(bot, ranked.slice(0, 3).map(row => row.candidate), isLogBlock ? 'wood' : 'ore');
              ranked.splice(0, blocks.length, ...blocks.map(candidate => ({ candidate })));
            }
            let seedBlock = ranked[0]?.candidate;
            if (isLogBlock) {
              // Take visible trunk blocks from the current spot first. Search
              // supported footing for a fresh target instead of following a
              // connected trunk upward where there is nowhere to stand.
              seedBlock = ranked.find(({ candidate }) => logReachableFrom(bot, candidate.position))?.candidate;
              if (seedBlock) logStands = [];
              else {
                for (const { candidate } of ranked) {
                  const stands = logApproaches(bot, candidate.position);
                  if (!stands.length) continue;
                  seedBlock = candidate;
                  logStands = stands;
                  break;
                }
              }
            }

            if (!seedBlock) {
              if (isLogBlock && ranked.length > 0 && accessFailures.length === 0) {
                const nearest = ranked[0].candidate.position;
                const dy = Math.round(nearest.y - botPos.y);
                accessFailures.push({
                  position: { x: nearest.x, y: nearest.y, z: nearest.z },
                  code: dy > 6 ? 'LOG_ABOVE_GROUND' : 'NO_SUPPORTED_FOOTING',
                  reason: dy > 6
                    ? `Nearest ${targetBlock} at (${nearest.x}, ${nearest.y}, ${nearest.z}) is ${dy} blocks above the bot (y=${Math.round(botPos.y)}). All ${ranked.length} candidate logs lack reachable footing.`
                    : `Found ${ranked.length} ${targetBlock} block(s), but none had supported ground footing with a clear sightline.`,
                });
              }
              stopReason = minedCount === 0
                ? (ranked.length || skippedCoords.size || unreachableMap.size ? 'NO_REACHABLE_BLOCKS' : 'RESOURCE_NOT_FOUND')
                : 'VEIN_DEPLETED';
              break;
            }

            if (isLogBlock) {
              block = seedBlock;
            } else {
              // Expand connected 3D vein using Veinminer layered flood-fill
              const remainingNeeded = count - minedCount;
              const veinHits = findConnectedVein({
                origin: seedBlock.position,
                targetNames: candidateSet,
                getBlockName: (p) => bot.blockAt(p)?.name || null,
                searchRadius: 1,
                maxChain: completeOreVein ? 64 : Math.min(48, remainingNeeded + 8),
                isEligible: (p) => {
                  const key = `${p.x},${p.y},${p.z}`;
                  if (skippedCoords.has(key) || unreachableMap.has(key)) return false;
                  const blk = bot.blockAt(p);
                  if (!blk || !candidateSet.has(blk.name)) return false;
                  const perm = checkBlockBreakPermission(bot, blk, config, memoryManager);
                  return perm.allowed && !hasAdjacentHazard(bot, p);
                },
              });

              // Preserve BFS distance layers, ordering within each layer by reachability (lower logs/closer first)
              veinHits.sort((a, b) => {
                if (a.distance !== b.distance) return a.distance - b.distance;
                return scoreBlockCandidate(bot, a.pos, botPos, isLogBlock) - scoreBlockCandidate(bot, b.pos, botPos, isLogBlock);
              });

              if (veinHits.length > 0) {
                veinDiscoveryLimited = completeOreVein && veinHits.length === 64;
                activeVein.clear();
                for (const hit of veinHits) activeVein.set(`${hit.pos.x},${hit.pos.y},${hit.pos.z}`, hit.pos);
                block = bot.blockAt(veinHits[0].pos) || seedBlock;
                veinQueue = veinHits.slice(1).map((h) => h.pos);
              } else {
                block = seedBlock;
              }
            }
          }

          // Check tool tier before digging
          try {
            await equipBestToolForBlock(bot, block, { requireHarvest: true });
          } catch (toolErr) {
            return {
              ok: false,
              errorCode: 'INSUFFICIENT_TOOL_TIER',
              error: `Need a better mining tool for "${block.name}": ${toolErr.message}`,
              minedCount,
              collectedItems: countItem(bot, dropName) - beforeCount,
            };
          }

          try {
            const digRes = await digBlockReliably(bot, block, config, memoryManager, loopSignal, {
              targetNames: candidateSet,
              logStands,
            });
            if (digRes.digging) lastDigging = digRes.digging;
            if (digRes.extraTargetBreaks > 0) {
              minedCount += digRes.extraTargetBreaks;
            }
            if (digRes.broken) {
              if (digRes.reason !== 'Block disappeared before digging') {
                minedCount += 1;
                brokenPositions.push(block.position.clone());
              }
              consecutiveFailures = 0;
            } else {
              const isBedrockBlocked = /bedrock/i.test(digRes.reason || '');
              const cooldownMs = isBedrockBlocked
                ? 300000
                : digRes.clearedBlockers > 0
                  ? 8000
                  : UNREACHABLE_COOLDOWN_MS;
              if (digRes.clearedBlockers === 0 && !isLogBlock) {
                quarantineUnreachableCluster(block.position, cooldownMs);
              } else {
                const key = `${block.position.x},${block.position.y},${block.position.z}`;
                skippedCoords.add(key);
                markCoordUnreachable(bot, block.position, cooldownMs);
              }
              consecutiveFailures += 1;
              logger?.debug?.(`Skipping block at ${block.position}: ${digRes.reason}`);
            }
          } catch (err) {
            if (abortSignal?.aborted) {
              stopReason = 'CANCELLED';
              break;
            }
            if (loopSignal.aborted) {
              stopReason = 'MAX_MINING_DURATION_EXCEEDED';
              break;
            }
            const cooldownMs = /bedrock/i.test(err?.message || '') ? 300000 : UNREACHABLE_COOLDOWN_MS;
            if (accessFailures.length < 8) accessFailures.push({ position: { x: block.position.x, y: block.position.y, z: block.position.z }, code: err.code || 'MINING_PATH_FAILED', reason: err.message });
            if (isLogBlock) {
              skippedCoords.add(`${block.position.x},${block.position.y},${block.position.z}`);
              markCoordUnreachable(bot, block.position, cooldownMs);
              rememberNavigationFailure(bot, 'harvest', block.position, err.code || 'HARVEST_FAILED');
            } else {
              quarantineUnreachableCluster(block.position, cooldownMs);
            }
            consecutiveFailures += 1;
            logger?.debug?.(`Skipping unreachable ${block.name} at ${block.position}: ${err.message}`);
          }

          if (minedCount === 0 && consecutiveFailures >= 4) {
            stopReason = 'NO_REACHABLE_BLOCKS';
            break;
          }
          if (minedCount > 0 && consecutiveFailures >= 3) {
            stopReason = 'NO_MORE_REACHABLE_BLOCKS';
            break;
          }
        }
        } finally {
          clearTimeout(softTimer);
          if (abortSignal) {
            abortSignal.removeEventListener('abort', onParentAbort);
          }
        }

        let gained = countItem(bot, dropName) - beforeCount;
        let dropsRecovered = 0;
        if (minedCount > 0 && gained < minedCount && !abortSignal?.aborted && !evaluateSurvivalState(bot, config).shouldRetreat) {
          const beforeSweep = gained;
          await reconcileCollectedDrops(bot, {
            dropName,
            beforeCount,
            targetCount: minedCount,
            brokenPositions,
            abortSignal,
            config,
          });
          gained = countItem(bot, dropName) - beforeCount;
          dropsRecovered = Math.max(0, gained - beforeSweep);
        }
        const missingDrops = Math.max(0, minedCount - gained);
        if (minedCount === 0) {
          return {
            ok: false,
            errorCode: stopReason || 'RESOURCE_NOT_FOUND',
            error: `Could not collect "${targetBlock}" (${stopReason || 'no reachable blocks found within range'}).`,
            accessFailures,
            nextAction: isLogBlock && stopReason === 'NO_REACHABLE_BLOCKS'
              ? (accessFailures.some(f => f.code === 'LOG_ABOVE_GROUND')
                ? 'You are below the trees. Call go_to_surface before collecting logs or exploring for trees.'
                : 'Look for a lower trunk with clear footing or approach another side of the grove.')
              : accessFailures.length ? 'Use the reported access blocker/current position to continue a safe staircase or find another entrance; a scanned buried ore is not necessarily reachable by walking.' : undefined,
          };
        }

        return {
          ok: true,
          blockType: targetBlock,
          requestedCount: count,
          minedCount,
          dropItem: dropName,
          collectedGain: gained,
          missingDrops,
          ...(dropsRecovered > 0 ? { dropsRecovered } : {}),
          totalInInventory: countItem(bot, dropName),
          partial: minedCount < count || (isLogBlock && gained < minedCount),
          stopReason: stopReason || (isLogBlock && gained < minedCount ? 'DROPS_NOT_COLLECTED' : null),
          ...(completeOreVein ? { veinComplete: !veinDiscoveryLimited && [...activeVein.values()].every(p => !candidateSet.has(bot.blockAt(p)?.name)), veinDiscoveryLimited, remainingVein: [...activeVein.values()].filter(p => candidateSet.has(bot.blockAt(p)?.name)).map(p => ({ x: p.x, y: p.y, z: p.z })) } : {}),
          accessFailures,
          digging: lastDigging,
        };
      },
    },
    {
      name: 'collect_items',
      category: 'mining',
      description: 'Pick up nearby dropped items on the ground within radius.',
      parameters: {
        type: 'object',
        properties: {
          maxDistance: { type: 'number', minimum: 2, maximum: 32, default: 16 },
          itemName: { type: 'string', description: 'Optional filter for item name.' },
        },
        additionalProperties: false,
      },
      async execute({ maxDistance = 16, itemName }, { bot, abortSignal }) {
        const wanted = itemName ? normalizeMinecraftName(itemName) : null;
        const botPos = bot.entity.position;
        const drops = Object.values(bot.entities || {})
          .filter((e) => {
            if (!e || !e.position) return false;
            if (e.name !== 'item' && e.type !== 'object') return false;
            if (wanted && e.getDroppedItem?.()?.name !== wanted) return false;
            return botPos.distanceTo(e.position) <= maxDistance;
          })
          .sort((a, b) => botPos.distanceTo(a.position) - botPos.distanceTo(b.position));

        if (drops.length === 0) {
          return {
            ok: false,
            errorCode: 'NO_DROPS_NEARBY',
            error: `No dropped items found within ${maxDistance} blocks.`,
          };
        }

        let collected = 0;
        for (const drop of drops.slice(0, 12)) {
          if (abortSignal?.aborted) break;
          if (!bot.entities[drop.id]) continue;
          try {
            await navigateMiningGoal(
              bot,
              new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.8),
              abortSignal,
              { maxMs: 8000, stallMs: 4500 }
            );
            collected += 1;
          } catch (_err) {
            // Skip unreachable drop
          }
        }

        return {
          ok: collected > 0,
          attempted: Math.min(drops.length, 12),
          collectedLocations: collected,
          filter: itemName || null,
        };
      },
    },
    {
      name: 'excavate_pattern',
      category: 'mining',
      description: 'Veinminer-style structured excavation: dig a staircase (stairs_down/stairs_up), rectangular tunnel, flat clearing pad, or connected ore/log vein.',
      timeoutMs: config.safety.maxMiningDurationMs + 5000,
      parameters: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            enum: ['stairs_down', 'stairs_up', 'tunnel', 'flat', 'vein'],
            default: 'tunnel',
          },
          direction: {
            type: 'string',
            enum: ['north', 'south', 'east', 'west'],
            default: 'north',
          },
          width: { type: 'integer', minimum: 1, maximum: 5, default: 1 },
          height: { type: 'integer', minimum: 1, maximum: 5, default: 2 },
          depth: { type: 'integer', minimum: 1, maximum: 24, default: 8 },
          maxBlocks: { type: 'integer', minimum: 1, maximum: 96, default: 32 },
          blockType: {
            type: 'string',
            description: 'Optional block filter (used for vein pattern or selective flat clearing).',
          },
        },
        additionalProperties: false,
      },
      async execute(
        { pattern = 'tunnel', direction = 'north', width = 1, height = 2, depth = 8, maxBlocks = 32, blockType },
        { bot, abortSignal }
      ) {
        const feet = bot.entity.position.floored();
        const { drill } = getHeadingVectors(direction);
        const startTime = Date.now();
        const maxDuration = config.safety.maxMiningDurationMs;
        let minedCount = 0;
        let stopReason = null;

        if (pattern === 'vein') {
          if (!blockType) {
            return {
              ok: false,
              errorCode: 'INVALID_ARGUMENTS',
              error: 'Provide blockType when using pattern="vein".',
            };
          }
          const targetName = normalizeMinecraftName(blockType);
          const candidateNames = [targetName];
          if (targetName.endsWith('_ore') && !targetName.startsWith('deepslate_')) {
            candidateNames.push(`deepslate_${targetName}`);
          }
          const ids = candidateNames.map((n) => bot.registry.blocksByName[n]?.id).filter((id) => id !== undefined);
          if (ids.length === 0) {
            return { ok: false, errorCode: 'UNKNOWN_BLOCK_TYPE', error: `Unknown block type "${blockType}".` };
          }
          const seed = bot.findBlock({ matching: ids, maxDistance: 32 });
          if (!seed) {
            return { ok: false, errorCode: 'RESOURCE_NOT_FOUND', error: `No "${targetName}" found within 32 blocks.` };
          }
          const targetSet = new Set(candidateNames);
          const isLog = targetName.endsWith('_log') || targetName.endsWith('_stem');
          const hits = findConnectedVein({
            origin: seed.position,
            targetNames: targetSet,
            getBlockName: (p) => bot.blockAt(p)?.name || null,
            searchRadius: isLog ? 2 : 1,
            maxChain: maxBlocks,
          });
          for (const h of hits) {
            if (abortSignal?.aborted || Date.now() - startTime > maxDuration || minedCount >= maxBlocks) break;
            const blk = bot.blockAt(h.pos);
            if (!blk || !targetSet.has(blk.name)) continue;
            const perm = checkBlockBreakPermission(bot, blk, config, memoryManager);
            if (!perm.allowed || hasAdjacentHazard(bot, h.pos)) continue;
            try {
              await equipBestToolForBlock(bot, blk, { requireHarvest: true });
            } catch (toolErr) {
              return { ok: false, errorCode: 'INSUFFICIENT_TOOL_TIER', error: toolErr.message, minedCount };
            }
            const res = await digBlockReliably(bot, blk, config, memoryManager, abortSignal, {
              targetNames: targetSet,
            }).catch(() => ({ broken: false }));
            if (res.extraTargetBreaks > 0) minedCount += res.extraTargetBreaks;
            if (res.broken && res.reason !== 'Block disappeared before digging') minedCount += 1;
          }
          return {
            ok: minedCount > 0,
            pattern,
            blockType: targetName,
            minedCount,
            veinDiscovered: hits.length,
          };
        }

        if (pattern === 'flat') {
          const targetSet = blockType ? new Set([normalizeMinecraftName(blockType)]) : null;
          const layers = flatStrategyLayers({
            origin: feet.plus(drill),
            surface: 'up',
            targetNames: targetSet,
            getBlockName: (p) => bot.blockAt(p)?.name || null,
            maxChain: maxBlocks,
          });
          for (const layer of layers) {
            if (minedCount >= maxBlocks || abortSignal?.aborted || Date.now() - startTime > maxDuration) break;
            for (const p of layer) {
              if (minedCount >= maxBlocks || abortSignal?.aborted) break;
              for (const dy of [1, 0]) {
                const clearPos = p.offset(0, dy, 0);
                const blk = bot.blockAt(clearPos);
                if (!blk || blk.boundingBox === 'empty') continue;
                if (targetSet && !targetSet.has(blk.name)) continue;
                const perm = checkBlockBreakPermission(bot, blk, config, memoryManager);
                if (!perm.allowed || hasAdjacentHazard(bot, clearPos)) continue;
                try {
                  await equipBestToolForBlock(bot, blk, { requireHarvest: true });
                } catch (toolErr) {
                  return { ok: false, errorCode: 'INSUFFICIENT_TOOL_TIER', error: toolErr.message, minedCount };
                }
                const res = await digBlockReliably(bot, blk, config, memoryManager, abortSignal).catch(() => ({ broken: false }));
                if (res.broken) minedCount += 1;
              }
            }
          }
          return { ok: true, pattern, direction, minedCount };
        }

        // Tunnel / Stairs Down / Stairs Up
        const stairsStep = pattern === 'stairs_down' ? -1 : pattern === 'stairs_up' ? 1 : 0;
        const effectiveHeight = stairsStep !== 0 ? Math.max(3, height) : Math.max(2, height);
        const startOrigin = feet.plus(drill).offset(0, stairsStep < 0 ? -1 : stairsStep > 0 ? 1 : 0, 0);
        const layers = tunnelLikeStrategyLayers({
          origin: startOrigin,
          heading: direction,
          width,
          height: effectiveHeight,
          depthLimit: depth,
          maxChain: maxBlocks,
          stairsStep,
        });

        let stepsAdvanced = 0;
        for (const layer of layers) {
          if (abortSignal?.aborted) {
            stopReason = 'CANCELLED';
            break;
          }
          if (Date.now() - startTime > maxDuration) {
            stopReason = 'MAX_MINING_DURATION_EXCEEDED';
            break;
          }
          if (minedCount >= maxBlocks) {
            stopReason = 'MAX_BLOCKS_REACHED';
            break;
          }
          const survival = evaluateSurvivalState(bot, config);
          if (survival.shouldRetreat) {
            stopReason = 'SURVIVAL_EMERGENCY';
            break;
          }

          // Clear top-down within each slice to avoid gravel/sand dropping mid-slice without notice
          const sortedSlice = [...layer].sort((a, b) => b.y - a.y);
          for (const p of sortedSlice) {
            if (minedCount >= maxBlocks || abortSignal?.aborted) break;
            const blk = bot.blockAt(p);
            if (!blk || blk.boundingBox === 'empty') continue;
            const perm = checkBlockBreakPermission(bot, blk, config, memoryManager);
            if (!perm.allowed) {
              stopReason = 'BREAK_NOT_PERMITTED';
              break;
            }
            const hazard = hasAdjacentHazard(bot, p);
            if (hazard) {
              stopReason = 'HAZARD_DETECTED';
              break;
            }
            try {
              await equipBestToolForBlock(bot, blk, { requireHarvest: true });
            } catch (toolErr) {
              return { ok: false, errorCode: 'INSUFFICIENT_TOOL_TIER', error: toolErr.message, minedCount, stepsAdvanced };
            }
            const res = await digBlockReliably(bot, blk, config, memoryManager, abortSignal).catch(() => ({ broken: false }));
            if (res.broken) minedCount += 1;
          }
          if (stopReason) break;

          // Step safely into center-bottom of cleared slice if solid floor exists underneath
          if (layer.length > 0) {
            const minY = Math.min(...layer.map((p) => p.y));
            const centerX = Math.round(layer.reduce((s, p) => s + p.x, 0) / layer.length);
            const centerZ = Math.round(layer.reduce((s, p) => s + p.z, 0) / layer.length);
            if (isCreative(bot)) {
              try {
                await flyTo(bot, new Vec3(centerX + 0.5, minY, centerZ + 0.5), {
                  abortSignal,
                  maxDistance: config.safety.maxNavigationDistance,
                });
                stepsAdvanced += 1;
              } catch (err) {
                stopReason = err.code || 'FLIGHT_BLOCKED';
                break;
              }
              continue;
            }
            const floorCheck = bot.blockAt(new Vec3(centerX, minY - 1, centerZ));
            if (floorCheck && floorCheck.boundingBox === 'block') {
              let stepTimer = null;
              try {
                await Promise.race([
                  bot.pathfinder.goto(new goals.GoalBlock(centerX, minY, centerZ)),
                  new Promise((_, reject) => {
                    stepTimer = setTimeout(() => reject(new Error('Step timed out')), 3500);
                  }),
                ]);
                stepsAdvanced += 1;
              } catch (_err) {
                stopPathfinder(bot);
              } finally {
                if (stepTimer) clearTimeout(stepTimer);
              }
            } else {
              stopReason = 'CAVERN_OR_DROP_AHEAD';
              break;
            }
          }
        }

        const endPos = bot.entity.position;
        return {
          ok: minedCount > 0 || stepsAdvanced > 0,
          pattern,
          direction,
          stepsAdvanced,
          minedCount,
          stopReason,
          position: {
            x: Math.round(endPos.x * 10) / 10,
            y: Math.round(endPos.y * 10) / 10,
            z: Math.round(endPos.z * 10) / 10,
          },
        };
      },
    },
  ];
}

module.exports = {
  createMiningTools,
  getTargetDropItemName,
  pickupDropsNear,
  preferWalkableBlocks,
  logReachableFrom,
  logApproaches,
  equipBestToolForBlock,
};
