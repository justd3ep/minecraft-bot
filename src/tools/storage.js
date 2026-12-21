'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { stopPathfinder } = require('../bot/plugins');
const {
  ARMOR_DESTINATIONS,
  getEquippedGearEntries,
  resolveGroupDestinations,
  summarizeInventory,
  countItem,
} = require('./inventory');
const { navigateWithRecovery } = require('./movement');
const { isOverworld } = require('../survival/night-survival');
const { villageSigns, villageSupplyChest, villageBlockGoal } = require('../survival/village-evidence');
const { readyFoodPoints, readyFoodValue } = require('../survival/meal-reserve');
const { gameModeFrom } = require('../utils/game-mode');
const { evaluateSurvivalState } = require('../utils/safety');
const { urgentThreats } = require('../survival/threats');

function villageSupplyLimit(name) {
  if (/_(?:axe|pickaxe|shovel|sword|helmet|chestplate|leggings|boots)$/.test(name) || /^(?:shield|crafting_table|furnace|water_bucket)$/.test(name)) return 1;
  if (/^(?:iron_ingot|raw_iron|coal|charcoal|stick|torch|wheat|potato|cobblestone)$/.test(name) || /_(?:log|planks|wool)$/.test(name)) return 16;
  return 0;
}

async function navigateNearChest(bot, pos, timeoutMs = 8000) {
  if (bot.entity.position.distanceTo(pos) <= 4.0) return;
  let timer = null;
  try {
    await Promise.race([
      bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 3)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Navigation to chest timed out')), timeoutMs);
      }),
    ]);
  } catch (err) {
    stopPathfinder(bot);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isArmorItemName(name) {
  return (
    name.endsWith('_helmet') ||
    name.endsWith('_chestplate') ||
    name.endsWith('_leggings') ||
    name.endsWith('_boots') ||
    name === 'turtle_helmet' ||
    name === 'elytra'
  );
}

function summarizeChestWindow(container) {
  const counts = {};
  const items = [];
  for (const item of container.containerItems()) {
    const name = normalizeMinecraftName(item.name);
    counts[name] = (counts[name] || 0) + item.count;
    items.push({ name, count: item.count, slot: item.slot });
  }
  return { counts, items };
}

async function resolveChestBlock(bot, { x, y, z }) {
  if (x !== undefined && y !== undefined && z !== undefined) {
    const blk = bot.blockAt(new Vec3(x, y, z));
    if (!blk || !['chest', 'trapped_chest', 'barrel'].includes(blk.name)) {
      return { error: `No chest or barrel found at (${x}, ${y}, ${z}).` };
    }
    return { block: blk };
  }

  const ids = ['chest', 'trapped_chest', 'barrel']
    .map((n) => bot.registry.blocksByName[n]?.id)
    .filter((id) => id !== undefined);

  const nearest = bot.findBlock({ matching: ids, maxDistance: 32 });
  if (!nearest) {
    return { error: 'No chest or barrel found within 32 blocks.' };
  }
  return { block: nearest };
}

function createStorageTools({ config, memoryManager }) {
  return [
    {
      name: 'take_village_supplies',
      category: 'storage',
      localOnly: true,
      description: 'Collect a bounded amount of useful starter food and supplies from a checked village chest. Skips protected, registered, trapped, and double chests.',
      timeoutMs: 20000,
      parameters: {
        type: 'object', required: ['x', 'y', 'z'], additionalProperties: false,
        properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } },
      },
      async execute({ x, y, z }, { bot, abortSignal }) {
        const pos = new Vec3(x, y, z);
        const eligible = () => villageSupplyChest(bot, pos, memoryManager, villageSigns(bot, pos, 36));
        const danger = () => urgentThreats(bot, evaluateSurvivalState(bot, config)).length > 0;
        if (gameModeFrom(bot) !== 'survival' || !isOverworld(bot) || bot.entity.position.distanceTo(pos) > 24 || !eligible()) {
          return { ok: false, errorCode: 'VILLAGE_CHEST_UNVERIFIED', error: 'That chest could not be verified as eligible village storage.' };
        }
        const goal = villageBlockGoal(bot, pos);
        if (!goal.isEnd(bot.entity.position.floored())) await navigateWithRecovery(bot, goal, {
          timeoutMs: 9000, abortSignal, walkOnly: true,
        });
        if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED' };
        if (danger()) return { ok: false, errorCode: 'SURVIVAL_EMERGENCY' };
        if (!eligible() || !goal.isEnd(bot.entity.position.floored())) return { ok: false, errorCode: 'VILLAGE_CHEST_UNVERIFIED' };
        const chest = await bot.openContainer(bot.blockAt(pos));
        const withdrawn = {};
        let complete = true;
        try {
          const stacks = chest.containerItems().sort((a, b) => readyFoodValue(bot, b.name) - readyFoodValue(bot, a.name));
          const foodTarget = Math.max(24, (config.safety.survivalFoodReserve ?? 24) * 2);
          for (const stack of stacks) {
            if (abortSignal?.aborted || danger() || Object.keys(withdrawn).length >= 6) { complete = false; break; }
            const food = readyFoodValue(bot, stack.name);
            const before = countItem(bot, stack.name);
            const wanted = food ? Math.ceil((foodTarget - readyFoodPoints(bot)) / food) : villageSupplyLimit(stack.name) - before;
            const take = Math.min(wanted, stack.count, stack.stackSize || 64);
            if (take <= 0 || (summarizeInventory(bot).isFull && before === 0)) continue;
            try {
              await chest.withdraw(stack.type, stack.metadata ?? null, take);
            } catch {
              complete = false;
              break;
            }
            const gain = countItem(bot, stack.name) - before;
            if (gain > 0) withdrawn[stack.name] = (withdrawn[stack.name] || 0) + gain;
            else { complete = false; break; }
          }
          const withdrawnCount = Object.values(withdrawn).reduce((sum, n) => sum + n, 0);
          const receipt = { checked: complete, withdrawnCount, ...(withdrawnCount > 0 ? { withdrawn } : {}) };
          if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', ...receipt };
          if (!complete && withdrawnCount === 0) return { ok: false, errorCode: 'VILLAGE_TRANSFER_UNVERIFIED', ...receipt };
          return { ok: true, ...receipt, ...(!complete ? { partial: true } : {}) };
        } finally {
          chest.close();
        }
      },
    },
    {
      name: 'open_chest',
      category: 'storage',
      description: 'Navigate to and inspect a chest (at coordinates or nearest), caching its contents into persistent memory.',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
          label: { type: 'string', description: 'Optional label for this chest in memory.' },
        },
        additionalProperties: false,
      },
      async execute({ x, y, z, label = '' }, { bot }) {
        const resolved = await resolveChestBlock(bot, { x, y, z });
        if (resolved.error) {
          return { ok: false, errorCode: 'CHEST_NOT_FOUND', error: resolved.error };
        }
        const blk = resolved.block;
        await navigateNearChest(bot, blk.position);

        const container = await bot.openContainer(blk);
        try {
          const summary = summarizeChestWindow(container);
          const contentsList = Object.entries(summary.counts).map(([name, count]) => ({ name, count }));

          if (memoryManager) {
            memoryManager.saveChest({
              label,
              dimension: bot.game?.dimension || 'overworld',
              x: blk.position.x,
              y: blk.position.y,
              z: blk.position.z,
              contents: contentsList,
            });
          }

          return {
            ok: true,
            position: { x: blk.position.x, y: blk.position.y, z: blk.position.z },
            counts: summary.counts,
            itemTypes: contentsList.length,
          };
        } finally {
          container.close();
        }
      },
    },
    {
      name: 'store_items',
      category: 'storage',
      description: 'Store specified items (including equipped "armor", "equipped", "off-hand", or specific item names) or non-protected excess items into a chest.',
      parameters: {
        type: 'object',
        properties: {
          itemName: {
            type: 'string',
            description: 'Specific item name, "armor", "equipped", "off-hand", or omit / pass "excess" to deposit non-protected surplus items.',
          },
          count: { type: 'integer', minimum: 1 },
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
        },
        additionalProperties: false,
      },
      async execute({ itemName, count, x, y, z }, { bot }) {
        const resolved = await resolveChestBlock(bot, { x, y, z });
        if (resolved.error) {
          return { ok: false, errorCode: 'CHEST_NOT_FOUND', error: resolved.error };
        }
        const blk = resolved.block;
        await navigateNearChest(bot, blk.position);

        const protectedSet = new Set((config.safety.protectedItems || []).map(normalizeMinecraftName));
        const target = itemName ? normalizeMinecraftName(itemName) : 'excess';
        const groupDests = itemName ? resolveGroupDestinations(itemName) : null;
        const armorGroupRequested =
          Boolean(groupDests) &&
          ARMOR_DESTINATIONS.every((d) => groupDests.includes(d));

        // Mineflayer requires bot.currentWindow === null to call bot.unequip(),
        // so unequip matching armor / off-hand slots BEFORE opening the chest.
        const unequippedForStore = [];
        const equipEntries = groupDests
          ? getEquippedGearEntries(bot, groupDests)
          : target !== 'excess'
            ? getEquippedGearEntries(bot).filter((e) => e.name === target)
            : [];

        if (equipEntries.length > 0 && typeof bot.unequip === 'function') {
          if (bot.currentWindow) {
            bot.closeWindow(bot.currentWindow);
          }
          for (const entry of equipEntries) {
            if (summarizeInventory(bot).emptySlots <= 0) {
              return {
                ok: false,
                errorCode: 'INVENTORY_FULL',
                error: 'Cannot unequip equipped gear before storing because inventory is full.',
              };
            }
            await bot.unequip(entry.destination);
            unequippedForStore.push(entry.name);
            if (!groupDests && count && unequippedForStore.length >= count) break;
          }
        }

        const container = await bot.openContainer(blk);
        const deposited = {};
        try {
          const invItems = bot.inventory?.items() || [];
          const storeNameSet = new Set(unequippedForStore);

          for (const item of invItems) {
            const name = normalizeMinecraftName(item.name);
            if (target === 'excess') {
              if (protectedSet.has(name)) continue;
            } else if (groupDests) {
              const matchesGroup = storeNameSet.has(name) || (armorGroupRequested && isArmorItemName(name));
              if (!matchesGroup) continue;
            } else if (name !== target) {
              continue;
            }

            const alreadyStored = groupDests
              ? Object.values(deposited).reduce((a, b) => a + b, 0)
              : deposited[name] || 0;
            const qty = count ? Math.min(item.count, count - alreadyStored) : item.count;
            if (qty <= 0) continue;

            await container.deposit(item.type, null, qty);
            deposited[name] = (deposited[name] || 0) + qty;
            if (count && (alreadyStored + qty) >= count) break;
          }

          const updated = summarizeChestWindow(container);
          if (memoryManager) {
            memoryManager.saveChest({
              dimension: bot.game?.dimension || 'overworld',
              x: blk.position.x,
              y: blk.position.y,
              z: blk.position.z,
              contents: Object.entries(updated.counts).map(([name, c]) => ({ name, count: c })),
            });
          }

          const hasDeposited = Object.keys(deposited).length > 0;
          return {
            ok: hasDeposited,
            ...(hasDeposited
              ? {}
              : {
                  errorCode: 'NOTHING_TO_STORE',
                  error: `No matching items found to store for "${itemName || 'excess'}".`,
                }),
            chestPosition: { x: blk.position.x, y: blk.position.y, z: blk.position.z },
            deposited,
            unequipped: unequippedForStore,
          };
        } finally {
          container.close();
        }
      },
    },
    {
      name: 'retrieve_items',
      category: 'storage',
      description: 'Withdraw specified items from a chest into the bot inventory.',
      parameters: {
        type: 'object',
        properties: {
          itemName: { type: 'string' },
          count: { type: 'integer', minimum: 1, default: 1 },
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
        },
        required: ['itemName'],
        additionalProperties: false,
      },
      async execute({ itemName, count = 1, x, y, z }, { bot }) {
        const target = normalizeMinecraftName(itemName);
        const resolved = await resolveChestBlock(bot, { x, y, z });
        if (resolved.error) {
          return { ok: false, errorCode: 'CHEST_NOT_FOUND', error: resolved.error };
        }
        const blk = resolved.block;
        await navigateNearChest(bot, blk.position);

        if (summarizeInventory(bot).isFull) {
          const hasPartialStack = (bot.inventory?.items() || []).some(
            (i) => normalizeMinecraftName(i.name) === target && i.count < (i.stackSize || 64)
          );
          if (!hasPartialStack) {
            return {
              ok: false,
              errorCode: 'INVENTORY_FULL',
              error: `Cannot withdraw "${target}" because inventory is full.`,
            };
          }
        }

        const container = await bot.openContainer(blk);
        try {
          const matching = container
            .containerItems()
            .filter((i) => normalizeMinecraftName(i.name) === target);

          if (matching.length === 0) {
            return {
              ok: false,
              errorCode: 'ITEM_NOT_IN_CHEST',
              error: `Item "${target}" is not present in chest at (${blk.position.x}, ${blk.position.y}, ${blk.position.z}).`,
            };
          }

          let remaining = count;
          let withdrawn = 0;
          for (const stack of matching) {
            if (remaining <= 0) break;
            const take = Math.min(remaining, stack.count);
            await container.withdraw(stack.type, null, take);
            withdrawn += take;
            remaining -= take;
          }

          const updated = summarizeChestWindow(container);
          if (memoryManager) {
            memoryManager.saveChest({
              dimension: bot.game?.dimension || 'overworld',
              x: blk.position.x,
              y: blk.position.y,
              z: blk.position.z,
              contents: Object.entries(updated.counts).map(([name, c]) => ({ name, count: c })),
            });
          }

          return {
            ok: true,
            itemName: target,
            withdrawnCount: withdrawn,
            chestPosition: { x: blk.position.x, y: blk.position.y, z: blk.position.z },
          };
        } finally {
          container.close();
        }
      },
    },
  ];
}

module.exports = {
  createStorageTools,
};
