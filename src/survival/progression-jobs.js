'use strict';

const { getEquippedSlots } = require('../tools/inventory');
const { FUEL_ITEMS } = require('../planning/crafting-planner');
const { readyFoodPoints } = require('./meal-reserve');

const ARMOUR = { head: ['helmet', 5], torso: ['chestplate', 8], legs: ['leggings', 7], feet: ['boots', 4] };
const ironGear = type => new RegExp(`^(?:iron|diamond|netherite)_${type}$`);
const copperOrBetterGear = type => new RegExp(`^(?:copper|iron|diamond|netherite)_${type}$`);
const craft = itemName => ({ key: `craft:${itemName}`, label: `Craft ${itemName}`, tool: 'craft_item', args: { itemName, count: 1 } });

// A checkpoint describes the unmet milestone. Its prerequisites are read from
// current inventory/equipment, so losing gear never advances the old cursor.
function progressionJob(routine, bot, counts) {
  const readyPoints = readyFoodPoints(bot);
  const miningReserve = routine.config.safety.survivalFoodReserve ?? 24;
  if (readyPoints < Math.min(12, miningReserve) && !routine.pendingIron) {
    const food = routine.foodAction(bot, counts, { nearbyOnly: true, mealTarget: 3 });
    if (routine.ready(food) && ['hunt_food', 'smelt_item'].includes(food.tool)) return { id: 'stock-food', action: food };
  }
  const target = routine.starterTarget(bot, counts);
  if (target) return { id: 'starter-kit', action: routine.starterAction(bot, counts, target) };

  const has = type => Object.keys(counts).some(n => ironGear(type).test(n) && counts[n] > 0);
  const equipped = getEquippedSlots(bot);
  const needsShovel = !Object.keys(counts).some(n => counts[n] > 0 && /^(?:stone|copper|iron|diamond|netherite)_shovel$/.test(n));
  if (needsShovel) return { id: 'starter-kit', action: routine.starterAction(bot, counts, 'stone_shovel') };
  const armour = Object.entries(ARMOUR).find(([slot, [type]]) => !ironGear(type).test(equipped[slot]?.name));
  const carried = armour && Object.keys(counts).find(n => ironGear(armour[1][0]).test(n) && counts[n] > 0);
  if (carried) return { id: 'equip-iron', action: { key: `equip:${carried}`, label: `Equip ${carried}`,
    tool: 'equip_item', args: { itemName: carried, destination: armour[0] },
    verify: () => getEquippedSlots(bot)[armour[0]]?.name === carried } };
  const copperSlot = Object.entries(ARMOUR).find(([slot, [type]]) => !copperOrBetterGear(type).test(equipped[slot]?.name) && (counts[`copper_${type}`] || 0) > 0);
  if (copperSlot) {
    const copperPiece = `copper_${copperSlot[1][0]}`;
    return { id: 'equip-copper', action: { key: `equip:${copperPiece}`, label: `Equip ${copperPiece}`,
      tool: 'equip_item', args: { itemName: copperPiece, destination: copperSlot[0] },
      verify: () => getEquippedSlots(bot)[copperSlot[0]]?.name === copperPiece } };
  }
  const hasShield = equipped.offHand?.name === 'shield' || (counts.shield || 0) > 0;
  const plankCount = Object.entries(counts).reduce((sum, [n, c]) => sum + (n.endsWith('_planks') ? c : 0), 0);
  if (!hasShield && !routine.automaticCraftingPaused && (counts.iron_ingot || 0) >= 1 && plankCount >= 6 &&
      bot.registry?.itemsByName?.shield) {
    return { id: 'craft-shield', action: routine.starterAction(bot, counts, 'shield') };
  }

  const missing = !has('pickaxe') ? ['pickaxe', 3] : !has('axe') ? ['axe', 3] : armour?.[1];
  const reserve = Math.max(20, routine.config.safety.survivalCookedFoodReserve ?? 20);
  if (!missing) {
    if (routine.cookedFoodCount(bot) < reserve || routine.foodReserve(bot) < (routine.config.safety.survivalFoodReserve ?? 24)) {
      return { id: 'diamond-provisions', action: routine.foodAction(bot, counts, { mealTarget: reserve }) };
    }
    if (counts.diamond > 0) return { id: 'ready' };
    return { id: 'mine-diamond', action: routine.harvest(bot, block =>
      /^(?:deepslate_)?diamond_ore$/.test(block.name), 'Collect an exposed diamond', block => exposed(bot, block)) };
  }

  // Eat/restock a small reserve before spending long stretches smelting.
  if (((bot.food ?? 20) < 18 || readyPoints < Math.min(12, miningReserve)) && !routine.pendingIron) {
    const food = routine.foodAction(bot, counts, { mealTarget: 3 });
    if (routine.ready(food)) return { id: 'stock-food', action: food };
  }
  const [piece, needed] = missing;
  if (routine.automaticCraftingPaused) return { id: 'equip-iron' };
  if ((counts.iron_ingot || 0) >= needed) {
    return { id: 'equip-iron', action: routine.starterAction(bot, counts, `iron_${piece}`) };
  }
  if ((counts.raw_iron || 0) >= 1 || routine.pendingIron) {
    const returning = !routine.campFurnace(bot) && routine.camp.returnForStation(bot, routine, 'furnace');
    if (returning) return { id: 'smelt-iron', action: returning };
    let action = { key: 'smelt:iron', label: 'Smelt and collect iron at the furnace', tool: 'smelt_item',
      args: { inputItem: 'raw_iron', outputItem: 'iron_ingot', count: Math.min(2, needed - (counts.iron_ingot || 0)), resumeExisting: true },
      timeoutMs: 35000 };
    if (!FUEL_ITEMS.some(f => counts[f.name] > 0) && routine.needsIronFuel) {
      action = routine.harvest(bot, block => /^(?:deepslate_)?coal_ore$/.test(block.name),
        'Mine exposed coal for the furnace', block => exposed(bot, block)) || routine.treeAction(bot);
    }
    return { id: 'smelt-iron', action };
  }
  const supportsCopper = Boolean(bot.registry?.itemsByName?.copper_pickaxe);
  if (supportsCopper && !copperOrBetterGear(piece).test(piece === 'pickaxe' || piece === 'axe'
    ? Object.keys(counts).find(n => copperOrBetterGear(piece).test(n) && counts[n] > 0) || ''
    : equipped[armour?.[0]]?.name || '')) {
    const copperItem = `copper_${piece}`;
    if ((counts.copper_ingot || 0) >= needed && bot.registry?.itemsByName?.[copperItem]) {
      return { id: 'equip-copper', action: routine.starterAction(bot, counts, copperItem) };
    }
    if ((counts.raw_copper || 0) >= 1 && (counts.copper_ingot || 0) < needed && !routine.pendingIron) {
      const returning = !routine.campFurnace(bot) && routine.camp.returnForStation(bot, routine, 'furnace');
      if (returning) return { id: 'smelt-copper', action: returning };
      return { id: 'smelt-copper', action: { key: 'smelt:copper', label: 'Smelt copper ingots for interim gear', tool: 'smelt_item',
        args: { inputItem: 'raw_copper', outputItem: 'copper_ingot', count: Math.min(2, needed - (counts.copper_ingot || 0)), resumeExisting: true },
        timeoutMs: 35000 } };
    }
  }
  if (readyPoints < miningReserve) {
    const food = routine.foodAction(bot, counts);
    if (food || (bot.food ?? 20) < 18 || (bot.health ?? 20) < 16 || (routine.searchSteps || 0) < 2) {
      return { id: 'stock-food-before-mining', action: food };
    }
  }
  const ironAction = routine.ready({ key: 'harvest:iron:cooldown' }) &&
    routine.harvest(bot, block => /^(?:deepslate_)?iron_ore$/.test(block.name),
      'Mine exposed iron for the next upgrade', block => exposed(bot, block, 12));
  if (ironAction) return { id: 'mine-iron', action: ironAction };
  const needsCopperArmour = supportsCopper && Object.entries(ARMOUR).some(([slot, [type]]) => !copperOrBetterGear(type).test(equipped[slot]?.name || ''));
  if (needsCopperArmour && (counts.raw_copper || 0) < 8 && (counts.copper_ingot || 0) < 8 &&
      routine.ready({ key: 'harvest:copper:cooldown' })) {
    const copperAction = routine.harvest(bot, block => /^(?:deepslate_)?copper_ore$/.test(block.name),
      'Mine exposed copper for interim armour', block => exposed(bot, block, 10));
    if (copperAction) return { id: 'mine-copper', action: copperAction };
  }
  const nightOrDusk = bot.game?.dimension !== 'the_nether' && bot.game?.dimension !== 'the_end' &&
    Number.isFinite(bot.time?.timeOfDay) && bot.time.timeOfDay >= 11500 && bot.time.timeOfDay <= 23458;
  const stairs = !nightOrDusk && readyPoints >= miningReserve &&
    (bot.entity?.position?.y ?? 64) > 40 &&
    routine.ready({ key: 'iron:staircase' }) &&
    routine.stoneStaircaseAction?.(bot, {
      key: 'iron:staircase',
      label: 'Dig a safe staircase down to search for iron',
      depth: 6,
      maxBlocks: 20,
    });
  return { id: 'mine-iron', action: stairs || null };
}

function exposed(bot, block, maxDy = 4) {
  return Math.abs(block.position.y - bot.entity.position.y) <= maxDy &&
    [[1,0,0],[-1,0,0],[0,1,0],[0,0,1],[0,0,-1]].some(offset => bot.blockAt(block.position.offset(...offset))?.name === 'air');
}

module.exports = { progressionJob };
