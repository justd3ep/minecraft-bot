'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { isDeepStrictEqual } = require('node:util');

const states = new WeakMap();
const error = (code, message) => Object.assign(new Error(message), { code });
const isCreative = bot => bot?.game?.gameMode === 'creative' || bot?.game?.gameMode === 1;
const itemIdentity = item => item ? { name: item.name, type: item.type, metadata: item.metadata, nbt: structuredClone(item.nbt || null), components: structuredClone(item.components || []), removedComponents: structuredClone(item.removedComponents || []) } : null;

function stateFor(bot) {
  if (!states.has(bot)) {
    const state = { slot: null, item: null, flying: false, creativeGrantedSlots: new Map() };
    states.set(bot, state);
    const reset = () => {
      if (state.flying) bot.creative?.stopFlying?.();
      state.flying = false;
      if (bot.entity) bot.entity.flying = false;
      if (!isCreative(bot) && bot.abilities?.flying && typeof bot._client?.write === 'function') {
        try {
          bot._client.write('abilities', { flags: 0 });
          bot.abilities.flying = false;
        } catch (_err) {
          // Ignore protocol write errors during disconnect or mode transitions.
        }
      }
    };
    bot.on?.('game', () => { if (!isCreative(bot)) reset(); });
    bot.on?.('end', reset);
    bot.on?.('respawn', reset);
  }
  return states.get(bot);
}

function capabilities(bot) {
  const creative = isCreative(bot);
  return { creative, unlimitedMaterials: creative && Boolean(bot.creative?.setInventorySlot),
    canFly: creative && Boolean(bot.creative?.startFlying), flying: states.get(bot)?.flying || false };
}

const preventsCreativeBreaking = item => /(?:_sword|_spear)$/.test(item?.name || '') || ['trident', 'mace', 'debug_stick', 'spear'].includes(item?.name);

async function prepareCreativeBreak(bot) {
  if (!isCreative(bot) || !preventsCreativeBreaking(bot.heldItem)) return;
  const harmless = bot.inventory?.items?.().find(item => !preventsCreativeBreaking(item));
  const slots = bot.inventory?.slots || [];
  const emptyHotbar = Array.from({ length: 9 }, (_, i) => i + 36).find(slot => !slots[slot]);
  if (harmless) await bot.equip(harmless, 'hand');
  else if (emptyHotbar !== undefined && bot.setQuickBarSlot) await bot.setQuickBarSlot(emptyHotbar - 36);
  else if (bot.unequip && Array.from({ length: 36 }, (_, i) => i + 9).some(slot => !slots[slot])) await bot.unequip('hand');
  if (preventsCreativeBreaking(bot.heldItem)) throw error('CREATIVE_BREAK_ITEM_BLOCKED', 'Select an empty hand or ordinary item; the held weapon/debug stick prevents creative block breaking.');
}

// A separate empty scratch slot is recycled; never replace the player's equipment or inventory.
const inventoryQueues = new WeakMap();
function ensureBuildItem(bot, name, options = {}) {
  const previous = inventoryQueues.get(bot) || Promise.resolve();
  const pending = previous.then(() => supplyItem(bot, name, options));
  inventoryQueues.set(bot, pending.catch(() => {}));
  return pending;
}

