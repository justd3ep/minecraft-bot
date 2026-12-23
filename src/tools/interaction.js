'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { checkNavigationSafety } = require('../utils/safety');
const { isCreativeMode, ensureCreativeItem } = require('../utils/creative');
const { navigateWithRecovery, moveCreativeSafely } = require('./movement');
const { isOverworld } = require('../survival/night-survival');
const { villageBlockGoal } = require('../survival/village-evidence');

const BED_SPACE = new Set(['air', 'cave_air', 'short_grass', 'fern']);
const LIQUID_BUCKETS = new Set(['water_bucket', 'lava_bucket', 'powder_snow_bucket']);

function isWoodenEntryBlock(name) {
  const n = normalizeMinecraftName(name || '');
  if (!n || n.includes('iron')) return false;
  return n.endsWith('_door') || n.endsWith('_fence_gate') || n.endsWith('_trapdoor') || n === 'door';
}

function formatTradeItem(bot, item) {
  if (!item) return null;
  const baseName = normalizeMinecraftName(item.name || bot?.registry?.items?.[item.type]?.name || item.displayName || 'unknown');
  const out = {
    name: baseName,
    displayName: item.displayName || baseName,
    count: item.count || 1,
  };
  const nbt = item.nbt?.value;
  if (nbt) {
    const ench = nbt.ench || nbt.StoredEnchantments;
    if (ench?.value?.value && Array.isArray(ench.value.value)) {
      out.enchantments = ench.value.value.map((e) => {
        const id = e?.id?.value ?? e?.id;
        const lvl = e?.lvl?.value ?? e?.lvl ?? 1;
        const enchName = bot?.registry?.enchantments?.[id]?.name || `ench#${id}`;
        return `${enchName} ${lvl}`;
      });
    }
    if (nbt.Potion?.value) {
      out.potion = String(nbt.Potion.value).replace(/^minecraft:/, '');
    }
  }
  return out;
}

function summarizeTradeList(bot, trades) {
  return (trades || []).map((trade, idx) => {
    const maxUses = Number(trade.maximumNbTradeUses || 0);
    const used = Number(trade.nbTradeUses || 0);
    return {
      index: idx + 1,
      input1: formatTradeItem(bot, trade.inputItem1),
      input2: formatTradeItem(bot, trade.inputItem2),
      output: formatTradeItem(bot, trade.outputItem),
      uses: used,
      maxUses,
      remainingUses: Math.max(0, maxUses - used),
      disabled: Boolean(trade.disabled || (maxUses > 0 && used >= maxUses)),
    };
  });
}

function countMatchingItemsInWindow(slots, targetItem) {
  if (!targetItem) return Infinity;
  let total = 0;
  for (const slot of slots || []) {
    if (!slot) continue;
    const sameType = targetItem.type != null && slot.type === targetItem.type;
    const sameName = targetItem.name && normalizeMinecraftName(slot.name) === normalizeMinecraftName(targetItem.name);
    if (sameType || sameName) {
      total += slot.count || 0;
    }
  }
  return total;
}

async function moveNearTarget(bot, pos, range, config, abortSignal) {
  if (!bot?.entity?.position) throw new Error('Bot is not spawned.');
  const dist = bot.entity.position.distanceTo(pos);
  if (dist <= Math.max(range, 3.2)) return;

  const safety = checkNavigationSafety(bot, pos, config);
  if (!safety.allowed) {
    const err = new Error(safety.reason);
    err.code = 'NAVIGATION_BLOCKED';
    throw err;
  }

  if (isCreativeMode(bot)) {
    await moveCreativeSafely(bot, pos.offset ? pos.offset(0.5, 0.2, 0.5) : new Vec3(pos.x + 0.5, pos.y + 0.2, pos.z + 0.5), {
      range: Math.max(2, range),
      timeoutMs: config?.safety?.toolExecutionTimeoutMs || 35000,
      abortSignal,
      maxDistance: config?.safety?.maxNavigationDistance || 250,
      config,
    });
    return;
  }

  await navigateWithRecovery(bot, new goals.GoalNear(pos.x, pos.y, pos.z, range), {
    timeoutMs: config?.safety?.toolExecutionTimeoutMs || 35000,
    abortSignal,
  });
}

