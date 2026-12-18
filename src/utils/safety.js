'use strict';

const { normalizeMinecraftName } = require('./validation');
const { isNonSurvivalMode } = require('./creative');

const HOSTILE_MOB_TYPES = new Set([
  'zombie',
  'zombie_villager',
  'husk',
  'drowned',
  'skeleton',
  'stray',
  'bogged',
  'wither_skeleton',
  'creeper',
  'spider',
  'cave_spider',
  'enderman',
  'witch',
  'pillager',
  'vindicator',
  'evoker',
  'ravager',
  'vex',
  'phantom',
  'blaze',
  'ghast',
  'magma_cube',
  'slime',
  'hoglin',
  'piglin_brute',
  'guardian',
  'elder_guardian',
  'shulker',
  'silverfish',
  'endermite',
  'warden',
  'breeze',
]);

const FOOD_MOB_TYPES = new Set([
  'sheep',
  'cow',
  'mooshroom',
  'pig',
  'chicken',
  'rabbit',
  'cod',
  'salmon',
  'goat',
]);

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

/** Return true for natural terrain, stone, ores, and wild trees (never player-crafted masonry/wood/stations). */
function isNaturalTerrainBlock(blockName) {
  const n = normalizeMinecraftName(blockName);
  if (!n || UNBREAKABLE_OR_HAZARD_BLOCKS.has(n)) return false;
  if (NATURAL_TERRAIN_EXACT.has(n)) return true;
  return /_(?:ore|log|leaves)$/.test(n);
}

/**
 * Determine whether a Minecraft username is authorized to command the bot.
 */
function isPlayerAuthorized(username, config) {
  if (!username) return false;
  if (config.chat.allowAllPlayers) return true;
  const normalized = String(username).trim().toLowerCase();
  if (normalized === String(config.minecraft.username).trim().toLowerCase()) {
    return false; // Never obey self
  }
  return config.chat.authorizedPlayers.some(
    (allowed) => String(allowed).trim().toLowerCase() === normalized
  );
}

/**
 * Check if moving to a target position stays within configured safety bounds.
 */
function checkNavigationSafety(bot, targetPos, config) {
  if (!bot || !bot.entity) {
    return { allowed: false, reason: 'Bot is not spawned in the world yet.' };
  }
  if (!targetPos || !Number.isFinite(targetPos.x) || !Number.isFinite(targetPos.y) || !Number.isFinite(targetPos.z)) {
    return { allowed: false, reason: 'Target coordinates must be finite numbers.' };
  }
  if (targetPos.y < -64 || targetPos.y > 320) {
    return { allowed: false, reason: `Target Y=${targetPos.y} is outside valid Minecraft world height (-64 to 320).` };
  }

  const dist = bot.entity.position.distanceTo(targetPos);
  const maxDist = config.safety.maxNavigationDistance;
  if (dist > maxDist) {
    return {
      allowed: false,
      reason: `Destination is ${dist.toFixed(1)} blocks away, exceeding MAX_NAVIGATION_DISTANCE (${maxDist}). Break movement into smaller waypoints.`,
    };
  }
  return { allowed: true, distance: dist };
}

/**
 * Verify whether the bot is allowed to break a given block.
 */
function checkBlockBreakPermission(bot, block, config, memoryManager, options = {}) {
  if (!config.safety.allowBlockBreaking) {
    return { allowed: false, reason: 'Block breaking is disabled by safety configuration (ALLOW_BLOCK_BREAKING=false).' };
  }
  if (!block || !block.position) {
    return { allowed: false, reason: 'No valid block provided.' };
  }
  const blockName = normalizeMinecraftName(block.name);
  if (UNBREAKABLE_OR_HAZARD_BLOCKS.has(blockName)) {
    return { allowed: false, reason: `Cannot break protected/unbreakable block type "${block.name}".` };
  }
  if (block.diggable === false) {
    return { allowed: false, reason: `Block "${block.name}" is not diggable.` };
  }

  // Protect player-built structures or registered protected zones unless explicitly authorized
  if (!config.safety.allowPlayerStructureBreaking && !options.authorizedStructureBreak) {
    if (memoryManager && typeof memoryManager.isProtectedPosition === 'function') {
      const protection = memoryManager.isProtectedPosition(block.position, bot?.game?.dimension || 'overworld', { ignoredZoneNames: options.allowedProtectionNames || [] });
      if (protection.protected) {
        return {
          allowed: false,
          reason: `Block at (${block.position.x}, ${block.position.y}, ${block.position.z}) belongs to a protected structure (${protection.reason}). Explicit authorization is required.`,
        };
      }
    }
  }

  return { allowed: true };
}

/**
 * Check if attacking an entity is permitted under PvP & combat rules.
 */
