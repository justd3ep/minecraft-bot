'use strict';

const { Vec3 } = require('vec3');
const { normalizeMinecraftName } = require('../utils/validation');

const states = new WeakMap();
const error = (code, message) => Object.assign(new Error(message), { code });
const isCreative = bot => bot?.game?.gameMode === 'creative' || bot?.game?.gameMode === 1;

function stateFor(bot) {
  if (!states.has(bot)) {
    const state = { slot: null, item: null, flying: false };
    states.set(bot, state);
    const reset = () => {
      if (state.flying) bot.creative?.stopFlying?.();
      state.flying = false;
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
async function ensureBuildItem(bot, name, { abortSignal } = {}) {
  if (abortSignal?.aborted) throw error('CANCELLED', 'Build cancelled.');
  name = normalizeMinecraftName(name);
  const existing = bot.inventory?.items?.().find(item => item.name === name && item.count > 0);
  if (existing) return existing;
  if (!isCreative(bot)) return null;
  if (!bot.creative?.setInventorySlot) throw error('CREATIVE_UNAVAILABLE', 'Creative inventory API is unavailable.');
  const definition = bot.registry?.itemsByName?.[name];
  if (!definition) throw error('UNKNOWN_CREATIVE_ITEM', `No placeable item named ${name} exists in this Minecraft version.`);
  const state = stateFor(bot), slots = bot.inventory?.slots;
  if (!slots) throw error('CREATIVE_UNAVAILABLE', 'Player inventory is unavailable.');
  if (state.slot === null || (slots[state.slot] && slots[state.slot] !== state.item)) {
    state.slot = [...Array.from({ length: 9 }, (_, i) => i + 36), ...Array.from({ length: 27 }, (_, i) => i + 9)]
      .find(slot => !slots[slot]) ?? null;
  }
  if (state.slot === null) throw error('CREATIVE_INVENTORY_FULL', 'Free one inventory slot for creative building materials.');
  const Item = require('prismarine-item')(bot.registry);
  const item = new Item(definition.id, definition.stackSize || 64, 0);
  await bot.creative.setInventorySlot(state.slot, item);
  if (abortSignal?.aborted) throw error('CANCELLED', 'Build cancelled.');
  if (!isCreative(bot)) throw error('GAME_MODE_CHANGED', 'Creative mode ended during material selection.');
  const confirmed = slots[state.slot];
  if (confirmed?.name !== name || confirmed.count < 1) throw error('CREATIVE_ITEM_REJECTED', `Server did not accept creative item ${name}.`);
  state.item = confirmed;
  return confirmed;
}

// Check the entire player volume, including partial collision shapes and unloaded chunks.
function clearBody(bot, position) {
  const minY = bot.game?.minY ?? -64, maxY = minY + (bot.game?.height ?? 384);
  if (position.y < minY || position.y + 1.8 > maxY) return false;
  const min = position.offset(-0.3, 0.01, -0.3), max = position.offset(0.3, 1.79, 0.3);
  for (let x = Math.floor(min.x); x <= Math.floor(max.x); x++)
    for (let y = Math.floor(min.y); y <= Math.floor(max.y); y++)
      for (let z = Math.floor(min.z); z <= Math.floor(max.z); z++) {
        const block = bot.blockAt(new Vec3(x, y, z));
        if (!block || /^(?:lava|flowing_lava|fire|soul_fire|cactus)$/.test(block.name)) return false;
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

function flightRoute(bot, target) {
  const from = bot.entity.position.clone();
  if (!clearBody(bot, target)) throw error('FLIGHT_BLOCKED', 'Flight destination is obstructed or unloaded.');
  if (clearSegment(bot, from, target)) return [target];
  // Bounded detours handle roofs, walls and indoor doorways without noclip.
  for (const lift of [3, 8, 16]) {
    const y = Math.max(from.y, target.y) + lift;
    const route = [new Vec3(from.x, y, from.z), new Vec3(target.x, y, target.z), target];
    if (route.every((p, i) => clearSegment(bot, i ? route[i - 1] : from, p))) return route;
  }
  const start = from.floored().offset(0.5, 0, 0.5), end = target.floored().offset(0.5, 0, 0.5);
  if (!clearSegment(bot, from, start) || !clearSegment(bot, end, target)) throw error('FLIGHT_BLOCKED', 'No clear flight entry or exit.');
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
  bot.pathfinder?.setGoal?.(null); bot.clearControlStates?.();
  bot.creative.startFlying(); state.flying = true;
  bot.entity.velocity = new Vec3(0, 0, 0);
  return state;
}

async function flyTo(bot, target, { abortSignal, timeoutMs = 15000, maxDistance = 150 } = {}) {
  if (!isCreative(bot) || !bot.creative?.startFlying) throw error('CREATIVE_REQUIRED', 'Flight requires server-confirmed creative mode.');
  if (!bot.entity || ![target.x, target.y, target.z].every(Number.isFinite)) throw error('INVALID_FLIGHT_TARGET', 'Flight requires a spawned bot and finite coordinates.');
  if (bot.entity.position.distanceTo(target) > maxDistance) throw error('FLIGHT_TOO_FAR', 'Flight exceeds the configured navigation distance.');
  if (abortSignal?.aborted) throw error('CANCELLED', 'Flight cancelled.');
  const route = flightRoute(bot, target), state = stateFor(bot), deadline = Date.now() + timeoutMs, dimension = bot.game?.dimension;
  startCreativeHover(bot);
  try {
    for (const point of route) {
      while (bot.entity.position.distanceTo(point) > 0.05) {
        if (abortSignal?.aborted) throw error('CANCELLED', 'Flight cancelled.');
        if (!isCreative(bot)) throw error('GAME_MODE_CHANGED', 'Creative mode ended during flight.');
        if (!state.flying || bot.game?.dimension !== dimension) throw error('FLIGHT_INTERRUPTED', 'Connection, spawn or dimension changed during flight.');
        if (Date.now() > deadline) throw error('FLIGHT_TIMEOUT', 'Creative flight timed out.');
        const from = bot.entity.position, delta = point.minus(from), next = from.plus(delta.scaled(Math.min(0.4, delta.norm()) / delta.norm()));
        if (!clearSegment(bot, from, next)) throw error('FLIGHT_BLOCKED', 'Flight path became blocked or unloaded.');
        // Same short-step position control as Mineflayer creative.flyTo, with cancellation and collision checks.
        bot.entity.velocity = new Vec3(0, 0, 0); bot.entity.position = next;
        await pause(50, abortSignal);
      }
    }
    await pause(100, abortSignal);
    if (abortSignal?.aborted) throw error('CANCELLED', 'Flight cancelled.');
    if (!isCreative(bot)) throw error('GAME_MODE_CHANGED', 'Creative mode ended during flight.');
    if (bot.entity.position.distanceTo(target) > 0.75) throw error('FLIGHT_NOT_VERIFIED', 'Server corrected the flight position.');
  } finally {
    if (bot.entity) bot.entity.velocity = new Vec3(0, 0, 0);
    // Hover in creative so cancellation/build completion does not drop the bot from a roof.
    if (!isCreative(bot)) { bot.creative.stopFlying(); state.flying = false; }
  }
}

async function reachBuildTarget(bot, target, { referenceBlock, faceVector, abortSignal, config } = {}) {
  const hit = referenceBlock ? referenceBlock.position.offset(0.5, 0.5, 0.5).plus(faceVector.scaled(0.5)) : target.offset(0.5, 0.5, 0.5);
  const reachable = position => {
    const feet = position.floored();
    const inside = feet.x === target.x && feet.z === target.z && (feet.y === target.y || feet.y + 1 === target.y);
    const eye = position.offset(0, bot.entity.eyeHeight ?? 1.62, 0), delta = hit.minus(eye), distance = delta.norm();
    if (inside || distance > 4.5) return false;
    if (bot.world?.raycast && distance > 0.01) {
      const obstruction = bot.world.raycast(eye, delta.scaled(1 / distance), distance - 0.01);
      const allowed = referenceBlock?.position || target;
      if (obstruction?.position && !obstruction.position.equals(allowed)) return false;
    }
    return true;
  };
  if (reachable(bot.entity.position)) return;
  const offsets = [[0, 1, 2], [2, 1, 0], [-2, 1, 0], [0, 1, -2], [0, 2, 0], [0, 0, 2], [2, 0, 0], [-2, 0, 0], [0, 0, -2]];
  const candidates = offsets.map(([x, y, z]) => target.offset(x + 0.5, y, z + 0.5))
    .filter(p => reachable(p) && clearBody(bot, p)).sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  let failure;
  for (const p of candidates) {
    try { await flyTo(bot, p, { abortSignal, timeoutMs: config?.safety?.toolExecutionTimeoutMs || 15000, maxDistance: config?.safety?.maxNavigationDistance || 150 }); return; }
    catch (err) { if (err.code !== 'FLIGHT_BLOCKED') throw err; failure = err; }
  }
  throw failure || error('BUILD_UNREACHABLE', 'No loaded creative flight position within placement reach.');
}

function canReachBlock(bot, target) {
  const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0), hit = target.offset(0.5, 0.5, 0.5);
  const delta = hit.minus(eye), distance = delta.norm();
  if (distance > 4.5) return false;
  if (bot.world?.raycast && distance > 0.01) {
    const obstruction = bot.world.raycast(eye, delta.scaled(1 / distance), distance - 0.01);
    if (obstruction?.position && !obstruction.position.equals(target)) return false;
  }
  return true;
}

module.exports = { isCreative, capabilities, ensureBuildItem, prepareCreativeBreak, clearBody, flightRoute, flyTo, reachBuildTarget, canReachBlock, startCreativeHover };