function findAdjacentSolidGroundForBed(bot, bounds) {
  const origin = bot.entity.position.floored();
  const safe = position => {
    const support = bot.blockAt(position.offset(0, -1, 0));
    return support?.boundingBox === 'block' && !/magma|cactus|campfire|fire/.test(support.name) &&
      BED_SPACE.has(bot.blockAt(position)?.name) && BED_SPACE.has(bot.blockAt(position.offset(0, 1, 0))?.name);
  };
  if (bounds) {
    const foot = new Vec3(bounds.foot.x, bounds.foot.y, bounds.foot.z);
    const head = new Vec3(bounds.head.x, bounds.head.y, bounds.head.z);
    if (foot.y !== head.y || foot.distanceTo(head) !== 1 || origin.distanceTo(foot) > 4 ||
        [foot, head].some(p => p.equals(origin) || !safe(p))) return null;
    return { foot, head, supportBlock: bot.blockAt(foot.offset(0, -1, 0)) };
  }
  for (const distance of [1, 2]) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const foot = origin.offset(dx * distance, 0, dz * distance);
      const head = foot.offset(dx, 0, dz);
      if (safe(foot) && safe(head)) return { foot, head, supportBlock: bot.blockAt(foot.offset(0, -1, 0)) };
    }
  }
  // Fallback: lateral/offset pairs and +/-1 elevation on hilly or cramped terrain.
  for (const dy of [0, 1, -1]) {
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        if (dx === 0 && dz === 0) continue;
        const foot = origin.offset(dx, dy, dz);
        if (foot.equals(origin) || origin.distanceTo(foot) > 3.5) continue;
        if (!safe(foot)) continue;
        for (const [hx, hz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const head = foot.offset(hx, 0, hz);
          if (head.equals(origin) || origin.distanceTo(head) > 4.2) continue;
          if (safe(head)) return { foot, head, supportBlock: bot.blockAt(foot.offset(0, -1, 0)) };
        }
      }
    }
  }
  return null;
}

async function resolveTargetVillager(bot, entityId, maxDistance, config, abortSignal) {
  let entity = null;
  if (entityId != null) {
    entity = bot.entities?.[entityId] || bot.entities?.[String(entityId)] || null;
  } else {
    let bestDist = Infinity;
    const botPos = bot.entity?.position;
    for (const candidate of Object.values(bot.entities || {})) {
      if (!candidate || !candidate.position) continue;
      if (normalizeMinecraftName(candidate.name) !== 'villager') continue;
      if (candidate.metadata && candidate.metadata[16] === 1) continue;
      const dist = botPos ? botPos.distanceTo(candidate.position) : 0;
      if (dist <= maxDistance && dist < bestDist) {
        bestDist = dist;
        entity = candidate;
      }
    }
  }

  if (!entity) {
    return { ok: false, errorCode: 'VILLAGER_NOT_FOUND', error: 'No eligible adult villager found nearby.' };
  }
  if (normalizeMinecraftName(entity.name) !== 'villager') {
    return { ok: false, errorCode: 'INVALID_TARGET', error: `Entity #${entity.id} (${entity.name}) is not a villager.` };
  }
  if (entity.metadata && entity.metadata[16] === 1) {
    return { ok: false, errorCode: 'VILLAGER_BABY', error: 'Target villager is a baby villager and cannot trade.' };
  }

  await moveNearTarget(bot, entity.position, 2.8, config, abortSignal);
  return { ok: true, entity };
}

function waitForSleepWake(bot, { timeoutMs = 15000, abortSignal } = {}) {
  return new Promise((resolve) => {
    if (abortSignal?.aborted) { resolve({ wokeNormally: false, aborted: true }); return; }
    if (!bot.isSleeping) {
      resolve({ wokeNormally: true, timedOut: false });
      return;
    }
    let done = false;
    let timer = null;
    let poll = null;

    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      if (typeof bot.removeListener === 'function') {
        bot.removeListener('wake', onWake);
      }
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      resolve(result);
    };

    const onWake = () => finish({ wokeNormally: true, timedOut: false });
    const onAbort = () => finish({ wokeNormally: false, timedOut: false, aborted: true });

    if (typeof bot.on === 'function') {
      bot.on('wake', onWake);
    }
    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }
    poll = setInterval(() => {
      if (!bot.isSleeping) finish({ wokeNormally: true, timedOut: false });
    }, 250);
    timer = setTimeout(() => finish({ wokeNormally: false, timedOut: true }), timeoutMs);
  });
}

