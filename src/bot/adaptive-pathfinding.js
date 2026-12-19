'use strict';

const INSTALLED = Symbol('adaptivePathfinding');
const BUDGETS = Object.freeze([2000, 3000, 4000, 5000]);

/** Extend an unfinished A* context across ticks instead of discarding its explored nodes. */
function installAdaptivePathfinding(bot) {
  const pathfinder = bot?.pathfinder;
  if (!pathfinder || typeof pathfinder.getPathFromTo !== 'function' || pathfinder[INSTALLED]) return false;
  const original = pathfinder.getPathFromTo;
  const wrapped = new WeakSet();
  pathfinder.getPathFromTo = function * (movements, start, goal, options = {}) {
    // Sync learned risk cells once before A* begins (never mid-search) and
    // detach from exclusionAreasStep when empty so path shortcutting works.
    if (typeof bot._syncLearnedRiskCost === 'function') bot._syncLearnedRiskCost();
    // An explicit caller deadline remains authoritative.
    const adaptive = options.timeout == null;
    const iterator = original.call(this, movements, start, goal, adaptive ? { ...options, timeout: BUDGETS[0] } : options);
    try {
      for (const entry of iterator) {
        const context = entry.astarContext;
        if (adaptive && context && typeof context.compute === 'function' && !wrapped.has(context)) {
          wrapped.add(context);
          const compute = context.compute;
          let index = 0;
          const expandBudget = (result) => {
            if (result && result.status === 'timeout' && index < BUDGETS.length - 1) {
              context.timeout = BUDGETS[++index];
              // Yield as 'partial' so mineflayer-pathfinder resumes on the next
              // physicsTick and runs postProcessPath() on every returned path,
              // instead of blocking the event loop for up to 5s synchronously.
              return { ...result, status: 'partial' };
            }
            return result;
          };
          context.compute = function () {
            return expandBudget(compute.call(this));
          };
          // Preserve the original generator's result object so a first-slice
          // timeout continues through its existing partial-result loop.
          if (entry.result?.status === 'timeout') {
            Object.assign(entry.result, expandBudget(entry.result));
          }
        }
        yield entry;
      }
    } finally { iterator.return?.(); }
  };
  pathfinder.thinkTimeout = BUDGETS[0];
  pathfinder[INSTALLED] = true;
  return true;
}

module.exports = { installAdaptivePathfinding, BUDGETS };
