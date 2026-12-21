'use strict';

// Previews use their own A* context so they cannot replace an active goal.
// An unfinished search is unknown, not proof that a route is blocked.
const previews = new WeakMap();
const cell = (p, size) => `${Math.floor(p.x / size)},${Math.floor(p.y / size)},${Math.floor(p.z / size)}`;

function routeState(bot) {
  let state = previews.get(bot);
  if (state) return state;
  state = { revision: 0, cache: new Map() };
  previews.set(bot, state);
  bot.on?.('blockUpdate', (oldBlock, newBlock) => {
    const pos = (newBlock || oldBlock)?.position;
    if (!pos || !bot.entity?.position || pos.distanceTo(bot.entity.position) > 96 ||
        oldBlock?.boundingBox === newBlock?.boundingBox && oldBlock?.type === newBlock?.type) return;
    state.revision++;
  });
  return state;
}

function routeKey(bot, target) {
  return `${bot.game?.dimension}:${bot.game?.gameMode}:${cell(bot.entity.position, 2)}:${cell(target, 1)}:${routeState(bot).revision}`;
}

function rankWalkRoutes(bot, candidates, limit = 3) {
  const pathfinder = bot.pathfinder;
  if (!pathfinder?.getPathFromTo || !pathfinder.movements || !candidates.length) return candidates;
  const options = candidates.slice(0, limit);
  const { cache } = routeState(bot);
  const now = Date.now();
  for (const [key, row] of cache) if (row.until <= now) cache.delete(key);
  const movements = Object.assign(Object.create(pathfinder.movements), {
    canDig: false, canOpenDoors: false, scafoldingBlocks: [], allow1by1towers: false,
    allowParkour: false, maxDropDown: 1, allowFreeMotion: false, entityIntersections: {},
  });
  const ranked = options.map((candidate, i) => {
    const key = `${routeKey(bot, candidate.position)}:${candidate.kind}`;
    let sample = cache.get(key);
    if (!sample) {
      const iterator = pathfinder.getPathFromTo(movements, bot.entity.position, candidate.goal, {
        timeout: 18, tickTimeout: 6, searchRadius: 16, optimizePath: false,
      });
      try {
        const result = iterator.next().value?.result;
        sample = result?.status === 'success' ? { cost: result.cost ?? result.path.length } : { cost: null };
        // A radius cap can also produce noPath. Try it only after better options.
        if (result?.status === 'noPath') sample.blocked = true;
      } catch {
        sample = { cost: null };
      } finally {
        iterator.return?.();
      }
      sample.until = now + (sample.blocked ? 15000 : 3000);
      if (cache.size >= 128) cache.delete(cache.keys().next().value);
      cache.set(key, sample);
    }
    return { candidate, i, sample };
  });
  ranked.sort((a, b) => Number(Boolean(a.sample.blocked)) - Number(Boolean(b.sample.blocked)) ||
    (a.sample.cost == null) - (b.sample.cost == null) ||
    (a.sample.cost ?? 0) - (b.sample.cost ?? 0) || a.i - b.i);
  return [...ranked.filter(row => !row.sample.blocked).map(row => row.candidate),
    ...candidates.slice(limit), ...ranked.filter(row => row.sample.blocked).map(row => row.candidate)];
}

module.exports = { rankWalkRoutes, routeKey };
