'use strict';

const { normalizeMinecraftName } = require('../utils/validation');
const { isNaturalTerrainBlock } = require('../utils/safety');
const { goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');
const { visibleThreat } = require('./threats');
const { rankWalkRoutes } = require('./route-probe');
const { navigationFailure } = require('../bot/navigation-failures');

const FOOD_DROPS = Object.freeze({ cow: 'beef', mooshroom: 'beef', pig: 'porkchop', sheep: 'mutton', chicken: 'chicken', rabbit: 'rabbit' });
const LAND_FOOD_ANIMALS = new Set(Object.keys(FOOD_DROPS));
const BARRIERS = /(?:_fence|_fence_gate|_wall|_door|_trapdoor|_pane)$|^(?:iron_bars|barrier)$/;
const HAZARDS = /^(?:lava|water|powder_snow|fire|soul_fire|campfire|soul_campfire|cactus|magma_block)$/;
const NEIGHBORS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const OPEN_GROUND_RADIUS = 16;

function canOccupy(block) {
  return block?.boundingBox === 'empty' && !BARRIERS.test(block.name) && !HAZARDS.test(block.name);
}

function groundBlocker(bot, position, height, blocks) {
  // An animal in a pen cannot walk out over fences or through doors.
  // Gates count as part of a pen even when a player opens one briefly.
  const origin = position.floored();
  const queue = [origin];
  const visited = new Set([origin.toString()]);
  let foundBarrier = false;
  let unloaded = false;
  let naturalFooting = 0;
  let naturalSpread = 0;
  const at = point => {
    const key = point.toString();
    if (!blocks.has(key)) blocks.set(key, bot.blockAt(point));
    return blocks.get(key);
  };

  for (let i = 0; i < queue.length; i++) {
    const point = queue[i];
    for (const [dx, dz] of NEIGHBORS) {
      for (const dy of [0, 1, -1]) {
        const next = point.offset(dx, dy, dz);
        const key = next.toString();
        if (visited.has(key) || Math.abs(next.y - origin.y) > 5) continue;
        const ground = at(next.offset(0, -1, 0));
        const body = height > 1 ? [at(next), at(next.offset(0, 1, 0))] : [at(next)];
        if ([ground, ...body].some(block => !block)) unloaded = true;
        if ([ground, ...body].some(block => block && BARRIERS.test(block.name)) ||
            body.some(block => block?.boundingBox === 'block' && !HAZARDS.test(block.name) && !isNaturalTerrainBlock(block.name))) foundBarrier = true;
        if (ground?.boundingBox !== 'block' || BARRIERS.test(ground.name) || HAZARDS.test(ground.name) || !body.every(canOccupy)) continue;
        if (dy === 1 && !canOccupy(at(point.offset(0, height, 0)))) continue;
        if (dy === -1 && !canOccupy(at(next.offset(0, height, 0)))) continue;
        const spread = Math.max(Math.abs(next.x - origin.x), Math.abs(next.z - origin.z));
        if (spread >= OPEN_GROUND_RADIUS) return null;
        if (isNaturalTerrainBlock(ground.name)) {
          naturalFooting++;
          naturalSpread = Math.max(naturalSpread, spread);
        }
        visited.add(key);
        queue.push(next);
      }
    }
  }
  // A riverbank or terraced hillside can run out of dry land well before 16 blocks.
  if (foundBarrier) return 'enclosed';
  if (!unloaded && naturalFooting >= 8 && naturalSpread >= 3 && isNaturalTerrainBlock(at(origin.offset(0, -1, 0))?.name)) return null;
  return unloaded ? 'unloaded terrain' : 'unverified footing';
}

function foodAnimalBlocker(bot, entity, memoryManager, blocks) {
  if (!entity?.position || entity === bot.entity || entity.isValid === false || entity.health === 0 ||
      !LAND_FOOD_ANIMALS.has(normalizeMinecraftName(entity.name || '')) || !bot.blockAt) return 'unavailable';
  const data = bot.registry?.entitiesByName?.[normalizeMinecraftName(entity.name)];
  const keys = data?.metadataKeys;
  const nameIndex = keys?.indexOf('custom_name') ?? -1;
  const babyIndex = keys?.indexOf('baby') ?? -1;
  if (entity.isBaby || (babyIndex >= 0 && entity.metadata?.[babyIndex])) return 'juvenile';
  if (entity.owner || entity.vehicle || entity.customName || entity.nameTag || entity.leashed || entity.metadata?.[nameIndex >= 0 ? nameIndex : 2]) return 'named or kept';
  if (memoryManager?.isProtectedPosition?.(entity.position.floored(), bot.game?.dimension || 'overworld')?.protected) return 'protected area';
  const height = Math.ceil(data?.height || entity.height || 1.8);
  return groundBlocker(bot, entity.position, height, blocks);
}

function canHuntFoodAnimal(bot, entity, memoryManager) {
  return !foodAnimalBlocker(bot, entity, memoryManager, new Map());
}

function isInCave(bot, position) {
  const feet = position.floored();
  const mobBlock = bot.blockAt?.(feet);
  if (typeof mobBlock?.skyLight !== 'number' || mobBlock.skyLight > 2) return false;
  let roofBlocks = 0;
  for (let dy = 2; dy <= 14; dy++) {
    const above = bot.blockAt?.(feet.offset(0, dy, 0));
    if (!above || above.boundingBox !== 'block') continue;
    if (/(?:_leaves|_log|_wood|vine|mushroom_block)$/.test(above.name || '')) continue;
    if (++roofBlocks >= 2) return true;
  }
  return false;
}

function findFoodAnimal(bot, { maxDistance, mobType, entityId, memoryManager, shouldTry = () => true, diagnostics }) {
  const animals = entityId === undefined ? Object.values(bot.entities || {}) : [bot.entities?.[entityId]];
  const origin = bot.entity.position;
  const botBlock = bot.blockAt?.(origin.floored());
  const botOnSurface = typeof botBlock?.skyLight === 'number' && botBlock.skyLight >= 8;
  const candidates = animals.filter(entity => {
    if (!entity?.position || origin.distanceTo(entity.position) > maxDistance) return false;
    const name = normalizeMinecraftName(entity.name || '');
    return LAND_FOOD_ANIMALS.has(name) && (!mobType || name === mobType);
  });
  candidates.sort((a, b) => origin.distanceTo(a.position) - origin.distanceTo(b.position));
  if (diagnostics) diagnostics.seen = candidates.length;
  const blocks = new Map();
  const eligible = [];
  const limit = bot.pathfinder?.getPathFromTo ? 3 : 1;
  for (const entity of candidates) {
    let reason = !shouldTry(entity) ? 'unavailable for this hunt' : null;
    if (!reason && entityId === undefined) {
      if (Math.abs(entity.position.y - origin.y) > 10) reason = 'too far above or below';
      else if (navigationFailure(bot, 'animal', entity.position)) reason = 'recent route failure';
      else if (botOnSurface && isInCave(bot, entity.position)) reason = 'in cave';
    }
    if (!reason) reason = foodAnimalBlocker(bot, entity, memoryManager, blocks);
    if (reason && diagnostics) {
      diagnostics.rejected ||= {};
      diagnostics.rejected[reason] = (diagnostics.rejected[reason] || 0) + 1;
    }
    if (!reason) eligible.push(entity);
    if (eligible.length >= limit) break;
  }
  if (eligible.length < 2) return eligible[0];
  return rankWalkRoutes(bot, eligible.map(entity => ({
    entity, position: entity.position, kind: 'animal', goal: new FoodApproachGoal(bot, entity),
  })))[0]?.entity;
}

// A normal follow goal can finish on the opposite side of a wall. Aim for
// a reachable standing cell with a clear swing, and track moving animals.
class FoodApproachGoal extends goals.GoalFollow {
  constructor(bot, animal) {
    super(animal, 0);
    this.bot = bot;
    this.reach = Math.min(bot.pvp?.attackRange ?? 3.2, 3);
  }

  isEnd(node) {
    const feet = new Vec3(node.x + 0.5, node.y, node.z + 0.5);
    return feet.distanceTo(this.entity.position) <= this.reach && visibleThreat(this.bot, this.entity, feet);
  }
}

module.exports = { FOOD_DROPS, FoodApproachGoal, canHuntFoodAnimal, findFoodAnimal };
