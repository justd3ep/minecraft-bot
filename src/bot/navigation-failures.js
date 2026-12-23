'use strict';

const failures = new WeakMap();
const context = bot => `${bot.game?.dimension}/${bot.game?.gameMode}`;
const key = (kind, target) => `${kind}:${target.floored()}`;

function state(bot) {
  if (!failures.has(bot)) {
    const entries = new Map();
    failures.set(bot, entries);
    bot.on?.('spawn', () => entries.clear());
  }
  return failures.get(bot);
}

function rememberNavigationFailure(bot, kind, target, code, { ttlMs = 90000 } = {}) {
  const entries = state(bot);
  if (entries.size >= 128) entries.delete(entries.keys().next().value);
  entries.set(key(kind, target), { kind, target: target.clone(), origin: bot.entity.position.clone(), context: context(bot),
    until: Date.now() + ttlMs, code });
}

function navigationFailure(bot, kind, target) {
  const entries = state(bot);
  for (const [id, entry] of entries) {
    if (entry.until <= Date.now() || entry.context !== context(bot) || bot.entity.position.distanceTo(entry.origin) >= 8) {
      entries.delete(id);
      continue;
    }
    // Adjacent surface goals often lead into the same blocked exit.
    if (id === key(kind, target) || (kind === 'surface' && entry.kind === kind && entry.target.distanceTo(target) < 3)) return entry;
  }
  return null;
}

module.exports = { rememberNavigationFailure, navigationFailure };