function checkCombatPermission(entity, config, options = {}) {
  if (!entity) {
    return { allowed: false, reason: 'Target entity does not exist.' };
  }
  if (entity.type === 'player') {
    if (!config.safety.allowPvp && !options.explicitlyAuthorized) {
      return {
        allowed: false,
        reason: 'PvP combat against players is disabled (ALLOW_PVP=false).',
      };
    }
    return { allowed: true, category: 'player' };
  }

  const name = normalizeMinecraftName(entity.name || entity.displayName || '');
  const isHostile = entity.type === 'hostile' || HOSTILE_MOB_TYPES.has(name);
  if (isHostile) {
    if (!config.safety.allowHostileCombat) {
      return { allowed: false, reason: 'Hostile combat is disabled (ALLOW_HOSTILE_COMBAT=false).' };
    }
    return { allowed: true, category: 'hostile' };
  }

  if (options.explicitlyAuthorized) {
    return { allowed: true, category: 'passive_or_neutral' };
  }

  if (options.forFood && FOOD_MOB_TYPES.has(name) && config.safety.allowFoodHunting !== false) {
    return { allowed: true, category: 'food_mob' };
  }

  return {
    allowed: false,
    reason: `Refusing unnecessary combat against non-hostile entity "${name || entity.type}" without explicit authorization.`,
  };
}

/**
 * Check if an item can be dropped from inventory.
 */
function checkDropPermission(itemName, config) {
  if (!config.safety.allowDropItems) {
    return { allowed: false, reason: 'Dropping items is disabled (ALLOW_DROP_ITEMS=false). Store items in a chest instead.' };
  }
  const normalized = normalizeMinecraftName(itemName);
  const protectedSet = new Set(config.safety.protectedItems.map(normalizeMinecraftName));
  if (protectedSet.has(normalized)) {
    return {
      allowed: false,
      reason: `Item "${normalized}" is on the PROTECTED_ITEMS list and cannot be dropped automatically.`,
    };
  }
  return { allowed: true };
}

/**
 * Evaluate current health, hunger, and nearby threats.
 */
function evaluateSurvivalState(bot, config) {
  if (!bot || !bot.entity) {
    return {
      spawned: false,
      health: 0,
      food: 0,
      isCriticalHealth: false,
      isLowHealth: false,
      isLowFood: false,
      shouldRetreat: false,
      nearbyHostiles: [],
    };
  }

  const health = Number.isFinite(bot.health) ? bot.health : 20;
  const food = Number.isFinite(bot.food) ? bot.food : 20;
  const nonSurvival = isNonSurvivalMode(bot);

  if (nonSurvival) {
    return {
      spawned: true,
      creative: String(bot.game?.gameMode || '').toLowerCase() === 'creative',
      health,
      food,
      saturation: Number.isFinite(bot.foodSaturation) ? bot.foodSaturation : 0,
      isCriticalHealth: false,
      isLowHealth: false,
      isLowFood: false,
      shouldRetreat: false,
      nearbyHostiles: [],
    };
  }

  const nearbyHostiles = [];
  if (bot.entities && bot.entity.position) {
    for (const entity of Object.values(bot.entities)) {
      if (!entity || entity === bot.entity || !entity.position) continue;
      const name = normalizeMinecraftName(entity.name || '');
      const isHostile = entity.type === 'hostile' || HOSTILE_MOB_TYPES.has(name);
      if (!isHostile) continue;
      const distance = bot.entity.position.distanceTo(entity.position);
      if (distance <= (config.safety.hostileDetectionRadius ?? 32)) {
        nearbyHostiles.push({
          id: entity.id,
          name: entity.name || 'hostile',
          distance: Number(distance.toFixed(2)),
          position: {
            x: Math.round(entity.position.x * 10) / 10,
            y: Math.round(entity.position.y * 10) / 10,
            z: Math.round(entity.position.z * 10) / 10,
          },
        });
      }
    }
    nearbyHostiles.sort((a, b) => a.distance - b.distance);
  }

  const isCriticalHealth = health <= config.safety.criticalHealthThreshold;
  const isLowHealth = health <= config.safety.lowHealthThreshold;
  const isLowFood = food <= config.safety.lowFoodThreshold;
  const closestThreat = nearbyHostiles[0];
  const shouldRetreat =
    isCriticalHealth || (isLowHealth && Boolean(closestThreat && closestThreat.distance <= 8));

  return {
    spawned: true,
    health,
    food,
    saturation: Number.isFinite(bot.foodSaturation) ? bot.foodSaturation : 0,
    isCriticalHealth,
    isLowHealth,
    isLowFood,
    shouldRetreat,
    nearbyHostiles,
  };
}

module.exports = {
  HOSTILE_MOB_TYPES,
  FOOD_MOB_TYPES,
  UNBREAKABLE_OR_HAZARD_BLOCKS,
  isNaturalTerrainBlock,
  isPlayerAuthorized,
  checkNavigationSafety,
  checkBlockBreakPermission,
  checkCombatPermission,
  checkDropPermission,
  evaluateSurvivalState,
};
