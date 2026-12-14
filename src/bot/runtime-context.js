'use strict';

// Bind the actual connection, rather than reading mutable settings for an old bot.
const connections = new WeakMap();
const scopeFor = config => `${String(config?.minecraft?.host || 'local').trim().toLowerCase()}:${config?.minecraft?.port || 25565}/${config?.minecraft?.username || 'bot'}`;
function bindConnection(bot, config) { connections.set(bot, scopeFor(config)); }
function liveContext(bot, config) {
  const mode = bot?.game?.gameMode;
  return {
    scope: connections.get(bot) || scopeFor(config),
    dimension: bot?.game?.dimension || null,
    gameMode: typeof mode === 'number' ? ['survival', 'creative', 'adventure', 'spectator'][mode] || null : mode || null,
  };
}
function sameContext(a, b) {
  return Boolean(a && b && ['scope', 'dimension', 'gameMode'].every(key => a[key] === b[key]));
}
function assertTaskContext(task, bot, config) {
  const current = liveContext(bot, config);
  if (task?.progress?.contextPending && bot?.entity && task.progress.executionContext?.scope === current.scope) {
    task.progress.executionContext = current;
    task.progress.contextPending = false;
  }
  if (task?.progress?.executionContext && !sameContext(task.progress.executionContext, current)) {
    const error = new Error('Server, dimension, or game mode changed. Old work was stopped; issue the current objective again.');
    error.code = 'TASK_CONTEXT_CHANGED';
    throw error;
  }
}
module.exports = { scopeFor, bindConnection, liveContext, sameContext, assertTaskContext };
