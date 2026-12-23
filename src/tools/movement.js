'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { checkNavigationSafety } = require('../utils/safety');
const { normalizeMinecraftName } = require('../utils/validation');
const { stopPathfinder } = require('../bot/plugins');
const { isCreative, flyTo, flyNear } = require('../bot/creative');
const { runWithMovementLock } = require('../planning/movement-arbiter');
const { escapeEnclosure } = require('../planning/enclosure-escape');
const { resolvePlayerTarget, describePlayerTracking, waitForPlayerTarget } = require('../bot/player-tracker');
const { navigationFailure, rememberNavigationFailure } = require('../bot/navigation-failures');
const { rankWalkRoutes } = require('../survival/route-probe');
const { logReachableFrom, logApproaches } = require('./mining');

const botExploreMemory = new WeakMap();
const botFollowCleanup = new WeakMap();

function stopFollowMonitor(bot) {
  const cleanup = botFollowCleanup.get(bot);
  if (typeof cleanup === 'function') {
    botFollowCleanup.delete(bot);
    cleanup();
  }
}

function attachFollowMonitor(bot, player, distance, config, { memoryManager = null, logger = null } = {}) {
  stopFollowMonitor(bot);
  if (!bot || typeof bot.on !== 'function') return;

  const activatedDoors = new Set();
  let lastNoPathAt = 0;
  let lastEscapeAt = 0;
  let flyingFallback = false;
  let escaping = false;
  let reacquiring = false;
  const controller = new AbortController();
  const mode = bot.game?.gameMode, dimension = bot.game?.dimension;

  const tryRecoverContinuousFollow = async (reason) => {
    if (controller.signal.aborted) return;
    if (reacquiring) return;
    if (!player?.entity?.position || !bot.entity?.position) return;
    await tryOpenAdjacentClosedDoor(bot, activatedDoors);
    if (reason !== 'noPath' && reason !== 'timeout') return;
    const now = Date.now();
    if (isCreative(bot) && !flyingFallback && now - lastNoPathAt >= 3500) {
      if (bot.entity.position.distanceTo(player.entity.position) <= Math.max(distance + 1.5, 3)) return;
      lastNoPathAt = now;
      flyingFallback = true;
      try {
        await flyNear(bot, player.entity.position, {
          range: Math.max(distance, 2),
          timeoutMs: Math.min(12000, config.safety.toolExecutionTimeoutMs),
          maxDistance: config.safety.maxNavigationDistance,
          abortSignal: controller.signal,
        });
        return;
      } catch (_err) {
        // Fall through to enclosure escape if boxed in
      } finally {
        flyingFallback = false;
      }
    }
    if (!escaping && now - lastEscapeAt >= 5000) {
      lastEscapeAt = now;
      escaping = true;
      try {
        const res = await escapeEnclosure(bot, player.entity.position, {
          config,
          memoryManager,
          logger,
          abortSignal: controller.signal,
        });
        if (res.escaped && !controller.signal.aborted) {
          bot.pathfinder?.setGoal?.(new goals.GoalFollow(player.entity, distance), true);
        }
      } catch (_err) {
        // Best-effort follow monitor recovery
      } finally {
        escaping = false;
      }
    }
  };

  const onPathUpdate = (res) => {
    // 'partial' fires repeatedly during normal A* slicing; only recover on real failures.
    if (res?.status === 'noPath' || res?.status === 'timeout') {
      void tryRecoverContinuousFollow(res.status);
    }
  };
  const onStop = () => { stopPathfinder(bot); stopFollowMonitor(bot); };
  const onGame = () => { if (bot.game?.gameMode !== mode || bot.game?.dimension !== dimension) onStop(); };

  const doorCheckTimer = setInterval(() => {
    const target = resolvePlayerTarget(bot, player.username);
    if (!target.position) { logger?.debug?.(`Follow stopped: ${playerLocationError(player.username, target.reason).error}`); onStop(); return; }
    if (!target.entity && !reacquiring) {
      reacquiring = true;
      stopPathfinder(bot);
      void approachPlayer(bot, player.username, distance, { config, memoryManager, logger, abortSignal: controller.signal }).then(result => {
        if (controller.signal.aborted) return;
        const current = resolvePlayerTarget(bot, player.username);
        if (!result.ok || !current.entity) { onStop(); return; }
        player.entity = current.entity;
        bot.pathfinder?.setGoal?.(new goals.GoalFollow(current.entity, distance), true);
      }).catch(() => { if (!controller.signal.aborted) onStop(); }).finally(() => { reacquiring = false; });
      return;
    }
    if (target.entity && target.entity !== player.entity) {
      player.entity = target.entity;
      bot.pathfinder?.setGoal?.(new goals.GoalFollow(target.entity, distance), true);
    }
    void tryOpenAdjacentClosedDoor(bot, activatedDoors);
  }, 1200);
  if (typeof doorCheckTimer.unref === 'function') doorCheckTimer.unref();

  bot.on('path_update', onPathUpdate);
  bot.once?.('end', onStop);
  bot.on('game', onGame);
  bot._followingPlayerName = player.username;
  botFollowCleanup.set(bot, () => {
    controller.abort();
    clearInterval(doorCheckTimer);
    bot._followingPlayerName = null;
    if (typeof bot.removeListener === 'function') {
      bot.removeListener('path_update', onPathUpdate);
      bot.removeListener('end', onStop);
      bot.removeListener('game', onGame);
    }
  });
}

function getExploreState(bot) {
  if (!bot || typeof bot !== 'object') {
    return { visited: [], lastHeading: null, lastOrigin: null };
  }
  let state = botExploreMemory.get(bot);
  if (!state) {
    state = { visited: [], lastHeading: null, lastOrigin: null };
    botExploreMemory.set(bot, state);
  }
  return state;
}

function recordExplorePoint(state, x, z) {
  if (!state) return;
  const rx = Math.round(x);
  const rz = Math.round(z);
  const nearExisting = state.visited.some((p) => Math.hypot(p.x - rx, p.z - rz) < 16);
  if (!nearExisting) {
    state.visited.push({ x: rx, z: rz });
    if (state.visited.length > 40) state.visited.shift();
  }
}

