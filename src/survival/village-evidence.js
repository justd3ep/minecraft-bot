'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');

const bed = name => typeof name === 'string' && name.endsWith('_bed');
const point = p => new Vec3(p.x, p.y, p.z);
const xyz = p => ({ x: p.x, y: p.y, z: p.z });

function villageSigns(bot, p, radius = 48) {
  const villagers = Object.values(bot.entities || {}).filter(e => e?.name === 'villager' && e.isValid !== false &&
    e.position?.distanceTo(p) <= radius && Math.abs(e.position.y - p.y) <= 8);
  const markers = bot.findBlocks?.({ point: p, matching: b => b.name === 'bell' || (bed(b.name) && b.getProperties?.().part === 'foot'),
    maxDistance: radius, count: 10 }) || [];
  const blocks = markers.map(pos => bot.blockAt(pos)).filter(Boolean);
  const bells = blocks.filter(b => b.name === 'bell');
  const beds = blocks.filter(b => bed(b.name));
  // A lone villager, bed, or bell can belong to a player. Require overlapping town evidence.
  const centers = villagers.filter(v => bells.some(b => b.position.distanceTo(v.position) <= 28) ||
    beds.filter(b => b.position.distanceTo(v.position) <= 24).length >= 2).map(v => v.position);
  if (centers.length === 0) centers.push(...bells.filter(b => beds.some(other => other.position.distanceTo(b.position) <= 24)).map(b => b.position));
  return { center: centers.sort((a, b) => a.distanceTo(p) - b.distanceTo(p))[0], villagers, beds };
}

function protectedPoint(memory, bot, pos) {
  return memory?.isProtectedPosition?.(pos, bot.game.dimension)?.protected === true;
}

function villageSupplyChest(bot, pos, memory, signs) {
  const b = bot.blockAt(pos);
  if (b?.name !== 'chest' || b.getProperties?.().type !== 'single' || protectedPoint(memory, bot, pos)) return false;
  if (memory?.getChestAt?.(pos.x, pos.y, pos.z, bot.game.dimension)) return false;
  if (b.entity?.CustomName || b.entity?.Lock || b.entity?.value?.CustomName || b.entity?.value?.Lock) return false;
  if (!signs.center || signs.center.distanceTo(pos) > 36 || !signs.villagers.some(v => v.position.distanceTo(pos) <= 32)) return false;
  // Skip exposed storage and chests outside the observed village buildings.
  const overhead = [2, 3, 4, 5].map(y => bot.blockAt(pos.offset(0, y, 0)));
  return overhead.some(block => block?.boundingBox === 'block' &&
    /(?:_planks|_stairs|_slab|cobblestone|terracotta|sandstone)$/.test(block.name)) &&
    [[1,0],[-1,0],[0,1],[0,-1]].some(([dx, dz]) => /(?:_planks|cobblestone|terracotta|sandstone)$/
      .test(bot.blockAt(pos.offset(dx, 0, dz))?.name));
}

function usableVillageBed(bot, block, memory) {
  const facing = block?.getProperties?.().facing;
  const step = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }[facing];
  if (!step || [true, 'true'].includes(block.getProperties?.().occupied)) return null;
  const foot = block.position;
  const head = foot.offset(step[0], 0, step[1]);
  const other = bot.blockAt(head);
  if (other?.name !== block.name || other.getProperties?.().part !== 'head' ||
      [foot, head].some(p => protectedPoint(memory, bot, p))) return null;
  return { foot: xyz(foot), head: xyz(head) };
}

function villageBlockGoal(bot, position) {
  return bot.world?.raycast ? new goals.GoalLookAtBlock(position, bot.world, { reach: 4 }) :
    new goals.GoalNear(position.x, position.y, position.z, 2);
}

module.exports = { villageSigns, villageSupplyChest, usableVillageBed, villageBlockGoal, point, xyz };
