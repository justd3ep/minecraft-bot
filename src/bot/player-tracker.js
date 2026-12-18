'use strict';

const snapshots = new WeakMap();
const keyOf = name => String(name || '').trim().toLowerCase();
const finitePosition = p => p && ['x', 'y', 'z'].every(k => Number.isFinite(p[k]));

function stateFor(bot) {
  if (!snapshots.has(bot)) snapshots.set(bot, { dimension: bot.game?.dimension, players: new Map(), attached: false, oldEntities: new WeakSet() });
  const state = snapshots.get(bot);
  if (state.dimension !== bot.game?.dimension) {
    // The first world packet identifies the initial world; it is not a
    // dimension transfer. Entities received during login are valid there.
    if (state.dimension != null) {
      for (const entity of [...Object.values(bot.entities || {}), ...Object.values(bot.players || {}).map(p => p?.entity)]) if (entity && typeof entity === 'object') state.oldEntities.add(entity);
      state.players.clear();
    }
    state.dimension = bot.game?.dimension;
  }
  return state;
}

function rememberPlayer(bot, username, position, now = Date.now()) {
  if (!username || !finitePosition(position)) return;
  stateFor(bot).players.set(keyOf(username), { username, position: { x: position.x, y: position.y, z: position.z }, observedAt: now, online: true });
}

function attachPlayerTracking(bot) {
  const state = stateFor(bot);
  if (state.attached) return;
  state.attached = true;
  const observe = entity => {
    if (!entity || entity === bot.entity || entity.isValid === false || stateFor(bot).oldEntities.has(entity)) return;
    const entry = Object.entries(bot.players || {}).find(([, p]) => p?.entity?.id === entity.id || (p?.uuid && p.uuid === entity.uuid));
    const username = entity.username || entry?.[1]?.username || entry?.[0];
    if (username && !entry && stateFor(bot).players.get(keyOf(username))?.online === false) return;
    if (username) rememberPlayer(bot, username, entity.position);
  };
  bot.on?.('entitySpawn', entity => { if (entity) stateFor(bot).oldEntities.delete(entity); observe(entity); });
  bot.on?.('entityMoved', observe);
  bot.on?.('playerJoined', player => { if (player?.entity) observe(player.entity); });
  bot.on?.('playerUpdated', player => { if (player?.entity) observe(player.entity); });
  bot.on?.('entityGone', observe); // Mineflayer invalidates/removes the entity after this event.
  bot.on?.('playerLeft', player => {
    const previous = stateFor(bot).players.get(keyOf(player?.username));
    if (previous) previous.online = false;
  });
  bot.on?.('game', () => stateFor(bot));
  for (const [name, player] of Object.entries(bot.players || {})) {
    if (player?.entity && player.entity.isValid !== false) rememberPlayer(bot, player.username || name, player.entity.position);
  }
}

function resolvePlayerTarget(bot, username, { maxAgeMs = 120000, now = Date.now() } = {}) {
  attachPlayerTracking(bot);
  const state = stateFor(bot), key = keyOf(username);
  const entry = Object.entries(bot.players || {}).find(([name, player]) => keyOf(name) === key || keyOf(player?.username) === key);
  const player = entry?.[1];
  const remembered = state.players.get(key);
  if (!entry && remembered?.online === false) return { username, reason: 'offline' };
  const entity = player?.entity?.isValid !== false && !state.oldEntities.has(player?.entity) && finitePosition(player?.entity?.position) ? player.entity
    : Object.values(bot.entities || {}).find(e => e && e !== bot.entity && e.isValid !== false && !state.oldEntities.has(e) && finitePosition(e.position) &&
      (keyOf(e.username) === key || (player?.uuid && e.uuid === player.uuid)));
  if (entity) {
    const name = player?.username || entry?.[0] || entity.username || username;
    rememberPlayer(bot, name, entity.position, now);
    return { username: name, entity, position: entity.position.clone ? entity.position.clone() : { ...entity.position }, live: true };
  }
  if (remembered?.online !== false && remembered && now - remembered.observedAt <= maxAgeMs) {
    return { ...remembered, live: false };
  }
  return { username: player?.username || entry?.[0] || username, reason: remembered ? 'stale_position' : 'unknown_position' };
}

function describePlayerTracking(bot, username) {
  const state = stateFor(bot), key = keyOf(username);
  const entry = Object.entries(bot.players || {}).find(([name, p]) => keyOf(name) === key || keyOf(p?.username) === key);
  const cached = state.players.get(key);
  return { dimension: bot.game?.dimension || null, listedOnline: Boolean(entry),
    playerEntityLinked: Boolean(entry?.[1]?.entity), linkedEntityValid: entry?.[1]?.entity?.isValid ?? null,
    linkedEntityExcluded: Boolean(entry?.[1]?.entity && state.oldEntities.has(entry[1].entity)),
    knownPlayerCount: Object.keys(bot.players || {}).length,
    loadedPlayerEntities: Object.values(bot.entities || {}).filter(e => e !== bot.entity && (e?.type === 'player' || e?.username)).length,
    cachedPositionAgeMs: cached ? Date.now() - cached.observedAt : null };
}

function waitForPlayerTarget(bot, username, { timeoutMs = 1500, abortSignal } = {}) {
  const current = resolvePlayerTarget(bot, username);
  if (current.position || current.reason === 'offline' || abortSignal?.aborted) return Promise.resolve(current);
  return new Promise(resolve => {
    const events = ['entitySpawn', 'entityMoved', 'playerJoined', 'playerUpdated', 'game', 'playerLeft', 'end'];
    let timer;
    const done = target => {
      clearTimeout(timer);
      for (const event of events) bot.removeListener?.(event, check);
      abortSignal?.removeEventListener('abort', cancel);
      resolve(target);
    };
    const check = () => {
      const target = resolvePlayerTarget(bot, username);
      if (target.position || target.reason === 'offline') done(target);
    };
    const cancel = () => done(resolvePlayerTarget(bot, username));
    for (const event of events) bot.on?.(event, check);
    abortSignal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(cancel, timeoutMs);
    check();
  });
}

module.exports = { attachPlayerTracking, resolvePlayerTarget, rememberPlayer, describePlayerTracking, waitForPlayerTarget };