async function tryOpenAdjacentClosedDoor(bot, activatedDoors) {
  if (!bot || !bot.entity?.position || typeof bot.blockAt !== 'function' || typeof bot.activateBlock !== 'function') {
    return false;
  }
  const base = bot.entity.position.floored();
  const offsets = [
    [0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
    [0, 1, 0], [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1],
  ];
  for (const [dx, dy, dz] of offsets) {
    const pos = base.offset(dx, dy, dz);
    const key = `${pos.x},${pos.y},${pos.z}`;
    if (activatedDoors.has(key)) continue;
    const blk = bot.blockAt(pos);
    const name = String(blk?.name || '');
    if (!name || name.includes('iron')) continue;
    if (name.endsWith('_door') || name.endsWith('_fence_gate')) {
      const liveOpen = blk.getProperties?.()?.open ?? blk._properties?.open;
      if (liveOpen === true) continue;
      activatedDoors.add(key);
      try {
        await bot.activateBlock(blk);
        return true;
      } catch (_err) {
        // Ignore failed door toggle
      }
    }
  }
  return false;
}

async function navigateWithRecovery(bot, goal, { timeoutMs = 35000, abortSignal, owner = 'navigation', priority = 50, walkOnly = false } = {}) {
  return runWithMovementLock(bot, owner, priority, async () => {
    const original = bot.pathfinder.movements;
    if (!walkOnly || !original) return _navigateWithRecoveryInner(bot, goal, { timeoutMs, abortSignal });

    const walking = Object.assign(Object.create(original), {
      canDig: false, allow1by1towers: false, scafoldingBlocks: [], allowParkour: false, maxDropDown: 1,
    });
    bot.pathfinder.setMovements(walking);
    try {
      return await _navigateWithRecoveryInner(bot, goal, { timeoutMs, abortSignal });
    } finally {
      if (bot.pathfinder.movements === walking) bot.pathfinder.setMovements(original);
    }
  });
}

const SOFT_PIT_BLOCKS = /^(?:dirt|grass_block|coarse_dirt|rooted_dirt|podzol|mud|sand|red_sand|gravel|clay|stone|cobblestone|deepslate|cobbled_deepslate|tuff|andesite|diorite|granite|sandstone|netherrack|snow_block|crafting_table)$/;
// Prefer solid non-shovel blocks (cobblestone/planks/stone) over dirt so a shovel doesn't insta-break our own step.
const PILLAR_PREFERRED = /^(?:cobblestone|cobbled_deepslate|stone|andesite|diorite|granite|tuff|sandstone|netherrack|[a-z_]+_planks)$/;
const PILLAR_BLOCKS = /^(?:dirt|cobblestone|cobbled_deepslate|stone|andesite|diorite|granite|tuff|sandstone|netherrack|[a-z_]+_planks)$/;

async function tryDirectPitEscape(bot, target, { memoryManager = null, config = null, abortSignal = null, placedPositions = null } = {}) {
  if (!bot?.entity?.position || typeof bot.blockAt !== 'function') return false;
  const startPos = bot.entity.position.clone();
  const feet = startPos.floored();
  const dim = bot.game?.dimension || 'overworld';
  const isProtected = (pos) => !config?.safety?.allowPlayerStructureBreaking &&
    Boolean(memoryManager?.isProtectedPosition?.(pos, dim)?.protected);
  const wasJustPlaced = (pos) => Boolean(placedPositions?.has(pos.floored().toString()));
  let dugSide = false;
  let pillared = false;

  // 1. Try clearing 1-2 safe natural blocks (or an unprotected crafting_table) toward target.
  //    Never dig back out a block we just placed during this escape sequence.
  if (typeof bot.dig === 'function') {
    const dx = target.x - startPos.x;
    const dz = target.z - startPos.z;
    const dirs = [
      Math.abs(dx) >= Math.abs(dz) ? [Math.sign(dx) || 1, 0] : [0, Math.sign(dz) || 1],
      Math.abs(dx) >= Math.abs(dz) ? [0, Math.sign(dz) || 1] : [Math.sign(dx) || 1, 0],
      [1, 0], [-1, 0], [0, 1], [0, -1],
    ];
    for (const [ox, oz] of dirs) {
      if (abortSignal?.aborted) break;
      const frontHead = feet.offset(ox, 1, oz);
      const frontFeet = feet.offset(ox, 0, oz);
      const headBlk = bot.blockAt(frontHead);
      const feetBlk = bot.blockAt(frontFeet);
      if (headBlk?.boundingBox === 'block' && SOFT_PIT_BLOCKS.test(headBlk.name) && !isProtected(frontHead) && !wasJustPlaced(frontHead)) {
        try {
          stopPathfinder(bot);
          await bot.dig(headBlk, true);
          dugSide = true;
        } catch (_err) { /* Try next direction */ }
      }
      if (feetBlk?.boundingBox === 'block' && SOFT_PIT_BLOCKS.test(feetBlk.name) && !isProtected(frontFeet) && !wasJustPlaced(frontFeet)) {
        try {
          stopPathfinder(bot);
          await bot.dig(feetBlk, true);
          dugSide = true;
        } catch (_err) { /* Try next direction */ }
      }
      if (dugSide) break;
    }
  }

  // 2. Only pillar up if we did NOT already open a side exit (avoids dig+place oscillation).
  if (!dugSide && !abortSignal?.aborted && typeof bot.placeBlock === 'function' && typeof bot.equip === 'function' &&
      typeof bot.setControlState === 'function') {
    const head1 = bot.blockAt(feet.offset(0, 2, 0));
    const below = bot.blockAt(feet.offset(0, -1, 0));
    const invItems = bot.inventory?.items?.() || [];
    const scaffold = invItems.find(item => PILLAR_PREFERRED.test(item.name) && item.count > 0) ||
      invItems.find(item => PILLAR_BLOCKS.test(item.name) && item.count > 0);
    if (head1?.boundingBox === 'empty' && below?.boundingBox === 'block' && scaffold && !isProtected(feet)) {
      try {
        stopPathfinder(bot);
        await bot.equip(scaffold, 'hand');
        bot.setControlState('jump', true);
        await new Promise(resolve => setTimeout(resolve, 260));
        await bot.placeBlock(below, new Vec3(0, 1, 0));
        placedPositions?.add(feet.toString());
        pillared = true;
      } catch (_err) {
        // Best-effort pillar
      } finally {
        try { bot.setControlState('jump', false); } catch (_e) { /* Ignore */ }
      }
    }
  }

  return { acted: dugSide || pillared || bot.entity.position.y - startPos.y >= 0.8, pillared };
}

async function _navigateWithRecoveryInner(bot, goal, { timeoutMs = 35000, abortSignal } = {}) {
  let lastPos = bot.entity.position.clone();
  let stuckChecks = 0;
  let stalledChecks = 0;
  let lastPathStatus = 'none';
  let lastPathLen = 0;
  const activatedDoors = new Set();

  const diagSuffix = () => {
    const moving = typeof bot.pathfinder?.isMoving === 'function' ? bot.pathfinder.isMoving() : false;
    const mining = typeof bot.pathfinder?.isMining === 'function' ? bot.pathfinder.isMining() : false;
    const building = typeof bot.pathfinder?.isBuilding === 'function' ? bot.pathfinder.isBuilding() : false;
    return ` (status=${lastPathStatus}, pathLen=${lastPathLen}, moving=${moving}, mining=${mining}, building=${building})`;
  };

  return new Promise((resolve, reject) => {
    let finished = false;
    let timer = null;
    let stuckTimer = null;
    let jumpReleaseTimer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (stuckTimer) clearInterval(stuckTimer);
      if (jumpReleaseTimer) clearTimeout(jumpReleaseTimer);
      bot.removeListener?.('goal_reached', onGoalReached);
      bot.removeListener?.('path_update', onPathUpdate);
      if (typeof bot.setControlState === 'function') {
        try {
          bot.setControlState('jump', false);
        } catch (_e) {
          // Ignore
        }
      }
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (code, message) => {
      if (finished) return;
      finished = true;
      cleanup();
      stopPathfinder(bot);
      const err = new Error(message);
      err.code = code;
      reject(err);
    };

    const succeed = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    };

    const onGoalReached = () => succeed();

    const onPathUpdate = (results) => {
      lastPathStatus = results?.status || 'unknown';
      lastPathLen = Array.isArray(results?.path) ? results.path.length : 0;
      if (results.status === 'noPath') {
        fail('NO_PATH', 'Pathfinder could not find a safe route to the destination.');
      }
      if (results.status === 'timeout') fail('PATH_SEARCH_TIMEOUT', 'Path search exhausted its adaptive budget before finding a route.');
    };

    const onAbort = () => fail('CANCELLED', 'Navigation cancelled.');

    timer = setTimeout(() => {
      fail('NAVIGATION_TIMEOUT', `Navigation did not finish within ${timeoutMs}ms.${diagSuffix()}`);
    }, timeoutMs);

    // Stuck recovery watchdog every 3s
    stuckTimer = setInterval(() => {
      if (finished || !bot.entity) return;
      const moved = bot.entity.position.distanceTo(lastPos);
      lastPos = bot.entity.position.clone();
      const isMoving = typeof bot.pathfinder?.isMoving === 'function' ? bot.pathfinder.isMoving() : false;
      const isWorking = (typeof bot.pathfinder?.isMining === 'function' && bot.pathfinder.isMining()) ||
        (typeof bot.pathfinder?.isBuilding === 'function' && bot.pathfinder.isBuilding());
      if (moved < 0.35 && isMoving && !isWorking) {
        stuckChecks += 1;
        stalledChecks += 1;
        if (stuckChecks === 1) {
          void tryOpenAdjacentClosedDoor(bot, activatedDoors);
        } else if (stuckChecks === 2) {
          void tryOpenAdjacentClosedDoor(bot, activatedDoors);
          // Gentle jump nudge to clear 1-block lips/slabs
          if (typeof bot.setControlState === 'function') {
            bot.setControlState('jump', true);
            if (jumpReleaseTimer) clearTimeout(jumpReleaseTimer);
            jumpReleaseTimer = setTimeout(() => {
              jumpReleaseTimer = null;
              if (!finished) bot.setControlState('jump', false);
            }, 300);
          }
        } else if (stuckChecks >= 4) {
          fail('BOT_STUCK', `Bot made no movement progress for 12 seconds and appears stuck.${diagSuffix()}`);
        }
      } else if (moved < 0.35) {
        // Also catch pathfinder stalled with empty/partial path or stuck digging/placing.
        stuckChecks = 0;
        stalledChecks += 1;
        const limit = isWorking ? 6 : 5;
        if (stalledChecks >= limit) {
          fail('BOT_STUCK', `Bot made no movement progress for ${stalledChecks * 3} seconds and appears stuck.${diagSuffix()}`);
        }
      } else {
        stuckChecks = 0;
        stalledChecks = 0;
      }
    }, 3000);

    if (typeof bot.on !== 'function' || typeof bot.removeListener !== 'function') {
      if (abortSignal) {
        if (abortSignal.aborted) {
          onAbort();
          return;
        }
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
      Promise.resolve(bot.pathfinder.goto(goal)).then(
        () => succeed(),
        (err) => fail(err?.code || 'NO_PATH', err?.message || 'Navigation failed.')
      );
      return;
    }

    bot.on('goal_reached', onGoalReached);
    bot.on('path_update', onPathUpdate);
    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    bot.pathfinder.setGoal(goal);
  });
}

async function moveCreativeSafely(
  bot,
  target,
  { range = 1.5, timeoutMs = 25000, abortSignal = null, maxDistance = 250, config = null, memoryManager = null, logger = null } = {}
) {
  const base = target.offset ? target : new Vec3(target.x, target.y, target.z);
  let lastErr = null;
  try {
    await flyNear(bot, base, { range, timeoutMs, abortSignal, maxDistance });
    return;
  } catch (err) {
    if (!['FLIGHT_BLOCKED', 'FLIGHT_NOT_VERIFIED', 'FLIGHT_TIMEOUT'].includes(err.code)) throw err;
    lastErr = err;
  }
  const tryPoints = [
    base,
    base.offset(0.5, 0, 0.5),
    base.offset(0.5, 1, 0.5),
    base.offset(0.5, 2, 0.5),
  ];
  for (const pt of tryPoints) {
    if (abortSignal?.aborted) break;
    try {
      await flyTo(bot, pt, { abortSignal, timeoutMs, maxDistance });
      return;
    } catch (err) {
      if (err.code !== 'FLIGHT_BLOCKED' && err.code !== 'FLIGHT_NOT_VERIFIED' && err.code !== 'FLIGHT_TIMEOUT') throw err;
      lastErr = err;
    }
  }
  await tryOpenAdjacentClosedDoor(bot, new Set());
  if (typeof bot.pathfinder?.setGoal === 'function' && typeof bot.pathfinder?.isMoving === 'function') {
    try {
      await navigateWithRecovery(bot, new goals.GoalNear(base.x, base.y, base.z, Math.max(1, range)), {
        timeoutMs: Math.min(10000, timeoutMs),
        abortSignal,
      });
      return;
    } catch (_navErr) {
      // Fall through to enclosure escape below
    }
  }
  if (!abortSignal?.aborted) {
    const escaped = await escapeEnclosure(bot, base, { config, memoryManager, logger, abortSignal }).catch(() => ({ escaped: false }));
    if (escaped?.escaped) {
      await flyNear(bot, base, { range, timeoutMs, abortSignal, maxDistance });
      return;
    }
  }
  throw lastErr;
}

async function travelToPosition(bot, target, { arriveRange = 3, config = {}, memoryManager = null, logger = null, abortSignal = null, label = 'destination' } = {}) {
  const startPos = bot.entity.position.clone();
  const totalDist = startPos.distanceTo(target);
  const maxTotalDist = Math.max(250, (config?.safety?.maxNavigationDistance || 250) * 4);
  if (totalDist > maxTotalDist) {
    return {
      ok: false,
      errorCode: 'NAVIGATION_BLOCKED',
      error: `Target "${label}" is ${totalDist.toFixed(1)} blocks away, exceeding max travel range (${maxTotalDist}).`,
    };
  }

  if (isCreative(bot)) {
    await moveCreativeSafely(bot, target.offset ? target.offset(0.5, 1, 0.5) : new Vec3(target.x + 0.5, target.y + 1, target.z + 0.5), {
      range: arriveRange,
      abortSignal,
      timeoutMs: config?.safety?.toolExecutionTimeoutMs || 25000,
      maxDistance: maxTotalDist,
      config,
      memoryManager,
      logger,
    });
    return { ok: true, legsCompleted: 1 };
  }

  // Travel in safe ~40-block legs so long exploration trips never timeout or hit single-hop limits
  const legSize = 40;
  const perLegTimeout = Math.min(config?.safety?.toolExecutionTimeoutMs || 35000, 22000);
  let legsCompleted = 0;
  let escapeUsed = false;

  for (let leg = 0; leg < 20; leg++) {
    if (abortSignal?.aborted) {
      throw Object.assign(new Error('Navigation cancelled.'), { code: 'CANCELLED' });
    }
    const cur = bot.entity.position.clone();
    const remDist = cur.distanceTo(target);
    if (remDist <= arriveRange) break;

    if (remDist <= legSize) {
      const safety = checkNavigationSafety(bot, target, config);
      if (!safety.allowed) {
        return { ok: false, errorCode: 'NAVIGATION_BLOCKED', error: safety.reason };
      }
      try {
        await navigateWithRecovery(bot, new goals.GoalNear(target.x, target.y, target.z, Math.min(arriveRange, 3)), {
          timeoutMs: perLegTimeout,
          abortSignal,
        });
      } catch (err) {
        if (!escapeUsed && ['NO_PATH', 'BOT_STUCK', 'PATH_SEARCH_TIMEOUT'].includes(err.code) && !abortSignal?.aborted) {
          escapeUsed = true;
          const res = await escapeEnclosure(bot, target, { config, memoryManager, logger, abortSignal }).catch(() => ({ escaped: false }));
          if (res?.escaped) {
            await navigateWithRecovery(bot, new goals.GoalNear(target.x, target.y, target.z, Math.min(arriveRange, 3)), {
              timeoutMs: perLegTimeout,
              abortSignal,
            });
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
      legsCompleted += 1;
      break;
    }

    const dirX = (target.x - cur.x) / remDist;
    const dirZ = (target.z - cur.z) / remDist;
    const baseAng = Math.atan2(dirZ, dirX);
    const tryAngles = [baseAng, baseAng + Math.PI / 4, baseAng - Math.PI / 4];

    let moved = false;
    let lastErr = null;
    for (const ang of tryAngles) {
      const wx = Math.round(cur.x + Math.cos(ang) * legSize);
      const wz = Math.round(cur.z + Math.sin(ang) * legSize);
      const wy = Number.isFinite(cur.y) ? cur.y : target.y;
      const wp = new Vec3(wx, wy, wz);
      const safety = checkNavigationSafety(bot, wp, config);
      if (!safety.allowed) continue;
      try {
        await navigateWithRecovery(bot, new goals.GoalNearXZ(wx, wz, 4), {
          timeoutMs: perLegTimeout,
          abortSignal,
        });
        moved = true;
        legsCompleted += 1;
        break;
      } catch (err) {
        lastErr = err;
        if (err.code === 'CANCELLED') throw err;
      }
    }
    if (!moved && !escapeUsed && lastErr && ['NO_PATH', 'BOT_STUCK', 'PATH_SEARCH_TIMEOUT'].includes(lastErr.code) && !abortSignal?.aborted) {
      escapeUsed = true;
      const res = await escapeEnclosure(bot, target, { config, memoryManager, logger, abortSignal }).catch(() => ({ escaped: false }));
      if (res?.escaped) {
        leg -= 1;
        continue;
      }
    }
    if (!moved) {
      if (lastErr) throw lastErr;
      return {
        ok: false,
        errorCode: 'NAVIGATION_BLOCKED',
        error: `Could not navigate back toward "${label}" from (${Math.round(cur.x)}, ${Math.round(cur.y)}, ${Math.round(cur.z)}).`,
      };
    }
  }

  return { ok: true, legsCompleted };
}

function playerLocationError(username, reason) {
  return { ok: false, errorCode: reason === 'offline' ? 'PLAYER_OFFLINE' : reason === 'not_reacquired' ? 'PLAYER_NOT_REACQUIRED' : 'PLAYER_LOCATION_UNKNOWN',
    error: reason === 'offline' ? `Player "${username}" left the server.`
      : reason === 'not_reacquired' ? `Reached ${username}'s last observed area, but the server has not sent their current position. Send current coordinates.`
        : `No recent position received for "${username}" in this dimension. Send coordinates (come to x y z), or enter the server's entity tracking range; facing the bot is unnecessary.` };
}

async function approachPlayer(bot, username, distance, { config, memoryManager, logger, abortSignal }) {
  const deadline = Date.now() + (config.safety.toolExecutionTimeoutMs || 45000);
  let escaped = false;
  for (let leg = 0; leg < 16 && Date.now() < deadline; leg++) {
    if (abortSignal?.aborted) throw Object.assign(new Error('Player navigation cancelled.'), { code: 'CANCELLED' });
    const player = resolvePlayerTarget(bot, username);
    if (!player.position) return playerLocationError(username, player.reason);
    const target = new Vec3(player.position.x, player.position.y, player.position.z);
    const safety = checkNavigationSafety(bot, target, config);
    if (!safety.allowed) return { ok: false, errorCode: 'NAVIGATION_BLOCKED', error: safety.reason };
    const gap = bot.entity.position.distanceTo(target);
    if (gap <= distance + 0.35) {
      if (player.live) { stopPathfinder(bot); return { ok: true, mode: 'arrived', player: player.username, distanceFromPlayer: Number(gap.toFixed(2)) }; }
      // Give nearby entity tracking packets a bounded chance to arrive.
      await new Promise(resolve => setTimeout(resolve, 250));
      const current = resolvePlayerTarget(bot, username);
      if (!current.live) return playerLocationError(username, 'not_reacquired');
      continue;
    }
    const origin = bot.entity.position;
    const horizontal = Math.hypot(target.x - origin.x, target.z - origin.z);
    const intermediate = horizontal > 32;
    const point = intermediate ? new Vec3(origin.x + (target.x - origin.x) * 32 / horizontal, origin.y, origin.z + (target.z - origin.z) * 32 / horizontal) : target;
    const remainingMs = Math.max(1, deadline - Date.now());
    try {
      if (isCreative(bot)) {
        await moveCreativeSafely(bot, point, { range: Math.max(distance, 1.5), timeoutMs: remainingMs, abortSignal,
          maxDistance: config.safety.maxNavigationDistance, config, memoryManager, logger });
      } else {
        await tryOpenAdjacentClosedDoor(bot, new Set());
        const goal = intermediate ? new goals.GoalNearXZ(point.x, point.z, 2) : new goals.GoalNear(point.x, point.y, point.z, distance);
        await navigateWithRecovery(bot, goal, { timeoutMs: remainingMs, abortSignal });
      }
    } catch (error) {
      if (abortSignal?.aborted || error.code === 'CANCELLED') throw error;
      if (escaped || !['NO_PATH', 'BOT_STUCK', 'PATH_SEARCH_TIMEOUT'].includes(error.code)) throw error;
      escaped = true;
      const recovery = await escapeEnclosure(bot, target, { config, memoryManager, logger, abortSignal }).catch(() => ({ escaped: false }));
      if (!recovery.escaped) throw error;
    }
  }
  return { ok: false, errorCode: 'PLAYER_NAVIGATION_TIMEOUT', error: `Could not reach the current position of "${username}" within the navigation budget.` };
}

function createMovementTools({ config, memoryManager, logger } = {}) {
  return [
    {
      name: 'move_to',
      category: 'movement',
      description: 'Navigate to a standing position (x, y, z). Creative flies. In Survival, use walkOnly for footholds and tree approaches to prevent digging and scaffolding.',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          z: { type: 'number' },
          range: {
            type: 'number',
            minimum: 0,
            maximum: 8,
            default: 1.5,
            description: 'Arrival tolerance radius in blocks.',
          },
          walkOnly: { type: 'boolean', default: false, description: 'Survival only: walk or step up existing footholds without breaking or placing blocks.' },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute({ x, y, z, range = 1.5, walkOnly = false }, { bot, abortSignal }) {
        stopFollowMonitor(bot);
        const target = new Vec3(x, y, z);
        const safety = checkNavigationSafety(bot, target, config);
        if (!safety.allowed) {
          return { ok: false, errorCode: 'NAVIGATION_BLOCKED', error: safety.reason };
        }

        let goal = range <= 0.5
          ? new goals.GoalBlock(Math.floor(x), Math.floor(y), Math.floor(z))
          : new goals.GoalNear(x, y, z, range);

        if (isCreative(bot)) {
          await moveCreativeSafely(bot, target, {
            range,
            timeoutMs: config.safety.toolExecutionTimeoutMs,
            abortSignal,
            maxDistance: config.safety.maxNavigationDistance,
            config,
            memoryManager,
            logger,
          });
        } else {
          const blockName = bot.blockAt?.(target.floored())?.name || '';
          const woodTarget = /(?:_log|_wood|_hyphae|(?:crimson|warped)_stem)$/.test(blockName);
          if (woodTarget && navigationFailure(bot, 'harvest', target)) {
            return { ok: false, errorCode: 'RECENT_ROUTE_FAILURE', error: 'This log recently failed from nearby. Choose another trunk or a different access route.' };
          }
          if (woodTarget && target.y - bot.entity.position.y > range + 4) {
            rememberNavigationFailure(bot, 'harvest', target, 'ELEVATED_WOOD_TARGET');
            return {
              ok: false, errorCode: 'ELEVATED_WOOD_TARGET',
              error: 'The coordinates point to a high log. Go to a verified ground foothold, reach the surface if underground, or choose another trunk. Do not pillar to those coordinates.',
            };
          }
          if (woodTarget) {
            if (logReachableFrom(bot, target)) return { ok: true, withinMiningReach: true,
              arrivedAt: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z } };
            const stands = logApproaches(bot, target);
            if (!stands.length) {
              rememberNavigationFailure(bot, 'harvest', target, 'HARVEST_OUT_OF_REACH');
              return { ok: false, errorCode: 'HARVEST_OUT_OF_REACH', error: 'No supported footing offers clear reach to this log. Choose another trunk.' };
            }
            goal = new goals.GoalCompositeAny(stands.map(p => new goals.GoalBlock(p.x, p.y, p.z)));
          }
          const walking = walkOnly || woodTarget;
          try {
            await navigateWithRecovery(bot, goal, {
              timeoutMs: config.safety.toolExecutionTimeoutMs,
              abortSignal,
              walkOnly: walking,
            });
            const feet = bot.entity.position;
            const roundedFeet = new Vec3(Math.floor(feet.x), Math.round(feet.y), Math.floor(feet.z));
            if (walking && !goal.isEnd(feet.floored()) && !goal.isEnd(roundedFeet)) {
              if (woodTarget) rememberNavigationFailure(bot, 'harvest', target, 'FOOTHOLD_NOT_REACHED');
              return { ok: false, errorCode: 'FOOTHOLD_NOT_REACHED', error: 'The bot did not reach the requested footing. Inspect the step or choose another route.' };
            }
            if (woodTarget && !logReachableFrom(bot, target)) {
              rememberNavigationFailure(bot, 'harvest', target, 'HARVEST_OUT_OF_VIEW');
              return { ok: false, errorCode: 'HARVEST_OUT_OF_VIEW', error: 'The reached footing no longer gives clear mining reach. Choose another approach.' };
            }
          } catch (err) {
            if (woodTarget && !abortSignal?.aborted) rememberNavigationFailure(bot, 'harvest', target, err.code);
            if (walking || !['NO_PATH', 'BOT_STUCK', 'PATH_SEARCH_TIMEOUT'].includes(err.code) || abortSignal?.aborted) throw err;
            const res = await escapeEnclosure(bot, target, { config, memoryManager, logger, abortSignal }).catch(() => ({ escaped: false }));
            if (!res?.escaped) throw err;
            await navigateWithRecovery(bot, goal, {
              timeoutMs: config.safety.toolExecutionTimeoutMs,
              abortSignal,
            });
          }
        }

        const pos = bot.entity.position;
        return {
          ok: true,
          arrivedAt: {
            x: Math.round(pos.x * 100) / 100,
            y: Math.round(pos.y * 100) / 100,
            z: Math.round(pos.z * 100) / 100,
          },
          distanceFromTarget: Number(pos.distanceTo(target).toFixed(2)),
        };
      },
    },
    {
      name: 'follow_player',
      category: 'movement',
      description: 'Follow a player continuously (or come to a player). Call stop_following to stop.',
      parameters: {
        type: 'object',
        properties: {
          username: { type: 'string', description: 'Exact Minecraft username of the player.' },
          distance: { type: 'number', minimum: 1, maximum: 10, default: 2.5 },
          comeOnce: {
            type: 'boolean',
            default: false,
            description: 'If true, walk to the player once and stop instead of following continuously.',
          },
        },
        required: ['username'],
        additionalProperties: false,
      },
      async execute({ username, distance = 2.5, comeOnce = false }, { bot, abortSignal }) {
        bot._playerNavigationActive = (bot._playerNavigationActive || 0) + 1;
        try {
        stopFollowMonitor(bot);
        let player = resolvePlayerTarget(bot, username);
        if (!player.position) player = await waitForPlayerTarget(bot, username, { abortSignal });
        if (abortSignal?.aborted) throw Object.assign(new Error('Player navigation cancelled.'), { code: 'CANCELLED' });
        if (!player.position) {
          const tracking = describePlayerTracking(bot, username);
          const failure = { ...playerLocationError(username, player.reason), tracking };
          logger?.warn?.(`[Navigation] follow_player ${username}: ${failure.errorCode}; ${JSON.stringify(tracking)}`);
          return failure;
        }
        logger?.info?.(`[Navigation] ${comeOnce ? 'Come to' : 'Follow'} ${player.username}: ${player.live ? 'live entity' : 'recent observed position'} at (${Math.floor(player.position.x)}, ${Math.floor(player.position.y)}, ${Math.floor(player.position.z)}).`);
        if (comeOnce || !player.live) {
          const arrival = await approachPlayer(bot, username, distance, { config, memoryManager, logger, abortSignal });
          if (!arrival.ok || comeOnce) return arrival;
          player = resolvePlayerTarget(bot, username);
          if (!player.entity) return playerLocationError(username, 'not_reacquired');
        }
        const safety = checkNavigationSafety(bot, player.position, config);
        if (!safety.allowed) return { ok: false, errorCode: 'NAVIGATION_BLOCKED', error: safety.reason };
        await tryOpenAdjacentClosedDoor(bot, new Set());
        bot.pathfinder.setGoal(new goals.GoalFollow(player.entity, distance), true);
        attachFollowMonitor(bot, player, distance, config, { memoryManager, logger });
        return {
          ok: true,
          mode: 'following',
          player: player.username,
          followDistance: distance,
        };
        } finally { bot._playerNavigationActive = Math.max(0, bot._playerNavigationActive - 1); }
      },
    },
    {
      name: 'stop_following',
      category: 'movement',
      description: 'Stop following any player and halt current pathfinder movement.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(_args, { bot }) {
        stopFollowMonitor(bot);
        stopPathfinder(bot);
        return {
          ok: true,
          stopped: true,
        };
      },
    },
    {
      name: 'explore_area',
      category: 'movement',
      timeoutMs: 120000,
      description:
        'Travel 100-120 blocks outward in safe ~35-block legs to discover biomes/resources without walking in circles or backtracking the way you just came; automatically re-searches for targetBlock along the way and upon arrival.',
      parameters: {
        type: 'object',
        properties: {
          distance: { type: 'number', minimum: 8, maximum: 200, default: 110 },
          direction: {
            type: 'string',
            enum: ['random', 'north', 'south', 'east', 'west', 'northeast', 'northwest', 'southeast', 'southwest'],
            default: 'random',
          },
          targetBlock: {
            type: 'string',
            description: 'Optional exact block name only (NOT mobs/animals), e.g. spruce_log, iron_ore.',
          },
          searchRadius: {
            type: 'integer',
            minimum: 16,
            maximum: 96,
            default: 64,
            description: 'Scan radius when checking for targetBlock after moving.',
          },
          avoidBacktrack: {
            type: 'boolean',
            default: true,
            description: 'Prevent walking back over recently explored terrain or reversing the previous heading.',
          },
        },
        additionalProperties: false,
      },
      async execute(
        { distance = 110, direction = 'random', targetBlock = null, searchRadius = 64, avoidBacktrack = true },
        { bot, abortSignal }
      ) {
        const origin = bot.entity.position.clone();
        const state = getExploreState(bot);
        recordExplorePoint(state, origin.x, origin.z);

        const dirVectors = {
          north: new Vec3(0, 0, -1),
          south: new Vec3(0, 0, 1),
          east: new Vec3(1, 0, 0),
          west: new Vec3(-1, 0, 0),
          northeast: new Vec3(1, 0, -1).normalize(),
          northwest: new Vec3(-1, 0, -1).normalize(),
          southeast: new Vec3(1, 0, 1).normalize(),
          southwest: new Vec3(-1, 0, 1).normalize(),
        };

        const scoreDirection = (name) => {
          const v = dirVectors[name];
          const midX = origin.x + v.x * (distance * 0.5);
          const midZ = origin.z + v.z * (distance * 0.5);
          const endX = origin.x + v.x * distance;
          const endZ = origin.z + v.z * distance;

          let score = 0;
          if (state.lastHeading) {
            const dot = v.x * state.lastHeading.vx + v.z * state.lastHeading.vz;
            if (dot < -0.35) score -= 500; // Strongly forbid going back the way we just came
            else if (Math.abs(dot) < 0.25) score += 25; // Fresh perpendicular turn
            else if (dot >= 0.25) score += 35; // Keep pushing outward
          }
          if (state.lastOrigin) {
            const dToLastOrigin = Math.hypot(endX - state.lastOrigin.x, endZ - state.lastOrigin.z);
            if (dToLastOrigin < 60) score -= 450;
          }
          for (const wp of state.visited) {
            const dMid = Math.hypot(midX - wp.x, midZ - wp.z);
            const dEnd = Math.hypot(endX - wp.x, endZ - wp.z);
            if (dMid < 48) score -= 120;
            if (dEnd < 55) score -= 180;
          }
          return score;
        };

        const rankedDirections = Object.keys(dirVectors)
          .map((name) => ({ name, vec: dirVectors[name], score: scoreDirection(name) }))
          .sort((a, b) => b.score - a.score);

        let chosenDirection = direction;
        let redirectedFrom = null;

        if (direction === 'random' || !dirVectors[direction]) {
          chosenDirection = rankedDirections[0].name;
        } else if (avoidBacktrack && state.lastHeading) {
          const reqVec = dirVectors[direction];
          const dot = reqVec.x * state.lastHeading.vx + reqVec.z * state.lastHeading.vz;
          const endX = origin.x + reqVec.x * distance;
          const endZ = origin.z + reqVec.z * distance;
          const returnsToPreviousOrigin =
            state.lastOrigin && Math.hypot(endX - state.lastOrigin.x, endZ - state.lastOrigin.z) < 60;
          if (dot < -0.55 || returnsToPreviousOrigin) {
            const fresh = rankedDirections.find((d) => d.name !== direction);
            if (fresh) {
              redirectedFrom = direction;
              chosenDirection = fresh.name;
            }
          }
        }

        const chosenVec = dirVectors[chosenDirection];
        const baseAngle = Math.atan2(chosenVec.z, chosenVec.x);

        const scanForTarget = () => {
          if (!targetBlock || typeof bot.findBlocks !== 'function' || !bot.registry?.blocksByName) {
            return null;
          }
          const clean = normalizeMinecraftName(targetBlock);
          const candidateNames = [clean];
          if (clean.endsWith('_ore') && !clean.startsWith('deepslate_')) {
            candidateNames.push(`deepslate_${clean}`);
          }
          const ids = candidateNames
            .map((n) => bot.registry.blocksByName[n]?.id)
            .filter((id) => id !== undefined);
          if (ids.length === 0) return { targetBlock: clean, matches: [] };
          const woodSearch = !isCreative(bot) && /_(log|wood|stem|hyphae)$/.test(clean);
          let found = bot.findBlocks({ matching: ids, maxDistance: searchRadius, count: woodSearch ? 32 : 10 }) || [];
          const curPos = bot.entity.position;
          const approaches = new Map();
          if (woodSearch) {
            found.sort((a, b) => curPos.distanceTo(a) + Math.max(0, a.y - curPos.y - 3) * 8 -
              curPos.distanceTo(b) - Math.max(0, b.y - curPos.y - 3) * 8);
            found = found.filter((p) => {
              if (navigationFailure(bot, 'harvest', p) || p.y - curPos.y > 7) return false;
              const direct = logReachableFrom(bot, p);
              const hasBlockGeometry = bot.blockAt(p.offset(0, -1, 0))?.boundingBox !== undefined;
              const stand = direct ? curPos.floored() : (hasBlockGeometry ? logApproaches(bot, p)[0] : p);
              if (!stand) return false;
              approaches.set(p.toString(), { x: stand.x, y: stand.y, z: stand.z });
              return true;
            }).slice(0, 10);
          }
          const matches = found.map((p) => ({
            name: bot.blockAt(p)?.name || clean,
            x: p.x,
            y: p.y,
            z: p.z,
            distance: Number(curPos.distanceTo(p).toFixed(2)),
            ...(woodSearch ? { approachPosition: approaches.get(p.toString()), suggestedTool: 'mine_block' } : {}),
          }));
          return { targetBlock: clean, matches };
        };

        const savedBase = memoryManager
          ? memoryManager.getBaseLocation() || memoryManager.getLocation('fit_base')
          : null;
        const formatBaseSummary = (curPos) =>
          savedBase
            ? {
                name: savedBase.name,
                x: savedBase.x,
                y: savedBase.y,
                z: savedBase.z,
                distanceFromHere: Number(curPos.distanceTo(new Vec3(savedBase.x, savedBase.y, savedBase.z)).toFixed(1)),
              }
            : null;

        if (targetBlock && bot.registry?.blocksByName && Object.keys(bot.registry.blocksByName).length > 0) {
          const cleanTarget = normalizeMinecraftName(targetBlock);
          const candidateNames = [cleanTarget];
          if (cleanTarget.endsWith('_ore') && !cleanTarget.startsWith('deepslate_')) {
            candidateNames.push(`deepslate_${cleanTarget}`);
          }
          const validIds = candidateNames
            .map((n) => bot.registry.blocksByName[n]?.id)
            .filter((id) => id !== undefined);
          if (validIds.length === 0) {
            const isMob = Boolean(bot.registry?.entitiesByName?.[cleanTarget]) ||
              /^(?:cow|pig|sheep|chicken|rabbit|mooshroom|goat|hoglin|zombie|skeleton|spider|creeper)$/.test(cleanTarget);
            if (isMob) {
              return {
                ok: false,
                errorCode: 'MOB_NOT_A_BLOCK',
                error: `"${targetBlock}" is a mob/entity, not a block. Use hunt_food or find_nearest_entity({ category: "passive", maxDistance: 64 }), or call explore_area without targetBlock.`,
              };
            }
            return {
              ok: false,
              errorCode: 'UNKNOWN_BLOCK_TYPE',
              error: `Unknown Minecraft block type "${targetBlock}". Use an exact block name such as "oak_log", "birch_log", or "iron_ore".`,
            };
          }
        }

        // Quick scan before hiking in case target already loaded in range
        const initialScan = scanForTarget();
        if (initialScan && initialScan.matches.length > 0) {
          return {
            ok: true,
            direction: chosenDirection,
            ...(redirectedFrom ? { redirectedFromDirection: redirectedFrom } : {}),
            foundTarget: true,
            targetBlock: initialScan.targetBlock,
            nearestMatch: initialScan.matches[0],
            matches: initialScan.matches,
            distanceTraveled: 0,
            savedBase: formatBaseSummary(origin),
            newPosition: {
              x: Math.round(origin.x * 100) / 100,
              y: Math.round(origin.y * 100) / 100,
              z: Math.round(origin.z * 100) / 100,
            },
          };
        }

        const legSize = 35;
        const legCount = Math.max(1, Math.ceil(distance / legSize));
        let remaining = distance;
        let legsCompleted = 0;
        let lastErr = null;
        let blockedReason = null;
        const attemptTimeout = Math.min(config.safety.toolExecutionTimeoutMs || 35000, 22000);

        for (let leg = 0; leg < legCount && remaining > 0; leg++) {
          if (abortSignal?.aborted) break;
          const stepDist = Math.min(legSize, remaining);
          const legStart = bot.entity.position.clone();
          const candidateAngles = [
            baseAngle,
            baseAngle + Math.PI / 4,
            baseAngle - Math.PI / 4,
          ];

          let legMoved = false;
          for (const angle of candidateAngles) {
            if (abortSignal?.aborted) break;
            const targetX = Math.round(legStart.x + Math.cos(angle) * stepDist);
            const targetZ = Math.round(legStart.z + Math.sin(angle) * stepDist);
            const safety = checkNavigationSafety(bot, new Vec3(targetX, legStart.y, targetZ), config);
            if (!safety.allowed) {
              blockedReason = safety.reason;
              continue;
            }
            try {
              await navigateWithRecovery(bot, new goals.GoalNearXZ(targetX, targetZ, 4), {
                timeoutMs: attemptTimeout,
                abortSignal,
              });
              legsCompleted += 1;
              remaining -= stepDist;
              legMoved = true;
              recordExplorePoint(state, bot.entity.position.x, bot.entity.position.z);
              break;
            } catch (err) {
              lastErr = err;
              if (err.code === 'CANCELLED') throw err;
            }
          }

          if (!legMoved) break;

          const midScan = scanForTarget();
          if (midScan && midScan.matches.length > 0) {
            const pos = bot.entity.position;
            const netDx = pos.x - origin.x;
            const netDz = pos.z - origin.z;
            const netLen = Math.hypot(netDx, netDz);
            if (netLen >= 8) {
              state.lastOrigin = { x: origin.x, z: origin.z };
              state.lastHeading = { vx: netDx / netLen, vz: netDz / netLen };
            }
            return {
              ok: true,
              direction: chosenDirection,
              ...(redirectedFrom ? { redirectedFromDirection: redirectedFrom } : {}),
              legsCompleted,
              foundTarget: true,
              targetBlock: midScan.targetBlock,
              nearestMatch: midScan.matches[0],
              matches: midScan.matches,
              savedBase: formatBaseSummary(pos),
              newPosition: {
                x: Math.round(pos.x * 100) / 100,
                y: Math.round(pos.y * 100) / 100,
                z: Math.round(pos.z * 100) / 100,
              },
              distanceTraveled: Number(origin.distanceTo(pos).toFixed(2)),
            };
          }
        }

        const pos = bot.entity.position;
        const traveled = Number(origin.distanceTo(pos).toFixed(2));
        if (legsCompleted === 0 && traveled < 4) {
          if (lastErr) throw lastErr;
          return {
            ok: false,
            errorCode: 'NAVIGATION_BLOCKED',
            error: blockedReason || 'No safe exploration path available.',
          };
        }

        const netDx = pos.x - origin.x;
        const netDz = pos.z - origin.z;
        const netLen = Math.hypot(netDx, netDz);
        if (netLen >= 8) {
          state.lastOrigin = { x: origin.x, z: origin.z };
          state.lastHeading = { vx: netDx / netLen, vz: netDz / netLen };
        }

        const nextSuggestions = rankedDirections
          .filter((d) => d.name !== chosenDirection && (!state.lastHeading || d.vec.x * state.lastHeading.vx + d.vec.z * state.lastHeading.vz >= -0.3))
          .slice(0, 2)
          .map((d) => d.name);

        const finalScan = scanForTarget();
        return {
          ok: true,
          direction: chosenDirection,
          ...(redirectedFrom ? { redirectedFromDirection: redirectedFrom } : {}),
          legsCompleted,
          suggestedNextDirections: nextSuggestions,
          savedBase: formatBaseSummary(pos),
          ...(finalScan
            ? {
                foundTarget: finalScan.matches.length > 0,
                targetBlock: finalScan.targetBlock,
                nearestMatch: finalScan.matches[0] || null,
                matches: finalScan.matches,
              }
            : {}),
          newPosition: {
            x: Math.round(pos.x * 100) / 100,
            y: Math.round(pos.y * 100) / 100,
            z: Math.round(pos.z * 100) / 100,
          },
          distanceTraveled: traveled,
        };
      },
    },
    {
      name: 'return_to_base',
      category: 'movement',
      timeoutMs: 180000,
      description:
        'Navigate back in safe multi-leg waypoints to the saved base or chosen flat build site ("fit_base" / "base") stored in persistent memory, even after exploring 100-300+ blocks away.',
      parameters: {
        type: 'object',
        properties: {
          locationName: {
            type: 'string',
            default: 'base',
            description: 'Optional saved location name (defaults to "base", falling back to "fit_base").',
          },
        },
        additionalProperties: false,
      },
      async execute({ locationName = 'base' }, { bot, abortSignal }) {
        let loc = memoryManager ? memoryManager.getLocation(locationName) : null;
        if (!loc && memoryManager && String(locationName).toLowerCase() === 'base') {
          const active = memoryManager.getActiveBuildSite?.(bot.game?.dimension || 'overworld');
          loc =
            (active?.origin ? { name: active.blueprintName || 'active_build', ...active.origin } : null) ||
            memoryManager.getLocation('fit_base') ||
            memoryManager.getLocation('base_candidate');
        }
        if (!loc) {
          return {
            ok: false,
            errorCode: 'LOCATION_NOT_SAVED',
            error: `No saved location named "${locationName}" (or "fit_base") found in memory.`,
          };
        }

        const target = new Vec3(loc.x, loc.y, loc.z);
        const travel = await travelToPosition(bot, target, {
          arriveRange: 3,
          config,
          memoryManager,
          logger,
          abortSignal,
          label: loc.name || locationName,
        });
        if (!travel.ok) return travel;

        const pos = bot.entity.position;
        return {
          ok: true,
          locationName: loc.name,
          legsCompleted: travel.legsCompleted,
          arrivedAt: {
            x: Math.round(pos.x * 100) / 100,
            y: Math.round(pos.y * 100) / 100,
            z: Math.round(pos.z * 100) / 100,
          },
          distanceRemaining: Number(pos.distanceTo(target).toFixed(2)),
        };
      },
    },
    {
      name: 'go_to_surface',
      category: 'movement',
      description:
        'Compare nearby safe surface exits, avoid recently failed routes, and verify arrival. Expand searchRadius when exits are blocked.',
      parameters: {
        type: 'object',
        properties: {
          searchRadius: { type: 'integer', minimum: 0, maximum: 12, default: 4 },
          walkOnly: { type: 'boolean', default: false, description: 'Use an existing route without digging or scaffolding.' },
        },
        additionalProperties: false,
      },
      async execute({ searchRadius = 4, walkOnly = false }, { bot, abortSignal }) {
        if (!bot?.entity?.position || typeof bot.blockAt !== 'function') {
          return { ok: false, errorCode: 'NOT_SPAWNED', error: 'Bot is not spawned.' };
        }
        const origin = bot.entity.position.floored();
        const isAir = (name) => !name || name === 'air' || name === 'cave_air' || name === 'void_air';
        const isUnsafeSurface = (name) =>
          name === 'lava' || name === 'flowing_lava' || name === 'fire' || name === 'soul_fire' || name === 'magma_block' || name === 'cactus';

        const maxY = 318;
        const minY = Math.max(-63, origin.y - (walkOnly ? 0 : 2));
        const maxDistSq = searchRadius * searchRadius;
        const surfaceCandidates = [];

        for (let dx = -searchRadius; dx <= searchRadius; dx++) {
          for (let dz = -searchRadius; dz <= searchRadius; dz++) {
            if (dx * dx + dz * dz > maxDistSq) continue;
            const cx = origin.x + dx;
            const cz = origin.z + dz;
            for (let y = maxY; y >= minY; y--) {
              const ground = bot.blockAt(new Vec3(cx, y, cz));
              if (!ground || isAir(ground.name) || ground.name === 'water' || ground.name === 'flowing_water') continue;
              if (isUnsafeSurface(ground.name)) break;
              if (ground.boundingBox !== 'block' || /_(leaves|log|stem|wood|hyphae|fence|wall)$/.test(ground.name)) continue;
              const above1 = bot.blockAt(new Vec3(cx, y + 1, cz));
              const above2 = bot.blockAt(new Vec3(cx, y + 2, cz));
              if (above1 && above2 && isAir(above1.name) && isAir(above2.name) && (above1.skyLight ?? 15) >= 12) {
                const candidatePos = new Vec3(cx, y + 1, cz);
                if (!navigationFailure(bot, 'surface', candidatePos)) {
                  const climb = Math.max(0, candidatePos.y - origin.y);
                  const horiz = Math.hypot(dx, dz);
                  const light = above1?.skyLight ?? 15;
                  surfaceCandidates.push({
                    position: candidatePos,
                    kind: 'surface',
                    goal: new goals.GoalNear(candidatePos.x, candidatePos.y, candidatePos.z, 1.5),
                    score: horiz + climb * 1.5 - light * 0.25,
                  });
                }
                break;
              }
              break;
            }
          }
        }

        if (surfaceCandidates.length === 0) {
          return {
            ok: false,
            errorCode: 'SURFACE_NOT_FOUND',
            error: `No untried safe surface within ${searchRadius} blocks of (${origin.x}, ${origin.z}). Failed exits are temporarily excluded; inspect another direction or widen the search.`,
            suggestedSearchRadius: Math.min(12, searchRadius + 4),
          };
        }

        surfaceCandidates.sort((a, b) => a.score - b.score);
        const topExits = [];
        for (const candidate of surfaceCandidates) {
          if (topExits.every(exit => exit.position.distanceTo(candidate.position) >= 3)) topExits.push(candidate);
          if (topExits.length === 8) break;
        }
        const rankedExits = bot.pathfinder?.getPathFromTo
          ? rankWalkRoutes(bot, topExits, 6)
          : topExits;

        let chosenSurface = null;
        let lastErr = null;
        const attemptedTargets = [];
        const placedPositions = new Set();
        const maxExitAttempts = isCreative(bot) ? 1 : Math.min(2, rankedExits.length);
        for (let i = 0; i < maxExitAttempts; i++) {
          const exit = rankedExits[i].position;
          const safety = checkNavigationSafety(bot, exit, config);
          if (!safety.allowed) {
            lastErr = { code: 'NAVIGATION_BLOCKED', message: safety.reason };
            continue;
          }
          if (isCreative(bot)) {
            await moveCreativeSafely(bot, exit, {
              range: 1.5,
              timeoutMs: config.safety.toolExecutionTimeoutMs,
              abortSignal,
              maxDistance: config.safety.maxNavigationDistance,
              config,
              memoryManager,
              logger,
            });
            chosenSurface = exit;
            break;
          }
          const surfaceGoal = new goals.GoalNear(exit.x, exit.y, exit.z, 1.5);
          try {
            await navigateWithRecovery(bot, surfaceGoal, {
              timeoutMs: Math.min(walkOnly ? 6000 : 12000, config.safety.toolExecutionTimeoutMs),
              abortSignal,
              walkOnly,
            });
            const feet = bot.entity.position;
            if (!surfaceGoal.isEnd(feet.floored()) && !surfaceGoal.isEnd(new Vec3(Math.floor(feet.x), Math.round(feet.y), Math.floor(feet.z)))) {
              throw Object.assign(new Error('Surface footing was not reached.'), { code: 'FOOTHOLD_NOT_REACHED' });
            }
            chosenSurface = exit;
            break;
          } catch (err) {
            if (abortSignal?.aborted || err.code === 'CANCELLED') throw err;
            if (!walkOnly && /^(?:NO_PATH|BOT_STUCK|PATH_SEARCH_TIMEOUT|NAVIGATION_TIMEOUT)$/.test(err.code || '')) {
              const esc = await escapeEnclosure(bot, exit, { config, memoryManager, logger, abortSignal }).catch(() => ({ escaped: false }));
              const pitRes = esc?.escaped ? { acted: true, pillared: false } :
                await tryDirectPitEscape(bot, exit, { memoryManager, config, abortSignal, placedPositions }).catch(() => ({ acted: false, pillared: false }));
              if (pitRes.acted) {
                const mv = bot.pathfinder?.movements;
                const oldDigCost = mv?.digCost;
                const oldPlaceCost = mv?.placeCost;
                if (mv && pitRes.pillared) {
                  // Discourage pathfinder from immediately breaking the step we just placed.
                  mv.digCost = Math.max(oldDigCost ?? 4, 10);
                  mv.placeCost = Math.max(oldPlaceCost ?? 6, 12);
                }
                try {
                  await navigateWithRecovery(bot, surfaceGoal, {
                    timeoutMs: Math.min(12000, config.safety.toolExecutionTimeoutMs),
                    abortSignal,
                  });
                  chosenSurface = exit;
                  break;
                } catch (retryErr) {
                  if (abortSignal?.aborted || retryErr.code === 'CANCELLED') throw retryErr;
                  err = retryErr;
                } finally {
                  if (mv && pitRes.pillared) {
                    mv.digCost = oldDigCost;
                    mv.placeCost = oldPlaceCost;
                  }
                }
              }
            }
            rememberNavigationFailure(bot, 'surface', exit, err.code || 'SURFACE_ROUTE_FAILED');
            lastErr = err;
            attemptedTargets.push({ x: exit.x, y: exit.y, z: exit.z, errorCode: err.code || 'SURFACE_ROUTE_FAILED', reason: err.message });
            if (!/^(?:NO_PATH|BOT_STUCK|PATH_SEARCH_TIMEOUT|NAVIGATION_TIMEOUT|FOOTHOLD_NOT_REACHED)$/.test(err.code)) throw err;
          }
        }

        if (!chosenSurface) {
          const detail = lastErr?.message ? ` Last error: ${lastErr.message}` : '';
          return {
            ok: false,
            errorCode: 'SURFACE_ROUTES_BLOCKED', attemptedTargets,
            error: `Tested exits were unreachable (${lastErr?.code || 'NAVIGATION_BLOCKED'}).${detail} Inspect another direction or widen searchRadius; failed exits are excluded from immediate retries.`,
            suggestedSearchRadius: Math.min(12, searchRadius + 4),
          };
        }

        const pos = bot.entity.position;
        return {
          ok: true,
          surfaceTarget: { x: chosenSurface.x, y: chosenSurface.y, z: chosenSurface.z },
          exitsConsidered: surfaceCandidates.length,
          arrivedAt: {
            x: Math.round(pos.x * 100) / 100,
            y: Math.round(pos.y * 100) / 100,
            z: Math.round(pos.z * 100) / 100,
          },
        };
      },
    },
  ];
}

module.exports = {
  createMovementTools,
  navigateWithRecovery,
  moveCreativeSafely,
  travelToPosition,
};
