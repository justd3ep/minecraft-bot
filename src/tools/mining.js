'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { checkBlockBreakPermission, evaluateSurvivalState } = require('../utils/safety');
const { normalizeMinecraftName } = require('../utils/validation');
const { stopPathfinder } = require('../bot/plugins');
const { countItem, summarizeInventory } = require('./inventory');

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

      if (bot.tool) {
        await bot.tool.equipForBlock(blk, { requireHarvest: true });
      }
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

async function moveWithinDigReach(bot, pos, config, memoryManager, abortSignal) {
  const dist = bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5));
  if (dist <= 4.3) {
    return;
  }

  let timer = null;
  try {
    await Promise.race([
      bot.pathfinder.goto(new goals.GoalLookAtBlock(pos, bot.world, { reach: 4 })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Pathfinding to block timed out')), 8000);
      }),
    ]);
  } catch (err) {
    stopPathfinder(bot);
    if (!abortSignal?.aborted && dist <= 16) {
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

  const current = bot.blockAt(pos);
  if (!current || current.type !== originalType || current.name === 'air') {
    return { broken: false, reason: 'Block disappeared before digging' };
  }

  if (bot.tool) {
    await bot.tool.equipForBlock(current, { requireHarvest: true });
  }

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
    await bot.dig(current, true);
  } finally {
    if (abortSignal) abortSignal.removeEventListener('abort', onAbortDig);
  }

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

        if (bot.tool) {
          try {
            await bot.tool.equipForBlock(block, { requireHarvest: true });
          } catch (toolErr) {
            return {
              ok: false,
              errorCode: 'INSUFFICIENT_TOOL_TIER',
              error: `Cannot harvest ${block.name}: ${toolErr.message}`,
            };
          }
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
        let stopReason = null;
        const skippedCoords = new Set();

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

          const positions = bot.findBlocks({
            matching: ids,
            maxDistance,
            count: 32,
          });

          const botPos = bot.entity.position;
          const ranked = [];
          for (const p of positions) {
            const key = `${p.x},${p.y},${p.z}`;
            if (skippedCoords.has(key)) continue;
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
            const dist = botPos.distanceTo(p);
            const exposedBonus = isBlockExposed(bot, p) ? 12 : 0;
            ranked.push({ candidate, score: dist - exposedBonus });
          }

          ranked.sort((a, b) => a.score - b.score);
          const block = ranked.length > 0 ? ranked[0].candidate : null;

          if (!block) {
            stopReason = minedCount === 0 ? 'RESOURCE_NOT_FOUND' : 'VEIN_DEPLETED';
            break;
          }

          // Check tool tier before digging
          if (bot.tool) {
            try {
              await bot.tool.equipForBlock(block, { requireHarvest: true });
            } catch (toolErr) {
              return {
                ok: false,
                errorCode: 'INSUFFICIENT_TOOL_TIER',
                error: `Need a better mining tool for "${block.name}": ${toolErr.message}`,
                minedCount,
                collectedItems: countItem(bot, dropName) - beforeCount,
              };
            }
          }

          try {
            const digRes = await digBlockReliably(bot, block, config, memoryManager, abortSignal);
            if (digRes.broken) {
              minedCount += 1;
            } else {
              skippedCoords.add(`${block.position.x},${block.position.y},${block.position.z}`);
              if (logger) {
                logger.warn(`Skipping block at (${block.position.x}, ${block.position.y}, ${block.position.z}): ${digRes.reason}`);
              }
            }
          } catch (err) {
            skippedCoords.add(`${block.position.x},${block.position.y},${block.position.z}`);
            if (logger) {
              logger.warn(`Skipping unreachable ${block.name} at (${block.position.x}, ${block.position.y}, ${block.position.z}): ${err.message}`);
            }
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
  ];
}

module.exports = {
  createMiningTools,
  getTargetDropItemName,
  pickupDropsNear,
};
