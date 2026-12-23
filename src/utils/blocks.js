'use strict';

const { normalizeMinecraftName } = require('./validation');

const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air']);
const WATER_RE = /^(?:flowing_)?water$/;
const LAVA_RE = /^(?:flowing_)?lava$/;
const HAZARD_NO_WATER_RE = /^(?:(?:flowing_)?lava|fire|soul_fire|campfire|soul_campfire|cactus|magma_block|powder_snow|sweet_berry_bush)$/;
const HAZARD_WITH_WATER_RE = /^(?:(?:flowing_)?(?:lava|water)|fire|soul_fire|campfire|soul_campfire|cactus|magma_block|powder_snow|sweet_berry_bush)$/;
const BARRIER_RE = /(?:_fence|_fence_gate|_wall|_door|_trapdoor|_pane)$|^(?:iron_bars|barrier)$/;
const DOOR_OR_FENCE_RE = /(?:_door|_trapdoor|_fence|_fence_gate|_wall)$|^iron_bars$/;
const CONTAINER_RE = /^(?:chest|trapped_chest|barrel|ender_chest)$/;
const FURNACE_RE = /^(?:furnace|blast_furnace|smoker)$/;
const FOLIAGE_ROOF_RE = /(?:_leaves|_log|_wood|vine|mushroom_block)$/;

const UNBREAKABLE_OR_HAZARD_BLOCKS = new Set([
  'bedrock',
  'barrier',
  'command_block',
  'chain_command_block',
  'repeating_command_block',
  'end_portal_frame',
  'end_portal',
  'nether_portal',
  'lava',
  'water',
  'air',
  'cave_air',
  'void_air',
]);

const NATURAL_TERRAIN_EXACT = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
  'mud',
  'muddy_mangrove_roots',
  'sand',
  'red_sand',
  'gravel',
  'clay',
  'stone',
  'deepslate',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'calcite',
  'dripstone_block',
  'sandstone',
  'red_sandstone',
  'moss_block',
  'snow_block',
  'ice',
  'packed_ice',
  'netherrack',
  'basalt',
  'blackstone',
  'end_stone',
  'ancient_debris',
  'raw_iron_block',
  'raw_copper_block',
  'raw_gold_block',
  'amethyst_block',
  'amethyst_cluster',
  'budding_amethyst',
]);

const NATURAL_ACCESS_BLOCKS = new Set([
  'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium',
  'sand', 'red_sand', 'gravel', 'mud', 'clay', 'stone', 'cobblestone',
  'deepslate', 'tuff', 'granite', 'diorite', 'andesite', 'calcite', 'dripstone_block',
  'blackstone', 'basalt', 'end_stone', 'netherrack', 'snow_block', 'oak_leaves', 'birch_leaves',
  'spruce_leaves', 'jungle_leaves', 'acacia_leaves', 'dark_oak_leaves',
  'mangrove_leaves', 'cherry_leaves',
]);

function isWaterBlock(name) {
  return WATER_RE.test(name || '');
}

function isLavaBlock(name) {
  return LAVA_RE.test(name || '');
}

function isHazardBlock(name, { includeWater = false } = {}) {
  return (includeWater ? HAZARD_WITH_WATER_RE : HAZARD_NO_WATER_RE).test(name || '');
}

function isBarrierBlock(name) {
  return BARRIER_RE.test(name || '');
}

function isNaturalTerrainBlock(blockName) {
  const n = normalizeMinecraftName(blockName);
  if (!n || UNBREAKABLE_OR_HAZARD_BLOCKS.has(n)) return false;
  if (NATURAL_TERRAIN_EXACT.has(n)) return true;
  return /_(?:ore|log|leaves)$/.test(n);
}

function isNaturalAccessBlock(blockName) {
  return NATURAL_ACCESS_BLOCKS.has(blockName || '');
}

function isFoliageRoofBlock(name) {
  return FOLIAGE_ROOF_RE.test(name || '');
}

module.exports = {
  AIR_BLOCKS,
  WATER_RE,
  LAVA_RE,
  HAZARD_NO_WATER_RE,
  HAZARD_WITH_WATER_RE,
  BARRIER_RE,
  DOOR_OR_FENCE_RE,
  CONTAINER_RE,
  FURNACE_RE,
  FOLIAGE_ROOF_RE,
  UNBREAKABLE_OR_HAZARD_BLOCKS,
  NATURAL_TERRAIN_EXACT,
  NATURAL_ACCESS_BLOCKS,
  isWaterBlock,
  isLavaBlock,
  isHazardBlock,
  isBarrierBlock,
  isNaturalTerrainBlock,
  isNaturalAccessBlock,
  isFoliageRoofBlock,
};
