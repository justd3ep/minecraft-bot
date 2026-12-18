'use strict';

const INSTALLED = Symbol('adaptivePathfinding');
const BUDGETS = Object.freeze([2000, 3000, 4000, 5000]);

/** Extend an unfinished A* context instead of discarding its explored nodes. */
function installAdaptivePathfinding(bot) {
  const pathfinder = bot?.pathfinder;
  if (!pathfinder || typeof pathfinder.getPathFromTo !== 'function' || pathfinder[INSTALLED]) return false;
  const original = pathfinder.getPathFromTo;
  const wrapped = new WeakSet();
  pathfinder.getPathFromTo = function * (movements, start, goal, options = {}) {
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
          context.compute = function () {
            let result = compute.call(this);
            while (result.status === 'timeout' && index < BUDGETS.length - 1) {
              this.timeout = BUDGETS[++index];
              result = compute.call(this);
            }
            return result;
          };
          // Preserve the original generator's result object, so a first-slice
          // timeout can continue through its existing partial-result loop.
          if (entry.result.status === 'timeout') Object.assign(entry.result, context.compute());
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