async function supplyItem(bot, name, { abortSignal, retain = false, count = 1 } = {}) {
  if (abortSignal?.aborted) throw error('CANCELLED', 'Build cancelled.');
  name = normalizeMinecraftName(name);
  const existing = bot.inventory?.items?.().find(item => item.name === name && item.count > 0);
  if (existing && (!retain || existing.count >= count)) return existing;
  if (!isCreative(bot)) return null;
  if (!bot.creative?.setInventorySlot) throw error('CREATIVE_UNAVAILABLE', 'Creative inventory API is unavailable.');
  const definition = bot.registry?.itemsByName?.[name];
  if (!definition) throw error('UNKNOWN_CREATIVE_ITEM', `No placeable item named ${name} exists in this Minecraft version.`);
  const state = stateFor(bot), slots = bot.inventory?.slots;
  if (!slots) throw error('CREATIVE_UNAVAILABLE', 'Player inventory is unavailable.');
  if (retain || state.slot === null || (slots[state.slot] && !isDeepStrictEqual(itemIdentity(slots[state.slot]), state.itemIdentity))) {
    const emptySlot = [...Array.from({ length: 9 }, (_, i) => i + 36), ...Array.from({ length: 27 }, (_, i) => i + 9)]
      .find(slot => !slots[slot]) ?? null;
    if (emptySlot !== null) {
      state.slot = emptySlot;
    } else {
      // Only recycle a slot that was previously populated by our own Creative grant helper, never player items.
      const reusable = [...state.creativeGrantedSlots.entries()].find(([slotIdx, grantedName]) => {
        const cur = slots[slotIdx];
        if (!cur) return true;
        if (bot.heldItem && bot.heldItem === cur) return false;
        return normalizeMinecraftName(cur.name) === grantedName;
      });
      state.slot = reusable ? reusable[0] : null;
    }
  }
  if (state.slot === null) throw error('CREATIVE_INVENTORY_FULL', 'Free one inventory slot for creative building materials.');
  const maxStack = Math.max(1, Number(definition.stackSize) || 64);
  let item;
  try {
    const Item = require('prismarine-item')(bot.registry);
    item = new Item(definition.id, maxStack, 0);
  } catch (_err) {
    item = {
      type: definition.id,
      id: definition.id,
      name,
      displayName: definition.displayName || name,
      count: maxStack,
      stackSize: maxStack,
      metadata: 0,
    };
  }
  await bot.creative.setInventorySlot(state.slot, item);
  if (abortSignal?.aborted) throw error('CANCELLED', 'Build cancelled.');
  if (!isCreative(bot)) throw error('GAME_MODE_CHANGED', 'Creative mode ended during material selection.');
  const confirmed = slots[state.slot];
  if (confirmed?.name !== name || confirmed.count < 1) throw error('CREATIVE_ITEM_REJECTED', `Server did not accept creative item ${name}.`);
  state.creativeGrantedSlots.set(state.slot, name);
  state.item = retain ? null : confirmed;
  state.itemIdentity = retain ? null : itemIdentity(confirmed);
  return confirmed;
}

// Check the entire player volume, including partial collision shapes and unloaded chunks.
function clearBody(bot, position) {
  const minY = bot.game?.minY ?? -64, maxY = minY + (bot.game?.height ?? 384);
  if (position.y < minY || position.y + 1.8 > maxY) return false;
  const min = position.offset(-0.3, 0.01, -0.3), max = position.offset(0.3, 1.79, 0.3);
  const minBlockY = Math.floor(min.y);
  // Check 1 block below min.y so 1.5-tall blocks (walls, fences, gates) projecting upward are caught.
  const yStart = Math.max(minY, minBlockY - 1);
  for (let x = Math.floor(min.x); x <= Math.floor(max.x); x++)
    for (let y = yStart; y <= Math.floor(max.y); y++)
      for (let z = Math.floor(min.z); z <= Math.floor(max.z); z++) {
        const block = bot.blockAt(new Vec3(x, y, z));
        if (!block) {
          if (y < minBlockY) continue;
          return false;
        }
        if (y >= minBlockY && /^(?:lava|flowing_lava|fire|soul_fire|cactus)$/.test(block.name)) return false;
        const shapes = block.shapes || (block.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : []);
        if (shapes.some(s => max.x > x + s[0] && min.x < x + s[3] && max.y > y + s[1] && min.y < y + s[4] && max.z > z + s[2] && min.z < z + s[5])) return false;
      }
  return true;
}

function clearSegment(bot, from, to) {
  const steps = Math.max(1, Math.ceil(from.distanceTo(to) / 0.25));
  for (let i = 1; i <= steps; i++) if (!clearBody(bot, from.plus(to.minus(from).scaled(i / steps)))) return false;
  return true;
}

function findClearGridEntry(bot, point, allowCurrentPoint = false) {
  const base = point.floored().offset(0.5, 0, 0.5);
  if (clearSegment(bot, point, base)) return base;
  const candidates = [];
  for (const dy of [0, 1, -1]) {
    for (const dx of [-1, 0, 1]) {
      for (const dz of [-1, 0, 1]) {
        const adj = base.offset(dx, dy, dz);
        if (adj.equals(base)) continue;
        if (!clearBody(bot, adj)) continue;
        if (allowCurrentPoint ? clearBody(bot, point.plus(adj.minus(point).scaled(0.5))) : clearSegment(bot, point, adj)) {
          candidates.push(adj);
        }
      }
    }
  }
  candidates.sort((a, b) => a.distanceTo(point) - b.distanceTo(point));
  return candidates[0] || null;
}

