'use strict';

const { normalizeMinecraftName } = require('../utils/validation');
const { checkDropPermission } = require('../utils/safety');
const { isCreative, ensureBuildItem, capabilities } = require('../bot/creative');

const EQUIPMENT_SLOT_INDEX = {
  head: 5,
  torso: 6,
  legs: 7,
  feet: 8,
  'off-hand': 45,
};

const ARMOR_DESTINATIONS = ['head', 'torso', 'legs', 'feet'];
const ALL_EQUIP_DESTINATIONS = [...ARMOR_DESTINATIONS, 'off-hand'];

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

function getEquippedGearEntries(bot, destinations = ALL_EQUIP_DESTINATIONS) {
  const slots = bot?.inventory?.slots;
  if (!Array.isArray(slots)) return [];
  const entries = [];
  for (const dest of destinations) {
    const slotIdx = EQUIPMENT_SLOT_INDEX[dest];
    if (slotIdx === undefined) continue;
    const item = slots[slotIdx];
    if (item && item.name) {
      entries.push({
        destination: dest,
        slot: slotIdx,
        item,
        name: normalizeMinecraftName(item.name),
        count: item.count || 1,
      });
    }
  }
  return entries;
}

function countItem(bot, itemName, { includeEquipped = false } = {}) {
  const target = normalizeMinecraftName(itemName);
  const items = bot?.inventory?.items() || [];
  let total = 0;
  for (const item of items) {
    if (normalizeMinecraftName(item.name) === target) {
      total += item.count;
    }
  }
  if (includeEquipped) {
    for (const entry of getEquippedGearEntries(bot)) {
      if (entry.name === target) {
        total += entry.count;
      }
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
    offHand: slotItem(EQUIPMENT_SLOT_INDEX['off-hand']),
    head: slotItem(EQUIPMENT_SLOT_INDEX.head),
    torso: slotItem(EQUIPMENT_SLOT_INDEX.torso),
    legs: slotItem(EQUIPMENT_SLOT_INDEX.legs),
    feet: slotItem(EQUIPMENT_SLOT_INDEX.feet),
  };
}

function getEquippedCounts(bot) {
  const counts = {};
  for (const entry of getEquippedGearEntries(bot)) {
    counts[entry.name] = (counts[entry.name] || 0) + entry.count;
  }
  return counts;
}

async function tossEquippedEntry(bot, entry, requestedCount = null) {
  const qty = requestedCount ? Math.min(entry.count, requestedCount) : entry.count;
  if (qty <= 0) return 0;

  // Mineflayer's bot.toss() only searches inventory slots 9..44, ignoring armor/off-hand slots 5..8 & 45.
  // tossStack() clicks entry.slot directly and drops into -999 (works even with a full main inventory).
  if (qty >= entry.count && typeof bot.tossStack === 'function') {
    await bot.tossStack(entry.item);
    return entry.count;
  }

  // Partial drop (e.g. stack of torches/arrows in off-hand) or mock fallback: unequip to inventory first, then toss.
  if (typeof bot.unequip === 'function') {
    await bot.unequip(entry.destination);
    await bot.toss(entry.item.type, null, qty);
    return qty;
  }

  throw new Error(`Cannot drop equipped ${entry.name} from slot ${entry.destination} (no tossStack/unequip).`);
}

function resolveGroupDestinations(alias) {
  const norm = normalizeMinecraftName(alias);
  if (norm === 'armor' || norm === 'all_armor' || norm === 'armour') {
    return ARMOR_DESTINATIONS;
  }
  if (norm === 'equipped' || norm === 'gear' || norm === 'equipment' || norm === 'all_gear') {
    return ALL_EQUIP_DESTINATIONS;
  }
  if (norm === 'off_hand' || norm === 'offhand' || alias === 'off-hand') {
    return ['off-hand'];
  }
  if (EQUIPMENT_SLOT_INDEX[alias] !== undefined) {
    return [alias];
  }
  return null;
}

function createInventoryTools({ config }) {
  return [
    {
      name: 'creative_get_item',
      category: 'crafting',
      description: 'In server-confirmed creative mode, select a stack of any valid item without gathering, crafting, commands or operator permissions. Building tools do this automatically.',
      parameters: {
        type: 'object',
        properties: { itemName: { type: 'string' } },
        required: ['itemName'],
        additionalProperties: false,
      },
      async execute({ itemName }, { bot, abortSignal }) {
        if (!isCreative(bot)) {
          return { ok: false, errorCode: 'CREATIVE_REQUIRED', error: 'This tool requires creative mode.' };
        }
        const item = await ensureBuildItem(bot, itemName, { abortSignal });
        return { ok: true, item: item.name, count: item.count, source: 'creative_inventory' };
      },
    },
    {
      name: 'get_inventory',
      category: 'perception',
      description: 'Read the bot inventory: item counts, free slots, full status, and equipped gear (hand, off-hand, head, torso, legs, feet).',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(_args, { bot }) {
        const summary = summarizeInventory(bot);
        const equipped = getEquippedSlots(bot);
        const equippedCounts = getEquippedCounts(bot);
        return {
          ok: true,
          ...summary,
          equipped,
          equippedCounts,
          capabilities: capabilities(bot),
        };
      },
    },
    {
      name: 'equip_item',
      category: 'crafting',
      description: 'Equip an item, tool, weapon, shield, totem, torch, or armor piece to hand, off-hand, head, torso, legs, or feet.',
      parameters: {
        type: 'object',
        properties: {
          itemName: {
            type: 'string',
            description: 'Minecraft item name (e.g. iron_pickaxe, diamond_sword, iron_chestplate, shield, totem_of_undying, torch).',
          },
          destination: {
            type: 'string',
            enum: ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'],
            default: 'hand',
            description: 'Equipment slot destination (use "off-hand" for shield, totem_of_undying, torch, or secondary items).',
          },
        },
        required: ['itemName'],
        additionalProperties: false,
      },
      async execute({ itemName, destination = 'hand' }, { bot, abortSignal }) {
        const target = normalizeMinecraftName(itemName);
        const currentSlots = getEquippedSlots(bot);
        const destKey = destination === 'off-hand' ? 'offHand' : destination;
        if (currentSlots[destKey] && normalizeMinecraftName(currentSlots[destKey].name) === target) {
          return {
            ok: true,
            equipped: target,
            destination,
            alreadyEquipped: true,
          };
        }

        let item = (bot.inventory?.items() || []).find(
          (i) => normalizeMinecraftName(i.name) === target
        );

        // If item sits in another equipped gear/off-hand slot, unequip it first so we can move it to destination
        if (!item) {
          const equippedMatch = getEquippedGearEntries(bot).find((e) => e.name === target);
          if (equippedMatch && typeof bot.unequip === 'function') {
            await bot.unequip(equippedMatch.destination);
            item = (bot.inventory?.items() || []).find(
              (i) => normalizeMinecraftName(i.name) === target
            );
          }
        }

        if (!item && isCreative(bot)) {
          item = await ensureBuildItem(bot, target, { abortSignal });
        }

        if (!item) {
          return {
            ok: false,
            errorCode: 'ITEM_NOT_IN_INVENTORY',
            error: `Item "${target}" is not in inventory or equipped slots.`,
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
      name: 'unequip_item',
      category: 'inventory',
      description: 'Unequip armor (head, torso, legs, feet, "armor", or "all") or off-hand item back into main inventory so it can be stored or managed.',
      parameters: {
        type: 'object',
        properties: {
          destination: {
            type: 'string',
            enum: ['off-hand', 'head', 'torso', 'legs', 'feet', 'armor', 'all'],
            description: 'Slot or group to unequip ("armor" = all armor slots, "all" = armor + off-hand).',
          },
          itemName: {
            type: 'string',
            description: 'Optional specific equipped item name to unequip (e.g. iron_chestplate, shield).',
          },
        },
        additionalProperties: false,
      },
      async execute({ destination, itemName }, { bot }) {
        let targets = [];
        if (itemName) {
          const norm = normalizeMinecraftName(itemName);
          const groupDests = resolveGroupDestinations(itemName);
          if (groupDests) {
            targets = getEquippedGearEntries(bot, groupDests);
          } else {
            targets = getEquippedGearEntries(bot).filter((e) => e.name === norm);
          }
        } else {
          const dest = destination || 'armor';
          const destList =
            dest === 'armor'
              ? ARMOR_DESTINATIONS
              : dest === 'all'
                ? ALL_EQUIP_DESTINATIONS
                : [dest];
          targets = getEquippedGearEntries(bot, destList);
        }

        if (targets.length === 0) {
          return {
            ok: false,
            errorCode: 'NO_EQUIPPED_ITEM',
            error: itemName
              ? `No equipped item matching "${itemName}" found in armor or off-hand slots.`
              : `No item equipped in "${destination || 'armor'}".`,
          };
        }

        if (bot.currentWindow) {
          bot.closeWindow(bot.currentWindow);
        }

        const unequipped = [];
        for (const entry of targets) {
          const invSummary = summarizeInventory(bot);
          if (invSummary.emptySlots <= 0) {
            return {
              ok: false,
              errorCode: 'INVENTORY_FULL',
              error: `Inventory is full after unequipping ${unequipped.length} item(s). Use drop_items directly or free a slot first.`,
              unequipped,
            };
          }
          await bot.unequip(entry.destination);
          unequipped.push({ slot: entry.destination, name: entry.name, count: entry.count });
        }

        return {
          ok: true,
          unequipped,
          equipped: getEquippedSlots(bot),
        };
      },
    },
    {
      name: 'drop_items',
      category: 'inventory',
      description: 'Drop specified items (including equipped armor via "armor"/"equipped" or specific names, and off-hand items via "off-hand" or item name) when ALLOW_DROP_ITEMS=true.',
      parameters: {
        type: 'object',
        properties: {
          itemName: {
            type: 'string',
            description: 'Minecraft item name to drop, or "armor", "equipped", "gear", "off-hand".',
          },
          count: { type: 'integer', minimum: 1, description: 'Optional count to drop; omits to drop all.' },
        },
        required: ['itemName'],
        additionalProperties: false,
      },
      async execute({ itemName, count }, { bot }) {
        const groupDests = resolveGroupDestinations(itemName);
        if (groupDests) {
          const equippedTargets = getEquippedGearEntries(bot, groupDests);
          if (equippedTargets.length === 0) {
            return {
              ok: false,
              errorCode: 'NO_EQUIPPED_ITEM',
              error: `No items equipped in ${itemName} slot(s).`,
            };
          }

          let remainingLimit = count || Infinity;
          const dropped = [];
          const blocked = [];

          for (const entry of equippedTargets) {
            if (remainingLimit <= 0) break;
            const perm = checkDropPermission(entry.name, config);
            if (!perm.allowed) {
              blocked.push({ item: entry.name, reason: perm.reason });
              continue;
            }
            const qtyDropped = await tossEquippedEntry(
              bot,
              entry,
              Number.isFinite(remainingLimit) ? remainingLimit : null
            );
            remainingLimit -= qtyDropped;
            dropped.push({ slot: entry.destination, name: entry.name, count: qtyDropped });
          }

          if (dropped.length === 0) {
            return {
              ok: false,
              errorCode: 'DROP_NOT_PERMITTED',
              error: blocked[0]?.reason || 'Dropping those equipped items is not permitted.',
              blocked,
            };
          }

          return {
            ok: true,
            dropped,
            blocked,
            equipped: getEquippedSlots(bot),
          };
        }

        const target = normalizeMinecraftName(itemName);
        const perm = checkDropPermission(target, config);
        if (!perm.allowed) {
          return {
            ok: false,
            errorCode: 'DROP_NOT_PERMITTED',
            error: perm.reason,
          };
        }

        const heldMain = countItem(bot, target, { includeEquipped: false });
        const equippedMatches = getEquippedGearEntries(bot).filter((e) => e.name === target);
        const heldEquipped = equippedMatches.reduce((sum, e) => sum + e.count, 0);
        const totalHeld = heldMain + heldEquipped;

        if (totalHeld === 0) {
          return {
            ok: false,
            errorCode: 'ITEM_NOT_IN_INVENTORY',
            error: `No "${target}" found in inventory or equipped slots.`,
          };
        }

        let toDrop = count ? Math.min(totalHeld, count) : totalHeld;
        let droppedTotal = 0;

        if (heldMain > 0 && toDrop > 0) {
          const itemObj = bot.inventory.items().find((i) => normalizeMinecraftName(i.name) === target);
          const dropFromMain = Math.min(heldMain, toDrop);
          if (itemObj && dropFromMain > 0) {
            await bot.toss(itemObj.type, null, dropFromMain);
            droppedTotal += dropFromMain;
            toDrop -= dropFromMain;
          }
        }

        for (const entry of equippedMatches) {
          if (toDrop <= 0) break;
          const droppedFromSlot = await tossEquippedEntry(
            bot,
            entry,
            Number.isFinite(toDrop) ? toDrop : null
          );
          droppedTotal += droppedFromSlot;
          toDrop -= droppedFromSlot;
        }

        return {
          ok: true,
          droppedItem: target,
          droppedCount: droppedTotal,
          remainingCount: Math.max(0, totalHeld - droppedTotal),
        };
      },
    },
  ];
}

module.exports = {
  EQUIPMENT_SLOT_INDEX,
  ARMOR_DESTINATIONS,
  ALL_EQUIP_DESTINATIONS,
  summarizeInventory,
  countItem,
  getEquippedSlots,
  getEquippedGearEntries,
  getEquippedCounts,
  resolveGroupDestinations,
  createInventoryTools,
};
