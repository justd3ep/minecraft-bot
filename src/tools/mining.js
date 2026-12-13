'use strict';

const { Vec3 } = require('vec3');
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
    if (expiresAt <= now) map.delete(k);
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
  const exposedBonus = isBlockExposed(bot, pos) ? 6 : 0;
  const dy = pos.y - Math.floor(botPos.y);
  let verticalPenalty = 0;
  if (dy > 3.5) {
    // Strongly deprioritize high floating/canopy blocks above standing reach
    verticalPenalty = 28 + (dy - 3.5) * 8;
  } else if (isLogBlock && dy < -3) {
    verticalPenalty = 10 + Math.abs(dy + 3) * 3;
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

  // Fallback for lightweight unit-test mock bots without prismarine-block methods
  if (typeof block.digTime !== 'function' || typeof block.canHarvest !== 'function') {
    if (bot.tool && typeof bot.tool.equipForBlock === 'function') {
      await bot.tool.equipForBlock(block, { requireHarvest });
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
  const handAllowed = !requireHarvest || block.canHarvest(null);
  if (handAllowed && (emptySlots >= 1 || currentHand == null)) {
    candidates.push(null);
  }

  const harvestable = requireHarvest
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

async function tunnelTowardTarget(bot, targetPos, config, memoryManager, abortSignal) {
  for (let step = 0; step < 12; step++) {
    if (abortSignal?.aborted) throw new Error('Cancelled');
    const currentPos = bot.entity.position;
    const dist = currentPos.distanceTo(targetPos.offset(0.5, 0.5, 0.5));
    if (dist <= 4.2) return;

    const dx = targetPos.x + 0.5 - currentPos.x;
    const dy = targetPos.y - Math.floor(currentPos.y);
    const dz = targetPos.z + 0.5 - currentPos.z;

    let stepX = 0;
    let stepZ = 0;
    if (Math.abs(dx) >= Math.abs(dz)) {
      stepX = dx > 0 ? 1 : -1;
    } else {
      stepZ = dz > 0 ? 1 : -1;
    }

    const feet = currentPos.floored();
    const stepY = Math.abs(dx) < 1.2 && Math.abs(dz) < 1.2 ? (dy > 0 ? 1 : dy < 0 ? -1 : 0) : 0;
    const nextFeet = feet.offset(stepX, stepY, stepZ);

    const blocksToClear = [nextFeet.offset(0, 1, 0), nextFeet];
    if (stepY > 0) blocksToClear.unshift(feet.offset(0, 2, 0));

    for (const digPos of blocksToClear) {
      if (digPos.equals(targetPos)) continue;
      const blk = bot.blockAt(digPos);
      if (!blk || blk.boundingBox === 'empty') continue;
      const perm = checkBlockBreakPermission(bot, blk, config, memoryManager);
      if (!perm.allowed) throw new Error(perm.reason);
      const hazard = hasAdjacentHazard(bot, digPos);
      if (hazard) throw new Error(hazard);

      await equipBestToolForBlock(bot, blk, { requireHarvest: true });
      await bot.lookAt(digPos.offset(0.5, 0.5, 0.5), true);
      await bot.dig(blk, true);
    }

    // Walk onto cleared space
    const walkTarget = nextFeet.offset(0.5, 0, 0.5);
    await bot.lookAt(walkTarget.offset(0, 1, 0), true);
    bot.setControlState('forward', true);
    await sleep(320);
    bot.setControlState('forward', false);
  }
}

function findBlockingBlock(bot, targetPos) {
  if (!bot?.entity?.position || typeof bot.blockAt !== 'function') return null;
  const targetBlk = bot.blockAt(targetPos);
  if (typeof bot.canSeeBlock === 'function' && targetBlk && bot.canSeeBlock(targetBlk)) {
    return null;
  }

  const eyeHeight = Number(bot.entity.eyeHeight) || 1.62;
  const eyePos = bot.entity.position.offset(0, eyeHeight, 0);
  const targetCenter = targetPos.offset(0.5, 0.5, 0.5);

  if (typeof bot.world?.raycast === 'function') {
    const sampleOffsets = [
      new Vec3(0.5, 0.5, 0.5),
      new Vec3(0.5, 0.95, 0.5),
      new Vec3(0.5, 0.05, 0.5),
      new Vec3(0.95, 0.5, 0.5),
      new Vec3(0.05, 0.5, 0.5),
      new Vec3(0.5, 0.5, 0.95),
      new Vec3(0.5, 0.5, 0.05),
    ];
    let firstBlocker = null;
    for (const off of sampleOffsets) {
      const aim = targetPos.plus(off);
      const dir = aim.minus(eyePos);
      const dist = dir.norm();
      if (dist <= 0.01) return null;
      const rayHit = bot.world.raycast(eyePos, dir.scale(1 / dist), dist + 0.25);
      if (rayHit && rayHit.position.equals(targetPos)) {
        return null;
      }
      if (rayHit && !firstBlocker && !rayHit.position.equals(targetPos)) {
        firstBlocker = bot.blockAt(rayHit.position) || rayHit;
      }
    }
    return firstBlocker;
  }

  // Fallback ray sample when world.raycast is absent (e.g. unit-test mocks)
  const delta = targetCenter.minus(eyePos);
  const dist = delta.norm();
  if (dist <= 0.6) return null;
  const step = 0.35;
  const unit = delta.scale(1 / dist);
  for (let d = 0.4; d < dist - 0.52; d += step) {
    const samplePos = eyePos.plus(unit.scale(d)).floored();
    if (samplePos.equals(targetPos)) continue;
    const blk = bot.blockAt(samplePos);
    if (blk && blk.boundingBox !== 'empty' && blk.name !== 'air') {
      return blk;
    }
  }
  return null;
}

async function digSingleBlockWithAbort(bot, blk, abortSignal) {
  const pos = blk.position.clone();
  await equipBestToolForBlock(bot, blk, { requireHarvest: true });
  await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);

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
    const useRaycastFace = typeof bot.world?.raycast === 'function' && blk.boundingBox === 'block';
    if (useRaycastFace) {
      try {
        await bot.dig(blk, true, 'raycast');
      } catch (digErr) {
        // Only retry auto face if line-of-sight is actually clear (handles tiny-hitbox blocks)
        if (!findBlockingBlock(bot, pos) && String(digErr?.message || '').includes('Block not in view')) {
          await bot.dig(blk, true);
        } else {
          throw digErr;
        }
      }
    } else {
      await bot.dig(blk, true);
    }
  } finally {
    if (abortSignal) abortSignal.removeEventListener('abort', onAbortDig);
  }
}

async function moveWithinDigReach(bot, pos, config, memoryManager, abortSignal) {
  const dist = bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5));
  if (dist <= 4.3) {
    if (!findBlockingBlock(bot, pos)) {
      return;
    }
    // Obstructed by a wall/block while within reach: try stepping around it first if world.raycast exists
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
    return;
  }

  let timer = null;
  try {
    await Promise.race([
      bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 3)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Pathfinding to block timed out')), 8000);
      }),
    ]);
  } catch (err) {
    stopPathfinder(bot);
    const dy = Math.abs(pos.y - Math.floor(bot.entity.position.y));
    if (!abortSignal?.aborted && dist <= 16 && dy <= 3) {
      await tunnelTowardTarget(bot, pos, config, memoryManager, abortSignal);
      const finalDist = bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5));
      if (finalDist <= 4.5) return;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (abortSignal?.aborted) {
      stopPathfinder(bot);
    }
  }
}

