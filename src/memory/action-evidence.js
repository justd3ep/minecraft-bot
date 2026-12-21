'use strict';

const { FOOD_DROPS } = require('../survival/food-hunting');

const MOVEMENT_TOOLS = new Set(['move_to', 'follow_player', 'explore_area', 'return_to_base', 'flee']);
const EQUIPMENT_TOOLS = new Set(['equip_item', 'unequip_item', 'equip_weapon']);
const OBSERVATION_TOOLS = new Set(['get_inventory', 'get_player_status', 'look_around', 'look_snapshot', 'get_nearby_players',
  'find_nearest_block', 'find_nearest_entity', 'inspect_block', 'inspect_blocks', 'scan_structure', 'get_task_status', 'recall_memory']);
const amount = (state, item) => Number(state?.inventory?.[item] || 0);

function isObservationTool(name, category) {
  return category === 'perception' || OBSERVATION_TOOLS.has(name);
}

function assessAction(name, args, before, after, result = {}) {
  if (isObservationTool(name)) return { result, progress: false, corrected: false };
  const moved = before?.position && after?.position && Math.hypot(after.position.x - before.position.x,
    after.position.y - before.position.y, after.position.z - before.position.z) >= 1;
  const target = name === 'craft_item' ? (result.craftedItem || args?.itemName)
    : name === 'smelt_item' ? (result.outputItem || args?.outputItem) : null;
  const outputAction = name === 'craft_item' || name === 'smelt_item';
  const gain = typeof target === 'string' ? amount(after, target) - amount(before, target) : null;
  let effective = result;
  // Walking to a table/furnace does not prove that its requested output arrived.
  const alreadyProvisioned = result.creativeProvisioned && amount(after, target) >= (args?.count || 1);
  if (result.ok && outputAction && gain !== null && gain <= 0 && !alreadyProvisioned) {
    effective = { ...result, ok: false, errorCode: name === 'craft_item' ? 'CRAFT_OUTPUT_UNVERIFIED' : 'SMELT_OUTPUT_UNVERIFIED',
      error: `No observed inventory gain for ${target}; incidental movement/ingredient loss is not success.`,
      evidence: { version: 1, claimedOk: true, observedGain: gain } };
  }
  const gearChanged = EQUIPMENT_TOOLS.has(name) && before && after &&
    (before.heldItem !== after.heldItem || before.offHand !== after.offHand ||
      (before.armor || []).some((item, slot) => item !== after.armor?.[slot]));
  const huntYield = name === 'hunt_food' && Array.isArray(result.hunted) && result.hunted.some(species => {
    if (!Object.hasOwn(FOOD_DROPS, species)) return false;
    const raw = FOOD_DROPS[species];
    return [raw, `cooked_${raw}`].some(item => amount(after, item) > amount(before, item) ||
      (result.ate === item && amount(before, item) === 0 &&
        ((after?.food || 0) > (before?.food || 0) || (after?.saturation || 0) > (before?.saturation || 0))));
  });
  const typedProgress = outputAction ? gain > 0 : name === 'eat_food'
    ? ((after?.food || 0) > (before?.food || 0) || (after?.saturation || 0) > (before?.saturation || 0) ||
      (result.ate && amount(after, result.ate) < amount(before, result.ate)))
    : Boolean(result.placedCount > 0 || result.placed > 0 || result.placedBlock || result.minedCount > 0 || result.minedBlock ||
      result.verification?.complete || gearChanged || huntYield || result.deposited || result.withdrawn ||
      (name === 'sleep_in_bed' && result.bedPosition && (result.wokeNormally || result.stillSleeping)) ||
      (MOVEMENT_TOOLS.has(name) && moved));
  return { result: effective, progress: Boolean(effective.ok && !effective.partial && !effective.failedCount && typedProgress),
    corrected: effective !== result };
}

// Preconditions for a short retry pause. World mutation and moving to a new
// position permit another attempt; inventory changes permit new recipes/tools.
function retrySignature(state, args) {
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value;
  const inventory = Object.fromEntries(Object.entries(state?.inventory || {}).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify([state?.gameMode, state?.dimension, state?.position, inventory, state?.heldItem,
    state?.worldSession, state?.worldRevision, canonical(args)]);
}

const RETRY_ERRORS = new Set(['CRAFT_OUTPUT_UNVERIFIED', 'CRAFT_RESULT_UNVERIFIED', 'CRAFT_SYNC_TIMEOUT',
  'SMELT_OUTPUT_UNVERIFIED', 'MISSING_INGREDIENTS', 'MISSING_SMELT_INPUT', 'MISSING_FUEL', 'INSUFFICIENT_TOOL_TIER',
  'CRAFTING_TABLE_REQUIRED', 'NO_REACHABLE_BLOCKS', 'MINING_ACCESS_BLOCKED', 'PLACEMENT_NOT_VERIFIED']);

module.exports = { assessAction, isObservationTool, retrySignature, RETRY_ERRORS };