function flightRoute(bot, target) {
  const from = bot.entity.position.clone();
  if (!clearBody(bot, target)) throw error('FLIGHT_BLOCKED', 'Flight destination is obstructed or unloaded.');
  if (clearSegment(bot, from, target)) return [target];
  // Horizontal L-routes & bounded vertical detours handle porches, ceilings, walls, and doorways without noclip.
  const lRoutes = [
    [new Vec3(target.x, from.y, from.z), target],
    [new Vec3(from.x, from.y, target.z), target],
  ];
  for (const route of lRoutes) {
    if (route.every((p, i) => clearSegment(bot, i ? route[i - 1] : from, p))) return route;
  }
  for (const lift of [1, 2, -1, -2, 3, -3, 6, 12, 20]) {
    const y = lift < 0 ? Math.min(from.y, target.y) + lift : Math.max(from.y, target.y) + lift;
    const route = [new Vec3(from.x, y, from.z), new Vec3(target.x, y, target.z), target];
    if (route.every((p, i) => clearSegment(bot, i ? route[i - 1] : from, p))) return route;
  }
  const start = findClearGridEntry(bot, from, true);
  const end = findClearGridEntry(bot, target, false);
  if (!start || !end) throw error('FLIGHT_BLOCKED', 'No clear flight entry or exit.');
  const key = p => `${p.x},${p.y},${p.z}`, open = [{ p: start, g: 0, route: [start] }], visited = new Map([[key(start), 0]]);
  for (let count = 0; open.length && count < 3000; count++) {
    open.sort((a, b) => (b.g + b.p.distanceTo(end)) - (a.g + a.p.distanceTo(end)));
    const node = open.pop();
    if (node.p.equals(end)) return [...node.route, target];
    for (const [x, y, z] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const p = node.p.offset(x, y, z), g = node.g + 1;
      if (g > from.distanceTo(target) + 32 || (visited.get(key(p)) ?? Infinity) <= g || !clearSegment(bot, node.p, p)) continue;
      visited.set(key(p), g); open.push({ p, g, route: [...node.route, p] });
    }
  }
  throw error('FLIGHT_BLOCKED', 'No loaded collision-free flight route; move closer or clear access.');
}

function pause(ms, signal) {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted) done();
  });
}

function startCreativeHover(bot) {
  if (!isCreative(bot) || !bot.creative?.startFlying) throw error('CREATIVE_REQUIRED', 'Flight requires server-confirmed creative mode.');
  const state = stateFor(bot);
  bot.pathfinder?.setGoal?.(null);
  bot.clearControlStates?.();
  bot.creative.startFlying();
  state.flying = true;
  if (bot.entity) {
    bot.entity.velocity = new Vec3(0, 0, 0);
    if (bot.abilities?.mayFly) bot.entity.flying = true;
  }
  // Mineflayer's creative.startFlying() only zeroes local gravity; inform the server so it allows mid-air steps.
  if (bot.abilities?.mayFly && !bot.abilities.flying && typeof bot._client?.write === 'function') {
    try {
      bot._client.write('abilities', { flags: 2 });
      bot.abilities.flying = true;
    } catch (_err) {
      // Fall back to local zero-gravity hover if protocol write fails.
    }
  }
  return state;
}

const AIR_LIKE_NAMES = new Set(['air', 'cave_air', 'void_air', 'water', 'flowing_water']);
const isAirLike = (block) => Boolean(block && AIR_LIKE_NAMES.has(block.name));

function exposedHitPoints(bot, target, { referenceBlock, faceVector } = {}) {
  if (referenceBlock && faceVector) {
    return [{
      hit: referenceBlock.position.offset(0.5, 0.5, 0.5).plus(faceVector.scaled(0.5)),
      allowed: referenceBlock.position,
    }];
  }
  const points = [{ hit: target.offset(0.5, 0.5, 0.5), allowed: target }];
  for (const dir of [
    new Vec3(0, 1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, -1, 0),
  ]) {
    const neighbor = bot.blockAt?.(target.plus(dir));
    if (!neighbor || neighbor.boundingBox !== 'block') {
      points.push({
        hit: target.offset(0.5, 0.5, 0.5).plus(dir.scaled(0.45)),
        allowed: target,
      });
    }
  }
  return points;
}