async function pickupDropsNear(bot, originPos, maxDistance = 5) {
  const drops = Object.values(bot.entities || {})
    .filter((e) => {
      if (!e || !e.position) return false;
      if (e.name !== 'item' && e.type !== 'object') return false;
      return originPos.distanceTo(e.position) <= maxDistance;
    })
    .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));

  for (const drop of drops.slice(0, 3)) {
    if (!bot.entities[drop.id]) continue;
    const dist = bot.entity.position.distanceTo(drop.position);
    if (dist <= 1.6) {
      await sleep(120);
      continue;
    }
    if (dist <= 4.2) {
      try {
        await bot.lookAt(drop.position, true);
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
    }
  }
}

async function digBlockReliably(bot, block, config, memoryManager, abortSignal) {
  const pos = block.position.clone();
  const originalType = block.type;

  await moveWithinDigReach(bot, pos, config, memoryManager, abortSignal);

  // Never dig through walls: clear permitted obstructing blocks in front first
  for (let clearAttempt = 0; clearAttempt < 3; clearAttempt++) {
    const blocker = findBlockingBlock(bot, pos);
    if (!blocker || blocker.position.equals(pos)) break;

    const perm = checkBlockBreakPermission(bot, blocker, config, memoryManager);
    if (!perm.allowed) {
      return {
        broken: false,
        reason: `Target at (${pos.x}, ${pos.y}, ${pos.z}) is blocked by protected ${blocker.name} at (${blocker.position.x}, ${blocker.position.y}, ${blocker.position.z}): ${perm.reason}`,
      };
    }
    const hazard = hasAdjacentHazard(bot, blocker.position);
    if (hazard) {
      return {
        broken: false,
        reason: `Front block ${blocker.name} has hazard: ${hazard}`,
      };
    }

    const blockerPos = blocker.position.clone();
    const blockerType = blocker.type;
    await digSingleBlockWithAbort(bot, blocker, abortSignal);
    await sleep(140);

    const blockerAfter = bot.blockAt(blockerPos);
    if (blockerAfter && blockerAfter.type === blockerType) {
      return {
        broken: false,
        reason: `Obstructing ${blocker.name} at (${blockerPos.x}, ${blockerPos.y}, ${blockerPos.z}) did not break.`,
      };
    }
  }

  const remainingBlocker = findBlockingBlock(bot, pos);
  if (remainingBlocker) {
    return {
      broken: false,
      reason: `Block at (${pos.x}, ${pos.y}, ${pos.z}) is still obstructed by ${remainingBlocker.name} at (${remainingBlocker.position.x}, ${remainingBlocker.position.y}, ${remainingBlocker.position.z}).`,
    };
  }

  const current = bot.blockAt(pos);
  if (!current || current.type !== originalType || current.name === 'air') {
    return { broken: false, reason: 'Block disappeared before digging' };
  }

  await digSingleBlockWithAbort(bot, current, abortSignal);

  // Brief wait for server block break confirmation + item entity spawn
  await sleep(160);
  const after = bot.blockAt(pos);
  if (after && after.type === originalType) {
    return {
      broken: false,
      reason: `Block ${current.name} at (${pos.x}, ${pos.y}, ${pos.z}) did not break (server rollback, spawn protection, or out of reach).`,
    };
  }

  await pickupDropsNear(bot, pos, 5);
  return { broken: true };
}