function createInteractionTools({ config, memoryManager }) {
  return [
    {
      name: 'sleep_in_bed',
      category: 'interaction',
      description:
        'Find a nearby bed (or place one from inventory if placeBedIfNeeded=true), sleep through the night to prevent phantoms, and set your respawn point.',
      parameters: {
        type: 'object',
        properties: {
          maxDistance: { type: 'integer', minimum: 4, maximum: 64, default: 32 },
          placeBedIfNeeded: { type: 'boolean', default: true },
          wakeOnTimeout: { type: 'boolean', default: false, description: 'Leave the bed if the server has not advanced the night after waiting.' },
          campBed: { type: 'object', additionalProperties: false, required: ['foot', 'head'],
            properties: Object.fromEntries(['foot', 'head'].map(name => [name, {
              type: 'object', additionalProperties: false, required: ['x', 'y', 'z'],
              properties: Object.fromEntries(['x', 'y', 'z'].map(axis => [axis, { type: 'integer' }])),
            }])) },
        },
        additionalProperties: false,
      },
      async execute({ maxDistance = 32, placeBedIfNeeded = true, wakeOnTimeout = false, campBed }, { bot, abortSignal }) {
        if (!isOverworld(bot)) return { ok: false, errorCode: 'UNSAFE_SLEEP_DIMENSION', error: 'Beds are only safe to use in the Overworld.' };
        let bedPos = null;
        if (campBed) {
          const foot = new Vec3(campBed.foot.x, campBed.foot.y, campBed.foot.z);
          const head = new Vec3(campBed.head.x, campBed.head.y, campBed.head.z);
          if (!checkNavigationSafety(bot, foot, config).allowed || foot.distanceTo(bot.entity.position) > maxDistance ||
              foot.y !== head.y || foot.distanceTo(head) !== 1) {
            return { ok: false, errorCode: 'CAMP_BED_UNREACHABLE', error: 'The camp bed coordinates are out of reach or invalid.' };
          }
          const block = bot.blockAt(foot);
          if (block?.name.endsWith('_bed') && bot.blockAt(head)?.name === block.name &&
              [foot, head].every(p => !memoryManager?.isProtectedPosition?.(p, bot.game.dimension)?.protected) &&
              ![true, 'true'].includes(block.getProperties?.().occupied)) bedPos = foot;
        } else if (typeof bot.findBlocks === 'function') {
          const beds = bot.findBlocks({
            matching: blk => Boolean(blk?.name?.endsWith('_bed') && ![true, 'true'].includes(blk.getProperties?.().occupied)),
            maxDistance,
            count: 1,
          });
          if (beds.length > 0) bedPos = beds[0];
        }

        let placedNewBed = false;
        if (!bedPos && placeBedIfNeeded) {
          let bedItem = (bot.inventory?.items?.() || []).find((i) =>
            normalizeMinecraftName(i.name).endsWith('_bed')
          );
          if (!bedItem && isCreativeMode(bot)) {
            bedItem = await ensureCreativeItem(bot, 'red_bed', 1);
          }
          if (bedItem && typeof bot.placeBlock === 'function' && typeof bot.equip === 'function') {
            const spot = findAdjacentSolidGroundForBed(bot, campBed);
            if (!spot) {
              return {
                ok: false,
                errorCode: 'NO_BED_SPACE',
                error: `Carrying ${bedItem.name}, but no flat 2-tile dry floor space nearby to place it.`,
              };
            }
            if (!abortSignal?.aborted && (!campBed || [spot.foot, spot.head].every(p =>
              !memoryManager?.isProtectedPosition?.(p, bot.game.dimension)?.protected))) {
              await bot.equip(bedItem, 'hand');
              const aim = campBed ? bot.entity.position.plus(spot.head.minus(spot.foot)).offset(0, 1.62, 0) : spot.head.offset(0.5, 0.5, 0.5);
              await bot.lookAt?.(aim, true);
              if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Sleep cancelled.' };
              if (campBed && bot._placeBlockWithOptions) {
                await bot._placeBlockWithOptions(spot.supportBlock, new Vec3(0, 1, 0), { forceLook: 'ignore', swingArm: 'right' });
              } else await bot.placeBlock(spot.supportBlock, new Vec3(0, 1, 0));
              bedPos = spot.foot;
              placedNewBed = true;
            }
          }
        }

        if (!bedPos) {
          return {
            ok: false,
            errorCode: 'BED_NOT_FOUND',
            error: `No bed found within ${maxDistance} blocks and no placeable bed in inventory.`,
          };
        }

        if (campBed) {
          const goal = villageBlockGoal(bot, bedPos);
          if (!goal.isEnd(bot.entity.position.floored())) await navigateWithRecovery(bot, goal, {
            abortSignal, timeoutMs: 8000, walkOnly: true,
          });
          if (!goal.isEnd(bot.entity.position.floored())) return { ok: false, errorCode: 'CAMP_BED_UNREACHABLE', error: 'Could not get into reach of the selected bed.' };
        } else {
          await moveNearTarget(bot, bedPos, 1.5, config, abortSignal);
          if (bot.entity?.position && bot.entity.position.distanceTo(bedPos.offset(0.5, 0.5, 0.5)) > 3.2) {
            return {
              ok: false,
              errorCode: 'BED_TOO_FAR',
              error: `Still ${bot.entity.position.distanceTo(bedPos.offset(0.5, 0.5, 0.5)).toFixed(1)} blocks from the bed after moving closer.`,
            };
          }
        }
        if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Sleep cancelled.' };
        const bedBlock = bot.blockAt(bedPos);
        if (!bedBlock || !normalizeMinecraftName(bedBlock.name).endsWith('_bed') ||
            (campBed && bot.blockAt(new Vec3(campBed.head.x, campBed.head.y, campBed.head.z))?.name !== bedBlock.name)) {
          return { ok: false, errorCode: 'BED_NOT_FOUND', error: 'Bed block disappeared before sleeping.' };
        }

        try {
          if (typeof bot.lookAt === 'function') {
            await bot.lookAt(bedPos.offset(0.5, 0.3, 0.5));
          }
          await bot.sleep(bedBlock);
        } catch (err) {
          return {
            ok: false,
            errorCode: 'SLEEP_FAILED',
            error: err.message || 'Cannot sleep right now (it may be daytime or monsters are nearby).',
          };
        }

        if (memoryManager && typeof memoryManager.saveLocation === 'function') {
          memoryManager.saveLocation({
            name: 'bed',
            category: 'spawn',
            dimension: String(bot.game?.dimension || 'overworld'),
            x: bedPos.x,
            y: bedPos.y,
            z: bedPos.z,
            notes: 'Spawn bed',
          });
        }

        const wake = await waitForSleepWake(bot, {
          timeoutMs: Math.min(config?.safety?.toolExecutionTimeoutMs || 35000, 18000),
          abortSignal,
        });
        if (wake.aborted) {
          if (bot.isSleeping) await bot.wake?.();
          return { ok: false, errorCode: 'CANCELLED', error: 'Sleep cancelled.' };
        }
        if (wake.timedOut && wakeOnTimeout) {
          if (bot.isSleeping) await bot.wake?.();
          return { ok: false, errorCode: 'SLEEP_NOT_SKIPPED', error: 'The server did not advance to morning while the bot was in bed.' };
        }

        return {
          ok: true,
          bedPosition: { x: bedPos.x, y: bedPos.y, z: bedPos.z },
          placedNewBed,
          wokeNormally: wake.wokeNormally,
          stillSleeping: Boolean(bot.isSleeping),
          daylightAfter: bot.time?.isDay === true,
        };
      },
    },
    {
      name: 'activate_block',
      category: 'interaction',
      description:
        'Interact with / toggle a nearby block such as a wooden door, fence_gate, trapdoor, lever, button, bell, note_block, or crafting/utility station (with optional walkThrough for doors).',
      parameters: {
        type: 'object',
        properties: {
          blockType: {
            type: 'string',
            description: 'Block name like "oak_door", "lever", "stone_button", or generic "door". Omit if using x/y/z.',
          },
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
          maxDistance: { type: 'integer', minimum: 2, maximum: 48, default: 24 },
          walkThrough: {
            type: 'boolean',
            default: false,
            description: 'If true for a door/gate, walk forward through it after opening.',
          },
          closeAfter: { type: 'boolean', default: false },
        },
        additionalProperties: false,
      },
      async execute({ blockType, x, y, z, maxDistance = 24, walkThrough = false, closeAfter = false }, { bot, abortSignal }) {
        let targetPos = null;
        if (Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z)) {
          targetPos = new Vec3(x, y, z);
        } else if (typeof bot.findBlocks === 'function') {
          const normalized = normalizeMinecraftName(blockType || 'door');
          const found = bot.findBlocks({
            matching: (blk) => {
              if (!blk?.name) return false;
              const bn = normalizeMinecraftName(blk.name);
              if (normalized === 'door') return isWoodenEntryBlock(bn);
              return bn === normalized || bn.endsWith(`_${normalized}`);
            },
            maxDistance,
            count: 1,
          });
          if (found.length > 0) targetPos = found[0];
        }

        if (!targetPos) {
          return {
            ok: false,
            errorCode: 'BLOCK_NOT_FOUND',
            error: `Could not find "${blockType || 'door'}" within ${maxDistance} blocks.`,
          };
        }

        await moveNearTarget(bot, targetPos, 2.5, config, abortSignal);
        const block = bot.blockAt(targetPos);
        if (!block) {
          return { ok: false, errorCode: 'BLOCK_NOT_FOUND', error: 'Target block is unloaded.' };
        }

        const blockName = normalizeMinecraftName(block.name);
        if (blockName === 'iron_door' || blockName === 'iron_trapdoor') {
          return {
            ok: false,
            errorCode: 'REQUIRES_REDSTONE',
            error: `${blockName} cannot be opened manually without redstone.`,
          };
        }

        if (typeof bot.lookAt === 'function') {
          await bot.lookAt(targetPos.offset(0.5, 0.5, 0.5));
        }

        const wasOpen = Boolean(block._properties?.open);
        if (walkThrough && isWoodenEntryBlock(blockName)) {
          if (!wasOpen) {
            await bot.activateBlock(block);
          }
          if (typeof bot.setControlState === 'function') {
            bot.setControlState('forward', true);
            await new Promise((resolve) => setTimeout(resolve, 550));
            bot.setControlState('forward', false);
          }
          if (closeAfter) {
            const refreshed = bot.blockAt(targetPos) || block;
            await bot.activateBlock(refreshed);
          }
        } else {
          await bot.activateBlock(block);
        }

        return {
          ok: true,
          block: blockName,
          position: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
          walkedThrough: Boolean(walkThrough && isWoodenEntryBlock(blockName)),
        };
      },
    },
    {
      name: 'use_item_on',
      category: 'interaction',
      description:
        'Equip an interactive item (flint_and_steel, bucket, water_bucket, lava_bucket, bone_meal, ender_eye, shears, diamond_hoe, etc.) and use it in air, on a target block, or on a nearby passive entity.',
      parameters: {
        type: 'object',
        properties: {
          itemName: { type: 'string', description: 'Item to equip and use (e.g. "flint_and_steel", "water_bucket", "bucket", "ender_eye", "bone_meal", "shears", "iron_hoe").' },
          targetType: { type: 'string', enum: ['air', 'block', 'entity'], default: 'block' },
          targetName: { type: 'string', description: 'Block or entity name when x/y/z is not specified (e.g. "obsidian", "water", "lava", "wheat", "sheep", "cow").' },
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
          maxDistance: { type: 'integer', minimum: 2, maximum: 48, default: 24 },
          followUpItemName: {
            type: 'string',
            description: 'Optional second item to activate on the same block immediately after (e.g. plant "wheat_seeds" after using a hoe).',
          },
        },
        required: ['itemName'],
        additionalProperties: false,
      },
      async execute({ itemName, targetType = 'block', targetName, x, y, z, maxDistance = 24, followUpItemName }, { bot, abortSignal }) {
        const cleanItem = normalizeMinecraftName(itemName);
        let item = (bot.inventory?.items?.() || []).find(
          (i) => normalizeMinecraftName(i.name) === cleanItem
        );
        if (!item && isCreativeMode(bot)) {
          item = await ensureCreativeItem(bot, cleanItem, 16);
        }
        if (!item) {
          return {
            ok: false,
            errorCode: 'MISSING_ITEM',
            error: `You do not have "${cleanItem}" in your inventory.`,
          };
        }

        if (targetType === 'air') {
          await bot.equip(item, 'hand');
          if (typeof bot.activateItem === 'function') {
            bot.activateItem(false);
          }
          return { ok: true, usedItem: cleanItem, targetType: 'air' };
        }

        if (targetType === 'entity') {
          const cleanEntity = normalizeMinecraftName(targetName || '');
          let nearest = null;
          let bestDist = Infinity;
          for (const e of Object.values(bot.entities || {})) {
            if (!e || !e.position || e === bot.entity) continue;
            if (cleanEntity && normalizeMinecraftName(e.name) !== cleanEntity) continue;
            const d = bot.entity.position.distanceTo(e.position);
            if (d <= maxDistance && d < bestDist) {
              bestDist = d;
              nearest = e;
            }
          }
          if (!nearest) {
            return { ok: false, errorCode: 'ENTITY_NOT_FOUND', error: `No "${cleanEntity || 'target'}" entity found nearby.` };
          }
          await moveNearTarget(bot, nearest.position, 2.5, config, abortSignal);
          await bot.equip(item, 'hand');
          if (typeof bot.lookAt === 'function') {
            await bot.lookAt(nearest.position.offset(0, (nearest.height || 1) * 0.6, 0));
          }
          await bot.useOn(nearest);
          return {
            ok: true,
            usedItem: cleanItem,
            targetType: 'entity',
            entity: normalizeMinecraftName(nearest.name),
            entityId: nearest.id,
          };
        }

        // targetType === 'block'
        let targetPos = null;
        if (Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z)) {
          targetPos = new Vec3(x, y, z);
        } else if (targetName && typeof bot.findBlocks === 'function') {
          const cleanTarget = normalizeMinecraftName(targetName);
          const wantSourceLiquid = cleanTarget === 'water' || cleanTarget === 'lava';
          const matches = bot.findBlocks({
            matching: (blk) => {
              if (!blk) return false;
              const bn = normalizeMinecraftName(blk.name);
              if (bn !== cleanTarget) return false;
              if (wantSourceLiquid && cleanItem === 'bucket') {
                return Number(blk.metadata || 0) === 0;
              }
              return true;
            },
            maxDistance,
            count: 1,
          });
          if (matches.length > 0) targetPos = matches[0];
        }

        if (!targetPos) {
          return {
            ok: false,
            errorCode: 'BLOCK_NOT_FOUND',
            error: `Could not find target block "${targetName || '(unspecified)'}" within ${maxDistance} blocks.`,
          };
        }

        if (LIQUID_BUCKETS.has(cleanItem) && memoryManager && typeof memoryManager.isProtectedPosition === 'function') {
          const check = memoryManager.isProtectedPosition(targetPos);
          if (check.protected && !config?.safety?.allowPlayerStructureBreaking) {
            return {
              ok: false,
              errorCode: 'PROTECTED_AREA',
              error: `Refusing to dump ${cleanItem} inside protected area (${check.reason}).`,
            };
          }
        }

        await moveNearTarget(bot, targetPos, 2.8, config, abortSignal);
        const block = bot.blockAt(targetPos);
        if (!block) {
          return { ok: false, errorCode: 'BLOCK_NOT_FOUND', error: 'Target block is unloaded.' };
        }

        await bot.equip(item, 'hand');
        if (typeof bot.lookAt === 'function') {
          await bot.lookAt(targetPos.offset(0.5, 0.5, 0.5), true);
        }
        if (LIQUID_BUCKETS.has(cleanItem) || cleanItem === 'bucket') {
          if (typeof bot.activateItem === 'function') {
            bot.activateItem(false);
          } else {
            await bot.activateBlock(block);
          }
        } else {
          await bot.activateBlock(block);
        }

        let followUpUsed = null;
        if (followUpItemName) {
          const cleanFollow = normalizeMinecraftName(followUpItemName);
          let followItem = (bot.inventory?.items?.() || []).find(
            (i) => normalizeMinecraftName(i.name) === cleanFollow
          );
          if (!followItem && isCreativeMode(bot)) {
            followItem = await ensureCreativeItem(bot, cleanFollow, 16);
          }
          if (followItem) {
            await bot.equip(followItem, 'hand');
            await bot.activateBlock(bot.blockAt(targetPos) || block);
            followUpUsed = cleanFollow;
          }
        }

        return {
          ok: true,
          usedItem: cleanItem,
          ...(followUpUsed ? { followUpUsed } : {}),
          targetType: 'block',
          block: normalizeMinecraftName(block.name),
          position: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
        };
      },
    },
    {
      name: 'get_villager_trades',
      category: 'interaction',
      description: 'Inspect available trades and remaining uses on the nearest adult villager (or a specific entityId).',
      parameters: {
        type: 'object',
        properties: {
          entityId: { type: 'integer', description: 'Optional villager entity ID; omits to pick nearest adult villager.' },
          maxDistance: { type: 'integer', minimum: 2, maximum: 48, default: 24 },
        },
        additionalProperties: false,
      },
      async execute({ entityId, maxDistance = 24 }, { bot, abortSignal }) {
        const resolved = await resolveTargetVillager(bot, entityId, maxDistance, config, abortSignal);
        if (!resolved.ok) return resolved;

        let villager = null;
        try {
          villager = await bot.openVillager(resolved.entity);
          const trades = summarizeTradeList(bot, villager?.trades || []);
          return {
            ok: true,
            villagerId: resolved.entity.id,
            tradeCount: trades.length,
            trades,
          };
        } catch (err) {
          return {
            ok: false,
            errorCode: 'VILLAGER_OPEN_FAILED',
            error: err.message || 'Could not inspect villager trades (villager may be jobless or sleeping).',
          };
        } finally {
          try {
            villager?.close?.();
          } catch (_err) {
            // Ignore close errors
          }
        }
      },
    },
    {
      name: 'trade_with_villager',
      category: 'interaction',
      description: 'Execute a trade by 1-based trade index with a nearby adult villager after verifying items and trade availability.',
      parameters: {
        type: 'object',
        properties: {
          tradeIndex: { type: 'integer', minimum: 1, description: '1-based index from get_villager_trades.' },
          count: { type: 'integer', minimum: 1, maximum: 64, default: 1 },
          entityId: { type: 'integer', description: 'Optional villager entity ID; omits to pick nearest adult villager.' },
          maxDistance: { type: 'integer', minimum: 2, maximum: 48, default: 24 },
        },
        required: ['tradeIndex'],
        additionalProperties: false,
      },
      async execute({ tradeIndex, count = 1, entityId, maxDistance = 24 }, { bot, abortSignal }) {
        const resolved = await resolveTargetVillager(bot, entityId, maxDistance, config, abortSignal);
        if (!resolved.ok) return resolved;

        let villager = null;
        try {
          villager = await bot.openVillager(resolved.entity);
          const trades = villager?.trades || [];
          const zeroIdx = tradeIndex - 1;
          const trade = trades[zeroIdx];
          if (!trade) {
            return {
              ok: false,
              errorCode: 'TRADE_NOT_FOUND',
              error: `Trade #${tradeIndex} not found (villager has ${trades.length} trade(s)).`,
            };
          }

          const remaining = Math.max(0, Number(trade.maximumNbTradeUses || 0) - Number(trade.nbTradeUses || 0));
          const maxCap = Number(trade.maximumNbTradeUses || 0) > 0 ? remaining : count;
          const actualCount = Math.min(count, maxCap);
          if (trade.disabled || actualCount <= 0) {
            return {
              ok: false,
              errorCode: 'TRADE_DISABLED',
              error: `Trade #${tradeIndex} is currently disabled or locked.`,
            };
          }

          const windowSlots = villager.slots || bot.inventory?.slots || [];
          const have1 = countMatchingItemsInWindow(windowSlots, trade.inputItem1);
          const need1 = (trade.inputItem1?.count || 0) * actualCount;
          const have2 = countMatchingItemsInWindow(windowSlots, trade.inputItem2);
          const need2 = (trade.inputItem2?.count || 0) * actualCount;
          if (have1 < need1 || have2 < need2) {
            return {
              ok: false,
              errorCode: 'INSUFFICIENT_ITEMS',
              error: `Not enough input items to execute trade #${tradeIndex} ${actualCount} time(s).`,
            };
          }

          await bot.trade(villager, zeroIdx, actualCount);
          return {
            ok: true,
            villagerId: resolved.entity.id,
            tradeIndex,
            executedCount: actualCount,
            output: formatTradeItem(bot, trade.outputItem),
          };
        } catch (err) {
          return {
            ok: false,
            errorCode: 'TRADE_FAILED',
            error: err.message || 'Villager trade failed.',
          };
        } finally {
          try {
            villager?.close?.();
          } catch (_err) {
            // Ignore close errors
          }
        }
      },
    },
  ];
}

module.exports = {
  createInteractionTools,
};