function canHitAnyPoint(bot, position, hitPoints, target, { requireNoOverlap = false, placementGoal = null, blockHeight = 1, maxReach = 4.5, maxAboveEyeDelta = 3.7 } = {}) {
  if (requireNoOverlap) {
    const overlapsTarget =
      position.x + 0.3 > target.x && position.x - 0.3 < target.x + 1 &&
      position.z + 0.3 > target.z && position.z - 0.3 < target.z + 1 &&
      position.y + 1.8 > target.y && position.y < target.y + blockHeight;
    if (overlapsTarget) return false;
  }
  const eye = position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
  if (placementGoal && !placementGoal.getFaceAndRef(eye)) return false;
  const pointsToTest = bot.world?.raycast ? hitPoints : hitPoints.slice(0, 1);
  for (const { hit, allowed } of pointsToTest) {
    const delta = hit.minus(eye), distance = delta.norm();
    if (distance > maxReach) continue;
    if (requireNoOverlap && (eye.y - hit.y) > maxAboveEyeDelta) continue;
    if (bot.world?.raycast && distance > 0.01) {
      const obstruction = bot.world.raycast(eye, delta.scaled(1 / distance), distance - 0.01);
      if (obstruction?.position && !obstruction.position.equals(allowed)) continue;
    }
    return true;
  }
  return false;
}

function canReachBlock(bot, target) {
  return Boolean(bot.entity?.position) && canHitAnyPoint(bot, bot.entity.position, exposedHitPoints(bot, target), target);
}

async function flyTo(bot, target, { abortSignal, timeoutMs = 15000, maxDistance = 150 } = {}) {
  if (!isCreative(bot) || !bot.creative?.startFlying) throw error('CREATIVE_REQUIRED', 'Flight requires server-confirmed creative mode.');
  if (!bot.entity || ![target.x, target.y, target.z].every(Number.isFinite)) throw error('INVALID_FLIGHT_TARGET', 'Flight requires a spawned bot and finite coordinates.');
  if (bot.entity.position.distanceTo(target) > maxDistance) throw error('FLIGHT_TOO_FAR', 'Flight exceeds the configured navigation distance.');
  if (abortSignal?.aborted) throw error('CANCELLED', 'Flight cancelled.');
  const route = flightRoute(bot, target), state = stateFor(bot), deadline = Date.now() + timeoutMs, dimension = bot.game?.dimension;
  let forcedMoves = 0;
  const onForcedMove = () => { forcedMoves += 1; };
  bot.on?.('forcedMove', onForcedMove);
  startCreativeHover(bot);
  try {
    for (const point of route) {
      let bestDist = Infinity;
      let stagnantSteps = 0;
      while (bot.entity.position.distanceTo(point) > 0.01) {
        if (abortSignal?.aborted) throw error('CANCELLED', 'Flight cancelled.');
        if (!isCreative(bot)) throw error('GAME_MODE_CHANGED', 'Creative mode ended during flight.');
        if (!state.flying || bot.game?.dimension !== dimension) throw error('FLIGHT_INTERRUPTED', 'Connection, spawn or dimension changed during flight.');
        if (Date.now() > deadline) throw error('FLIGHT_TIMEOUT', 'Creative flight timed out.');
        const from = bot.entity.position, delta = point.minus(from), norm = delta.norm();
        if (norm < bestDist - 0.02) {
          bestDist = norm;
          stagnantSteps = 0;
        } else {
          stagnantSteps += 1;
        }
        if (forcedMoves >= 4 || stagnantSteps >= 20) {
          throw error('FLIGHT_BLOCKED', 'Creative flight path was blocked or corrected by the server.');
        }
        const next = norm <= 0.65 ? point.clone() : from.plus(delta.scaled(0.65 / norm));
        if (!clearBody(bot, next) || (clearBody(bot, from) && !clearSegment(bot, from, next))) throw error('FLIGHT_BLOCKED', 'Flight path became blocked or unloaded.');
        // Short-step position control with collision/cancellation checks at ~18.5 blocks/s creative cruise speed.
        bot.creative.startFlying();
        bot.entity.velocity = new Vec3(0, 0, 0); bot.entity.position = next;
        await pause(35, abortSignal);
      }
    }
    await pause(bot?._client ? 150 : 100, abortSignal);
    if (abortSignal?.aborted) throw error('CANCELLED', 'Flight cancelled.');
    if (!isCreative(bot)) throw error('GAME_MODE_CHANGED', 'Creative mode ended during flight.');
    if (bot.entity.position.distanceTo(target) > 0.75) throw error('FLIGHT_NOT_VERIFIED', 'Server corrected the flight position.');
  } finally {
    bot.removeListener?.('forcedMove', onForcedMove);
    if (bot.entity) bot.entity.velocity = new Vec3(0, 0, 0);
    // Hover in creative so cancellation/build completion does not drop the bot from a roof.
    if (!isCreative(bot)) {
      bot.creative.stopFlying();
      state.flying = false;
      if (bot.entity) bot.entity.flying = false;
    }
  }
}