function createMiningTools({ config, memoryManager, logger }) {
  return [
    {
      name: 'mine_block',
      category: 'mining',
      description: 'Mine a single block at specific coordinates (x, y, z) or the nearest block of blockType.',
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
      async execute({ blockType, x, y, z, authorizedStructureBreak = false }, { bot, abortSignal }) {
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
            errorCode: 'INSUFFICIENT_TOOL_TIER',
            error: `Cannot harvest ${block.name}: ${toolErr.message}`,
          };
        }

        if (abortSignal?.aborted) {
          return { ok: false, errorCode: 'CANCELLED', error: 'Mining cancelled.' };
        }

        const pos = block.position.clone();
        const minedName = block.name;
        const digResult = await digBlockReliably(bot, block, config, memoryManager, abortSignal);
        if (!digResult.broken) {
          return {
            ok: false,
            errorCode: 'DIG_FAILED',
            error: digResult.reason,
          };
        }

        return {
          ok: true,
          minedBlock: minedName,
          position: { x: pos.x, y: pos.y, z: pos.z },
        };
      },
    },
    {
      name: 'collect_blocks',
      category: 'mining',
      description: 'Find, mine, and collect a requested count of resource blocks (e.g. oak_log, iron_ore, cobblestone).',
      timeoutMs: config.safety.maxMiningDurationMs + 5000,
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
        },
        required: ['blockType'],
        additionalProperties: false,
      },
      async execute({ blockType, count = 8, maxDistance = 48 }, { bot, abortSignal }) {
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
        const beforeCount = countItem(bot, dropName);

        let minedCount = 0;
        let consecutiveFailures = 0;
        let stopReason = null;
        const skippedCoords = new Set();
        const unreachableMap = getBotUnreachableMap(bot);
        const isLogBlock = targetBlock.endsWith('_log') || targetBlock.endsWith('_stem');
        const candidateSet = new Set(candidates);
        let veinQueue = [];

        while (minedCount < count) {
          if (abortSignal?.aborted) {
            stopReason = 'CANCELLED';
            break;
          }
          if (Date.now() - startTime > maxDuration) {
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
            const positions = bot.findBlocks({
              matching: ids,
              maxDistance,
              count: 128,
            });

            const ranked = [];
            for (const p of positions) {
              const key = `${p.x},${p.y},${p.z}`;
              if (skippedCoords.has(key) || unreachableMap.has(key)) continue;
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
            const seedBlock = ranked.length > 0 ? ranked[0].candidate : null;

            if (!seedBlock) {
              stopReason = minedCount === 0
                ? (skippedCoords.size > 0 || unreachableMap.size > 0 ? 'NO_REACHABLE_BLOCKS' : 'RESOURCE_NOT_FOUND')
                : 'VEIN_DEPLETED';
              break;
            }

            // Expand connected 3D vein using Veinminer layered flood-fill
            const remainingNeeded = count - minedCount;
            const veinHits = findConnectedVein({
              origin: seedBlock.position,
              targetNames: candidateSet,
              getBlockName: (p) => bot.blockAt(p)?.name || null,
              searchRadius: isLogBlock ? 2 : 1,
              maxChain: Math.min(48, remainingNeeded + 8),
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
              block = bot.blockAt(veinHits[0].pos) || seedBlock;
              veinQueue = veinHits.slice(1).map((h) => h.pos);
            } else {
              block = seedBlock;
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
            const digRes = await digBlockReliably(bot, block, config, memoryManager, abortSignal);
            if (digRes.broken) {
              minedCount += 1;
              consecutiveFailures = 0;
            } else {
              const key = `${block.position.x},${block.position.y},${block.position.z}`;
              skippedCoords.add(key);
              markCoordUnreachable(bot, block.position);
              consecutiveFailures += 1;
              if (logger) {
                logger.warn(`Skipping block at (${block.position.x}, ${block.position.y}, ${block.position.z}): ${digRes.reason}`);
              }
            }
          } catch (err) {
            const key = `${block.position.x},${block.position.y},${block.position.z}`;
            skippedCoords.add(key);
            markCoordUnreachable(bot, block.position);
            consecutiveFailures += 1;
            if (logger) {
              logger.warn(`Skipping unreachable ${block.name} at (${block.position.x}, ${block.position.y}, ${block.position.z}): ${err.message}`);
            }
          }

          if (minedCount === 0 && consecutiveFailures >= 6) {
            stopReason = 'NO_REACHABLE_BLOCKS';
            break;
          }
        }

        const gained = countItem(bot, dropName) - beforeCount;
        if (minedCount === 0) {
          return {
            ok: false,
            errorCode: stopReason || 'RESOURCE_NOT_FOUND',
            error: `Could not collect "${targetBlock}" (${stopReason || 'no reachable blocks found within range'}).`,
          };
        }

        return {
          ok: true,
          blockType: targetBlock,
          requestedCount: count,
          minedCount,
          dropItem: dropName,
          collectedGain: gained,
          totalInInventory: countItem(bot, dropName),
          partial: minedCount < count,
          stopReason,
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
        const botPos = bot.entity.position;
        const drops = Object.values(bot.entities || {})
          .filter((e) => {
            if (!e || !e.position) return false;
            if (e.name !== 'item' && e.type !== 'object') return false;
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
            await bot.pathfinder.goto(new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.8));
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
            const res = await digBlockReliably(bot, blk, config, memoryManager, abortSignal).catch(() => ({ broken: false }));
            if (res.broken) minedCount += 1;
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
  equipBestToolForBlock,
};
