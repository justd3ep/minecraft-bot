'use strict';

const failures = new WeakMap();
const context = bot => `${bot.game?.dimension}/${bot.game?.gameMode}`;
const key = (kind, target) => `${kind}:${target.floored()}`;

function state(bot) {
  if (!failures.has(bot)) {
    const entries = new Map();
    failures.set(bot, entries);
    bot.on?.('spawn', () => entries.clear());
    bot.on?.('game', () => entries.clear());
  }
  return failures.get(bot);
}

function rememberNavigationFailure(bot, kind, target, code) {
  const entries = state(bot);
  if (entries.size >= 128) entries.delete(entries.keys().next().value);
  entries.set(key(kind, target), { origin: bot.entity.position.clone(), context: context(bot),
    until: Date.now() + 90000, code });
}

function navigationFailure(bot, kind, target) {
  const entries = state(bot), id = key(kind, target), entry = entries.get(id);
  if (!entry) return null;
  if (entry.until <= Date.now() || entry.context !== context(bot) || bot.entity.position.distanceTo(entry.origin) >= 8) {
    entries.delete(id);
    return null;
  }
  return entry;
}

module.exports = { rememberNavigationFailure, navigationFailure };