function findClearFlightTargets(bot, target, range = 0) {
  const candidates = [];
  const seen = new Set();
  const push = (p) => {
    const k = `${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)}`;
    if (seen.has(k)) return;
    seen.add(k);
    if (clearBody(bot, p)) candidates.push(p);
  };
  const centered = new Vec3(Math.floor(target.x) + 0.5, target.y, Math.floor(target.z) + 0.5);
  const integerXZ = target.x === Math.floor(target.x) && target.z === Math.floor(target.z);
  if (range > 0 && integerXZ) {
    push(centered);
    push(target);
  } else {
    push(target);
    if (range > 0) push(centered);
  }
  if (range > 0) {
    const maxR = Math.min(4, Math.ceil(range));
    const maxDist = Math.max(1.5, range);
    const extras = [];
    for (let dy = -1; dy <= 2; dy++) {
      for (let dx = -maxR; dx <= maxR; dx++) {
        for (let dz = -maxR; dz <= maxR; dz++) {
          const p = new Vec3(centered.x + dx, target.y + dy, centered.z + dz);
          if (p.distanceTo(target) <= maxDist + 0.5) extras.push(p);
        }
      }
    }
    extras.sort((a, b) => a.distanceTo(target) - b.distanceTo(target) || a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
    for (const p of extras) push(p);
  }
  return candidates;
}

async function flyNear(bot, target, { range = 1.5, abortSignal, timeoutMs = 15000, maxDistance = 150 } = {}) {
  if (range <= 0) {
    return flyTo(bot, target, { abortSignal, timeoutMs, maxDistance });
  }
  const candidates = findClearFlightTargets(bot, target, range);
  if (candidates.length === 0) {
    throw error('FLIGHT_BLOCKED', 'Flight destination is obstructed or unloaded.');
  }
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  for (const candidate of candidates.slice(0, 8)) {
    const remaining = deadline - Date.now();
    if (remaining <= 200) break;
    try {
      await flyTo(bot, candidate, { abortSignal, timeoutMs: remaining, maxDistance });
      return candidate;
    } catch (err) {
      if (!['FLIGHT_BLOCKED', 'FLIGHT_NOT_VERIFIED', 'FLIGHT_TIMEOUT'].includes(err.code)) throw err;
      lastErr = err;
    }
  }
  throw lastErr || error('FLIGHT_BLOCKED', 'Flight destination is obstructed or unloaded.');
}

const DEFAULT_PLACEMENT_REACH = 3.9;

function canReachPlacement(bot, target, { referenceBlock, faceVector, blockHeight = 1, config = null } = {}) {
  if (!bot?.entity?.position) return false;
  const maxReach = config?.safety?.placementReach ?? DEFAULT_PLACEMENT_REACH;
  const hitPoints = exposedHitPoints(bot, target, { referenceBlock, faceVector });
  return canHitAnyPoint(bot, bot.entity.position, hitPoints, target, {
    requireNoOverlap: Boolean(referenceBlock && faceVector),
    blockHeight,
    maxReach,
  });
}

async function reachBuildTarget(bot, target, { referenceBlock, faceVector, abortSignal, config, timeoutMs = null, blockHeight = 1, maxReach = null, placementGoal = null, deadlineAt = null } = {}) {
  const hitPoints = exposedHitPoints(bot, target, { referenceBlock, faceVector });
  const requireNoOverlap = Boolean(referenceBlock && faceVector);
  const effectiveReach = maxReach ?? (requireNoOverlap ? (config?.safety?.placementReach ?? DEFAULT_PLACEMENT_REACH) : 4.2);
  const reachable = position => canHitAnyPoint(bot, position, hitPoints, target, { requireNoOverlap, blockHeight, maxReach: effectiveReach, placementGoal });
  if (reachable(bot.entity.position) && (!requireNoOverlap || Math.abs(bot.entity.position.y - target.y) <= 2.1)) return;
  const hitCenter = hitPoints[0]?.hit || target.offset(0.5, 0.5, 0.5);
  const offsets = [
    [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
    [0, 1, 1], [1, 1, 0], [-1, 1, 0], [0, 1, -1],
    [1, 1, 1], [-1, 1, 1], [1, 1, -1], [-1, 1, -1],
    [0, 0, 2], [2, 0, 0], [-2, 0, 0], [0, 0, -2],
    [0, 1, 2], [2, 1, 0], [-2, 1, 0], [0, 1, -2],
    [0, 2, 0], [0, 2, 1], [1, 2, 0], [-1, 2, 0], [0, 2, -1],
    [1, 2, 1], [-1, 2, 1], [1, 2, -1], [-1, 2, -1],
    [0, 2, 2], [2, 2, 0], [-2, 2, 0], [0, 2, -2],
    [1, -1, 0], [-1, -1, 0], [0, -1, 1], [0, -1, -1],
  ];
  const seen = new Set();
  const candidates = [];
  for (const [x, y, z] of offsets) {
    const p = target.offset(x + 0.5, y, z + 0.5);
    const k = `${p.x},${p.y},${p.z}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (reachable(p) && clearBody(bot, p)) candidates.push(p);
  }
  if (requireNoOverlap) {
    const scoreCandidate = (p) => {
      const heightPenalty = Math.abs((p.y - target.y) - 0.5);
      const eyeDist = p.offset(0, bot.entity.eyeHeight ?? 1.62, 0).distanceTo(hitCenter);
      const travelDist = p.distanceTo(bot.entity.position);
      let enclosedPenalty = 0;
      for (let dy = 2; dy <= 5; dy++) {
        const overhead = bot.blockAt?.(p.offset(0, dy, 0));
        if (overhead && overhead.boundingBox === 'block') { enclosedPenalty = 0.35; break; }
      }
      return heightPenalty * 3.0 + eyeDist * 1.5 + travelDist * 0.35 + enclosedPenalty;
    };
    candidates.sort((a, b) => scoreCandidate(a) - scoreCandidate(b));
  } else {
    candidates.sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  }
  const maxBudgetMs = Number.isFinite(timeoutMs) ? timeoutMs : (config?.safety?.toolExecutionTimeoutMs || 15000);
  const overallDeadline = Math.min(Date.now() + maxBudgetMs, Number.isFinite(deadlineAt) ? deadlineAt : Infinity);
  let failure;
  for (const p of candidates) {
    const remainingMs = overallDeadline - Date.now();
    if (remainingMs <= 300) break;
    const candidateTimeoutMs = Math.min(remainingMs, Math.max(6000, Math.ceil(bot.entity.position.distanceTo(p) * 350) + 4000));
    try {
      await flyTo(bot, p, { abortSignal, timeoutMs: candidateTimeoutMs, maxDistance: config?.safety?.maxNavigationDistance || 150 });
      return;
    } catch (err) {
      if (!['FLIGHT_BLOCKED', 'FLIGHT_TIMEOUT', 'FLIGHT_NOT_VERIFIED'].includes(err.code)) throw err;
      failure = err;
    }
  }
  throw failure || error('BUILD_UNREACHABLE', 'No loaded creative flight position within reach.');
}

function listExposedNeighbors(bot, target) {
  const dirs = [
    new Vec3(0, 1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, -1, 0),
  ];
  const out = [];
  for (const d of dirs) {
    const pos = target.plus(d);
    const block = bot.blockAt?.(pos);
    if (!block || isAirLike(block)) continue;
    const hasAirNeighbor = dirs.some(n => {
      const adj = bot.blockAt?.(pos.plus(n));
      return adj && isAirLike(adj);
    });
    out.push({ block, pos, hasAirNeighbor });
  }
  out.sort((a, b) => Number(b.hasAirNeighbor) - Number(a.hasAirNeighbor) || bot.entity.position.distanceTo(a.pos) - bot.entity.position.distanceTo(b.pos));
  return out;
}

/** Pace rapid creative block packets when connected to a real server socket to avoid rate-limit kicks. */
async function throttleCreativeAction(bot, config, lastActionAt = 0, abortSignal = null) {
  const activeSocket = Boolean(bot?._client || config?.safety?.forceCreativeActionDelay);
  const minDelayMs = activeSocket ? (config?.safety?.creativeActionDelayMs ?? 25) : 0;
  if (minDelayMs > 0 && lastActionAt > 0) {
    const waitMs = lastActionAt + minDelayMs - Date.now();
    if (waitMs > 0) {
      await pause(waitMs, abortSignal);
      if (abortSignal?.aborted) throw error('CANCELLED', 'Cancelled during creative action pacing.');
    }
  }
  return Date.now();
}

module.exports = { isCreative, capabilities, ensureBuildItem, prepareCreativeBreak, clearBody, flightRoute, flyTo, flyNear, reachBuildTarget, canReachPlacement, canReachBlock, startCreativeHover, listExposedNeighbors, throttleCreativeAction };
