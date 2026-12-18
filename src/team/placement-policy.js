'use strict';

const { fault } = require('./protocol');
const { blockStateToSurvivalItem } = require('../builder/skill-adapter');

const AIR = new Set(['air', 'cave_air', 'void_air']);
const DEFAULTS = new WeakMap();
const DANGEROUS = /^(?:tnt|fire|soul_fire|water|lava|redstone_block|redstone_wire|sponge|wet_sponge|dragon_egg|sand|red_sand|gravel|pointed_dripstone|scaffolding|snow|powder_snow|end_portal|nether_portal|command_block|structure_block|jigsaw|bedrock|barrier)$|(?:_concrete_powder|_anvil|_coral|_coral_fan|_sign|_banner|_head|_skull|_sapling|_button|_pressure_plate)$|^(?:potted_|piston|sticky_piston|observer|dispenser|dropper|repeater|comparator|rail|cactus|sugar_cane|bamboo|chorus_|moving_piston|wither_)/;

function policy(registry, name, properties = {}) {
  const definition = registry.blocksByName[name];
  if (!definition || DANGEROUS.test(name) || properties.waterlogged === 'true' || properties.powered === 'true' || properties.lit === 'true' && !/^(?:campfire|soul_campfire|redstone_lamp)$/.test(name)) throw fault(400, 'UNSUPPORTED_TEAM_BLOCK', `No safe team placement adapter for ${name}.`);
  const item = blockStateToSurvivalItem(name, properties);
  if (!AIR.has(name) && !item.skipPlacement && !registry.itemsByName[item.item]) throw fault(400, 'UNSUPPORTED_TEAM_BLOCK', `No placement item for ${name}.`);
  const states = definition.states || [];
  for (const [key, value] of Object.entries(properties)) {
    const state = states.find((entry) => entry.name === key);
    const valid = state && (state.type === 'bool' ? ['true', 'false'].includes(String(value)) : state.values ? state.values.map(String).includes(String(value)) : Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) < state.num_values);
    if (!valid) throw fault(400, 'UNSUPPORTED_TEAM_STATE', `Invalid ${name} property ${key}=${value}.`);
  }
  if (properties.type === 'double' && name.endsWith('_slab')) throw fault(400, 'UNSUPPORTED_TEAM_STATE', 'Double slab placement needs a separate two-click adapter.');
  if (properties.open === 'true' && !/_(?:door|trapdoor|fence_gate)$/.test(name) || properties.occupied === 'true' || properties.extended === 'true') throw fault(400, 'UNSUPPORTED_TEAM_STATE', `Active state on ${name} is not a construction target.`);
  return item;
}

function defaults(registry, name) {
  if (!DEFAULTS.has(registry)) DEFAULTS.set(registry, new Map());
  const saved = DEFAULTS.get(registry).get(name);
  if (saved) return { ...saved };
  const Block = require('prismarine-block')(registry);
  const definition = registry.blocksByName[name];
  if (!definition) throw fault(400, 'UNKNOWN_BLOCK', `Unknown block ${name}.`);
  const properties = Object.fromEntries(Object.entries(Block.fromStateId(definition.defaultState, 0).getProperties()).map(([key, value]) => [key, String(value)]));
  DEFAULTS.get(registry).set(name, properties);
  return { ...properties };
}

function snapshot(block, position) {
  if (!block) throw fault(409, 'CHUNK_UNLOADED', 'A required world cell is not loaded.');
  return { x: position.x, y: position.y, z: position.z, block: block.name,
    properties: Object.fromEntries(Object.entries(block.getProperties?.() || {}).map(([key, value]) => [key, String(value)])),
    solid: block.boundingBox === 'block' };
}

function matches(actual, expected, { placement = false } = {}) {
  if (!actual || !actual.block) return false;
  if (AIR.has(expected.block)) return AIR.has(actual.block);
  if (actual.block !== expected.block) return false;
  return Object.entries(expected.properties || {}).every(([key, value]) => {
    if (placement && ((expected.block.endsWith('_stairs') && key === 'shape') || /_(?:pane|wall|fence)$/.test(expected.block) && ['north', 'south', 'east', 'west', 'up'].includes(key) || expected.block === 'chest' && key === 'type')) return true;
    return String(actual.properties?.[key]) === String(value);
  });
}

function pairPosition(operation) {
  if (operation.block?.endsWith('_door')) return { x: operation.x, y: operation.y + (operation.properties.half === 'upper' ? -1 : 1), z: operation.z };
  if (operation.block?.endsWith('_bed')) {
    const direction = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }[operation.properties.facing];
    if (!direction) throw fault(400, 'INVALID_PAIR', 'Bed facing is missing.');
    const sign = operation.properties.part === 'head' ? -1 : 1;
    return { x: operation.x + direction[0] * sign, y: operation.y, z: operation.z + direction[1] * sign };
  }
  return null;
}

function supportOffsets(operation) {
  const { block, properties: p = {} } = operation;
  if (/wall_torch$|^ladder$/.test(block)) {
    const dir = { north: [0, 0, 1], south: [0, 0, -1], east: [-1, 0, 0], west: [1, 0, 0] }[p.facing];
    return dir ? [dir] : [];
  }
  if (/lantern$/.test(block)) return p.hanging === 'true' ? [[0, 1, 0]] : [[0, -1, 0]];
  if (/_door$|_bed$|_carpet$|^torch$|^soul_torch$/.test(block)) return [[0, -1, 0]];
  if (p.axis) return p.axis === 'y' ? [[0, -1, 0], [0, 1, 0]] : p.axis === 'x' ? [[-1, 0, 0], [1, 0, 0]] : [[0, 0, -1], [0, 0, 1]];
  return [[0, -1, 0], [-1, 0, 0], [0, 0, -1], [1, 0, 0], [0, 0, 1], [0, 1, 0]].filter(([, y]) => !((p.half === 'top' || p.type === 'top') && y === -1 || (p.half === 'bottom' || p.type === 'bottom') && y === 1));
}

module.exports = { AIR, policy, defaults, snapshot, matches, pairPosition, supportOffsets };
