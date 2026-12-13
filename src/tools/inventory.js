'use strict';

const { normalizeMinecraftName } = require('../utils/validation');
const { checkDropPermission } = require('../utils/safety');

function summarizeInventory(bot) {
  const items = bot?.inventory?.items() || [];
  const counts = {};
  const slots = [];

  for (const item of items) {
    const name = normalizeMinecraftName(item.name);
    counts[name] = (counts[name] || 0) + item.count;
    slots.push({
      name,
      displayName: item.displayName || item.name,
      count: item.count,
      slot: item.slot,
      durabilityUsed: item.durabilityUsed ?? null,
      maxDurability: item.maxDurability ?? null,
    });
  }

  return {
    totalStacks: items.length,
    emptySlots: Math.max(0, 36 - items.length),
    isFull: items.length >= 36,
    counts,
    items: slots,
  };
}

function countItem(bot, itemName) {
  const target = normalizeMinecraftName(itemName);
  const items = bot?.inventory?.items() || [];
  let total = 0;
  for (const item of items) {
    if (normalizeMinecraftName(item.name) === target) {
      total += item.count;
    }
  }
  return total;
}

function getEquippedSlots(bot) {
  if (!bot || !bot.inventory || !Array.isArray(bot.inventory.slots)) {
    return { hand: null, offHand: null, head: null, torso: null, legs: null, feet: null };
  }
  const slotItem = (idx) => {
    const it = bot.inventory.slots[idx];
    return it ? { name: it.name, count: it.count } : null;
  };
  return {
    hand: bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : null,
    offHand: slotItem(45),
    head: slotItem(5),
    torso: slotItem(6),
    legs: slotItem(7),
    feet: slotItem(8),
  };
}

function createInventoryTools({ config }) {
  return [
    {
      name: 'get_inventory',
      category: 'perception',
      description: 'Read the bot inventory: item counts, free slots, full status, and equipped gear.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(_args, { bot }) {
        const summary = summarizeInventory(bot);
        const equipped = getEquippedSlots(bot);
        return {
          ok: true,
          ...summary,
          equipped,
        };
      },
    },
    {
      name: 'equip_item',
      category: 'crafting',
      description: 'Equip an item, tool, or armor piece from inventory to a destination slot.',
      parameters: {
        type: 'object',
        properties: {
          itemName: {
            type: 'string',
            description: 'Minecraft item name (e.g. iron_pickaxe, diamond_sword, iron_chestplate, shield).',
          },
          destination: {
            type: 'string',
            enum: ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'],
            default: 'hand',
            description: 'Equipment slot destination.',
          },
        },
        required: ['itemName'],
        additionalProperties: false,
      },
      async execute({ itemName, destination = 'hand' }, { bot }) {
        const target = normalizeMinecraftName(itemName);
        const item = (bot.inventory?.items() || []).find(
          (i) => normalizeMinecraftName(i.name) === target
        );
        if (!item) {
          return {
            ok: false,
            errorCode: 'ITEM_NOT_IN_INVENTORY',
            error: `Item "${target}" is not in inventory.`,
          };
        }
        await bot.equip(item, destination);
        return {
          ok: true,
          equipped: target,
          destination,
        };
      },
    },
    {
      name: 'drop_items',
      category: 'inventory',
      description: 'Drop unnecessary items from inventory (only when ALLOW_DROP_ITEMS=true and item is not protected).',
      parameters: {
        type: 'object',
        properties: {
          itemName: { type: 'string', description: 'Minecraft item name to drop.' },
          count: { type: 'integer', minimum: 1, description: 'Optional count to drop; omits to drop all.' },
        },
        required: ['itemName'],
        additionalProperties: false,
      },
      async execute({ itemName, count }, { bot }) {
        const target = normalizeMinecraftName(itemName);
        const perm = checkDropPermission(target, config);
        if (!perm.allowed) {
          return {
            ok: false,
            errorCode: 'DROP_NOT_PERMITTED',
            error: perm.reason,
          };
        }
        const held = countItem(bot, target);
        if (held === 0) {
          return {
            ok: false,
            errorCode: 'ITEM_NOT_IN_INVENTORY',
            error: `No "${target}" found in inventory.`,
          };
        }
        const itemObj = bot.inventory.items().find((i) => normalizeMinecraftName(i.name) === target);
        const dropCount = count ? Math.min(held, count) : held;
        await bot.toss(itemObj.type, null, dropCount);
        return {
          ok: true,
          droppedItem: target,
          droppedCount: dropCount,
          remainingCount: Math.max(0, held - dropCount),
        };
      },
    },
  ];
}

module.exports = {
  summarizeInventory,
  countItem,
  getEquippedSlots,
  createInventoryTools,
};
