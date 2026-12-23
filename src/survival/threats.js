'use strict';

const { Vec3 } = require('vec3');
const { HAZARD_NO_WATER_RE: HAZARDS } = require('../utils/blocks');

const RANGED_MOBS = new Set(['skeleton', 'stray', 'bogged', 'pillager', 'witch', 'blaze', 'ghast', 'guardian', 'elder_guardian', 'shulker', 'breeze']);
const SPIDERS = new Set(['spider', 'cave_spider']);
const threatMemory = new WeakMap();

function recentThreats(bot) {
  let state = threatMemory.get(bot);
  if (!state) {
    state = { entries: new Map() };
    threatMemory.set(bot, state);
    bot.on?.('spawn', () => state.entries.clear());
  }
  const context = `${bot.game?.dimension}/${bot.game?.gameMode}`;
  if (state.context !== context || state.entity !== bot.entity) state.entries.clear();
  state.context = context;
  state.entity = bot.entity;
  for (const [id, until] of state.entries) if (until <= Date.now()) state.entries.delete(id);
  return state.entries;
}

function visibleThreat(bot, entity, feet = bot.entity?.position) {
  if (!entity?.position || !feet) return false;
  if (typeof bot.world?.raycast !== 'function') return true;
  const eye = feet.offset(0, bot.entity.height ? bot.entity.height * 0.9 : 1.62, 0);
  const aim = entity.position.offset(0, (entity.height || 1.8) * 0.75, 0);
  const delta = aim.minus(eye);
  const length = delta.norm();
  if (length < 0.1) return true;
  return !bot.world.raycast(eye, delta.scaled(1 / length), length);
}

function urgentThreats(bot, survival, { attackerId } = {}) {
  const recent = recentThreats(bot);
  return (survival.nearbyHostiles || []).filter(h => {
    const name = String(h.name).toLowerCase();
    if (name === 'enderman' && h.id !== attackerId) return false;
    const entity = bot.entities?.[h.id] || { position: new Vec3(h.position.x, h.position.y, h.position.z) };
    if (entity.isValid === false || entity.health === 0) { recent.delete(h.id); return false; }
    if (h.id !== attackerId && SPIDERS.has(name) && bot.time?.isDay && !bot.isRaining && h.distance > 3.5 && (bot.health ?? 20) >= 16) {
      const block = bot.blockAt?.(entity.position.floored());
      if (Math.max(block?.skyLight || 0, block?.light || 0) >= 12) return false;
    }
    const radius = name === 'creeper' ? 12 : RANGED_MOBS.has(name) ? 24
      : /^(?:zombie(?:_villager)?|husk|drowned)$/.test(name) || SPIDERS.has(name) ? 16 : 12;
    const immediate = h.distance <= radius && (h.id === attackerId || h.distance <= 3 || visibleThreat(bot, entity));
    if (immediate && !RANGED_MOBS.has(name)) recent.set(h.id, Date.now() + 8000);
    // Clearing a trigger radius or briefly passing behind a tree is not a safe
    // escape. Keep recent pursuers active until there is additional separation.
    return immediate || (!RANGED_MOBS.has(name) && recent.has(h.id) && h.distance <= radius + 8);
  }).sort((a, b) => (a.name === 'creeper' ? -1 : 0) - (b.name === 'creeper' ? -1 : 0) || a.distance - b.distance);
}

function safeFeet(bot, point) {
  if (typeof bot.blockAt !== 'function') return false;
  const feet = point.floored();
  const below = bot.blockAt(feet.offset(0, -1, 0));
  if (!below || below.boundingBox !== 'block' || HAZARDS.test(below.name)) return false;
  return openSpace(bot, feet) && openSpace(bot, feet.offset(0, 1, 0));
}

