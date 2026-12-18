'use strict';

const { Vec3 } = require('vec3');

const RANGED_MOBS = new Set(['skeleton', 'stray', 'bogged', 'pillager', 'witch', 'blaze', 'ghast', 'guardian', 'elder_guardian', 'shulker', 'breeze']);
const HAZARDS = /lava|fire|magma|cactus|campfire|powder_snow|sweet_berry/;

function visibleThreat(bot, entity) {
  if (!entity?.position || !bot.entity?.position) return false;
  if (typeof bot.world?.raycast !== 'function') return true;
  const eye = bot.entity.position.offset(0, bot.entity.height ? bot.entity.height * 0.9 : 1.62, 0);
  const aim = entity.position.offset(0, (entity.height || 1.8) * 0.75, 0);
  const delta = aim.minus(eye);
  const length = delta.norm();
  if (length < 0.1) return true;
  return !bot.world.raycast(eye, delta.scaled(1 / length), length);
}

function urgentThreats(bot, survival, { attackerId } = {}) {
  return (survival.nearbyHostiles || []).filter(h => {
    const name = String(h.name).toLowerCase();
    if (name === 'enderman' && h.id !== attackerId) return false;
    const entity = bot.entities?.[h.id] || { position: new Vec3(h.position.x, h.position.y, h.position.z) };
    const radius = name === 'creeper' ? 8 : RANGED_MOBS.has(name) ? 24 : 6.5;
    return h.distance <= radius && (h.id === attackerId || h.distance <= 3 || visibleThreat(bot, entity));
  }).sort((a, b) => (a.name === 'creeper' ? -1 : 0) - (b.name === 'creeper' ? -1 : 0) || a.distance - b.distance);
}

function safeFeet(bot, point) {
  if (typeof bot.blockAt !== 'function') return false;
  const feet = point.floored();
  const below = bot.blockAt(feet.offset(0, -1, 0));
  if (!below || below.boundingBox !== 'block' || HAZARDS.test(below.name)) return false;
  return [feet, feet.offset(0, 1, 0)].every(p => {
    const block = bot.blockAt(p);
    return block && block.boundingBox === 'empty' && !HAZARDS.test(block.name) && !/water/.test(block.name);
  });
}

// Only use direct escape controls on a checked, flat, unobstructed corridor.
function clearEscapeCorridor(bot, target) {
  const start = bot.entity.position;
  const steps = Math.ceil(start.distanceTo(target) * 2);
  for (let n = 1; n <= steps; n++) {
    const p = start.plus(target.minus(start).scaled(n / steps));
    // Check both sides of the player's hitbox as well as its centre.
    if (![p, p.offset(0.3, 0, 0.3), p.offset(-0.3, 0, -0.3), p.offset(0.3, 0, -0.3), p.offset(-0.3, 0, 0.3)].every(v => safeFeet(bot, v))) return false;
  }
  return steps > 0;
}

function escapeCandidates(bot, threats, distance) {
  const start = bot.entity.position;
  const points = [];
  const clearance = p => threats.length ? Math.min(...threats.map(h => p.distanceTo(new Vec3(h.position.x, h.position.y, h.position.z)))) : 0;
  const initial = clearance(start);
  for (let angle = 0; angle < 16; angle++) {
    const theta = angle * Math.PI / 8;
    for (const length of [4, Math.min(8, distance), Math.min(12, distance), distance]) {
      const flat = start.offset(Math.cos(theta) * length, 0, Math.sin(theta) * length);
      for (const dy of [0, 1, -1, 2, -2]) {
        const p = flat.offset(0, dy, 0);
        if (!safeFeet(bot, p)) continue;
        const gain = clearance(p) - initial;
        if (threats.length && gain < 2) continue;
        // Never select an endpoint that runs directly through another hostile.
        const delta = p.minus(start);
        const crossesThreat = threats.some(h => {
          const q = new Vec3(h.position.x, h.position.y, h.position.z).minus(start);
          const t = Math.max(0, Math.min(1, q.dot(delta) / delta.dot(delta)));
          return t > 0.1 && start.plus(delta.scaled(t)).distanceTo(new Vec3(h.position.x, h.position.y, h.position.z)) < Math.min(4, h.distance);
        });
        if (!crossesThreat) points.push({ point: p, gain, direct: dy === 0 && clearEscapeCorridor(bot, p) });
        break;
      }
    }
  }
  // Short direct escapes start moving without waiting for a large A* search.
  return points.sort((a, b) => Number(b.direct) - Number(a.direct) || (a.direct ? a.point.distanceTo(start) - b.point.distanceTo(start) : b.gain - a.gain));
}

module.exports = { RANGED_MOBS, urgentThreats, visibleThreat, safeFeet, clearEscapeCorridor, escapeCandidates };