function openSpace(bot, point) {
  const block = bot.blockAt(point);
  return block?.boundingBox === 'empty' && !HAZARDS.test(block.name) && !/water/.test(block.name);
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

// Check a hilly escape line allowing +/-1 block steps with headroom so
// sprint-jump escapes work in uneven terrain (e.g. taiga) without slow 1-block A*.
function clearSteppedEscapeCorridor(bot, target) {
  const start = bot.entity.position;
  const steps = Math.ceil(start.distanceTo(target) * 2);
  if (steps <= 0) return { ok: false, stepped: false };
  let currY = Math.floor(start.y);
  let stepped = false;
  for (let n = 1; n <= steps; n++) {
    const base = start.plus(target.minus(start).scaled(n / steps));
    const prefer = target.y - currY;
    const dys = prefer > 0.25 ? [1, 0, -1] : prefer < -0.25 ? [-1, 0, 1] : [0, 1, -1];
    let found = null;
    for (const dy of dys) {
      const candidate = new Vec3(base.x, currY + dy, base.z);
      if (dy !== 0) {
        const prevTop = new Vec3(base.x, dy > 0 ? currY + 2 : currY + 1, base.z).floored();
        if (!openSpace(bot, prevTop)) continue;
      }
      if (!safeFeet(bot, candidate)) continue;
      const corners = [candidate.offset(0.3, 0, 0.3), candidate.offset(-0.3, 0, -0.3), candidate.offset(0.3, 0, -0.3), candidate.offset(-0.3, 0, 0.3)];
      const solidSafe = p => {
        const b = bot.blockAt(p.floored());
        return b?.boundingBox === 'block' && !HAZARDS.test(b.name);
      };
      const cornerOk = c => safeFeet(bot, c) || (
        openSpace(bot, c.offset(0, 1, 0)) && (
          (solidSafe(c) && openSpace(bot, c.offset(0, 2, 0))) ||
          (openSpace(bot, c) && solidSafe(c.offset(0, -2, 0)))
        )
      );
      if (corners.every(cornerOk)) {
        found = dy;
        break;
      }
    }
    if (found === null) return { ok: false, stepped: false };
    if (found !== 0) { currY += found; stepped = true; }
  }
  if (Math.abs(currY - Math.floor(target.y)) > 1) return { ok: false, stepped: false };
  return { ok: true, stepped };
}

function escapeCandidates(bot, threats, distance) {
  const start = bot.entity.position;
  const points = [];
  const clearance = p => threats.length ? Math.min(...threats.map(h => p.distanceTo(new Vec3(h.position.x, h.position.y, h.position.z)))) : 0;
  const initial = clearance(start);
  for (let angle = 0; angle < 16; angle++) {
    const theta = angle * Math.PI / 8;
    for (const length of new Set([Math.min(4, distance), Math.min(8, distance), Math.min(12, distance), distance])) {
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
        if (!crossesThreat) {
          const direct = dy === 0 && clearEscapeCorridor(bot, p);
          const stepped = !direct && Math.abs(dy) <= 2 && clearSteppedEscapeCorridor(bot, p).ok;
          points.push({ point: p, gain, direct, stepped });
        }
        break;
      }
    }
  }
  // Short direct escapes first, then stepped sprint-jump escapes, before A* detours.
  return points.sort((a, b) => Number(b.direct) - Number(a.direct) || Number(Boolean(b.stepped)) - Number(Boolean(a.stepped)) ||
    ((a.direct || a.stepped) ? Math.round(a.point.distanceTo(start) * 10) - Math.round(b.point.distanceTo(start) * 10) || b.gain - a.gain : b.gain - a.gain));
}

function nearbyEscapeStep(bot, threats, unavailable) {
  const start = bot.entity.position.floored();
  const enemies = threats.map(h => ({ ...h, position: bot.entities?.[h.id]?.position || new Vec3(h.position.x, h.position.y, h.position.z) }));
  const startPosition = bot.entity.position;
  const clearance = point => Math.min(...enemies.map(enemy => point.distanceTo(enemy.position)));
  if (!enemies.length || typeof bot.blockAt !== 'function') return null;
  const initial = clearance(startPosition);
  const exposed = enemies.filter(enemy => RANGED_MOBS.has(enemy.name) && visibleThreat(bot, enemy));
  const seen = new Set([start.toString()]);
  const queue = [{ feet: start, first: null, depth: 0 }];
  let best = null;
  let bestScore = 0;
  for (const { feet, first, depth } of queue) {
    const center = feet.offset(0.5, 0, 0.5);
    if (first) {
      const gain = clearance(center) - initial;
      const cover = exposed.some(enemy => !visibleThreat(bot, enemy, center));
      const score = gain + (cover ? 4 : 0) - depth * 0.25;
      if (score > bestScore && (gain >= 0.5 || cover)) { best = first; bestScore = score; }
    }
    if (depth === 5) continue;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (const dy of [0, 1, -1]) {
        const next = feet.offset(dx, dy, dz);
        const key = next.toString();
        if (seen.has(key) || unavailable(key) || !safeFeet(bot, next)) continue;
        if (dy && !openSpace(bot, (dy > 0 ? feet : next).offset(0, 2, 0))) continue;
        const point = next.offset(0.5, 0, 0.5);
        if (enemies.some(enemy => {
          const distance = point.distanceTo(enemy.position);
          const previous = (depth ? center : startPosition).distanceTo(enemy.position);
          return distance < Math.min(previous - 0.05, enemy.name === 'creeper' ? 5 : 2.5);
        })) continue;
        seen.add(key);
        queue.push({ feet: next, first: first || next, depth: depth + 1 });
      }
    }
  }
  if (!best) return null;
  const point = best.offset(0.5, 0, 0.5);
  const direct = best.y === start.y && clearEscapeCorridor(bot, point);
  const stepUp = best.y > start.y && openSpace(bot, start.offset(0, 2, 0)) && safeFeet(bot, point);
  const stepDown = best.y < start.y && openSpace(bot, best.offset(0, 2, 0)) && safeFeet(bot, point);
  return { point, exact: true, direct, stepped: !direct && (stepUp || stepDown), stepUp };
}

module.exports = { RANGED_MOBS, urgentThreats, visibleThreat, safeFeet, clearEscapeCorridor, clearSteppedEscapeCorridor, escapeCandidates, nearbyEscapeStep };
