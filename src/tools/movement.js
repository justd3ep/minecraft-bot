'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { checkNavigationSafety } = require('../utils/safety');
const { stopPathfinder } = require('../bot/plugins');

async function navigateWithRecovery(bot, goal, { timeoutMs = 35000, abortSignal } = {}) {
  let lastPos = bot.entity.position.clone();
  let stuckChecks = 0;

  return new Promise((resolve, reject) => {
    let finished = false;
    let timer = null;
    let stuckTimer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (stuckTimer) clearInterval(stuckTimer);
      bot.removeListener('goal_reached', onGoalReached);
      bot.removeListener('path_update', onPathUpdate);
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
      if (results.status === 'noPath') {
        fail('NO_PATH', 'Pathfinder could not find a safe route to the destination.');
      }
    };

    const onAbort = () => fail('CANCELLED', 'Navigation cancelled.');

    timer = setTimeout(() => {
      fail('NAVIGATION_TIMEOUT', `Navigation did not finish within ${timeoutMs}ms.`);
    }, timeoutMs);

    // Stuck recovery watchdog every 3s
    stuckTimer = setInterval(() => {
      if (finished || !bot.entity) return;
      const moved = bot.entity.position.distanceTo(lastPos);
      lastPos = bot.entity.position.clone();
      if (moved < 0.35 && bot.pathfinder.isMoving()) {
        stuckChecks += 1;
        if (stuckChecks === 2) {
          // Gentle jump nudge to clear 1-block lips/slabs
          bot.setControlState('jump', true);
          setTimeout(() => bot.setControlState('jump', false), 300);
        } else if (stuckChecks >= 4) {
          fail('BOT_STUCK', 'Bot made no movement progress for 12 seconds and appears stuck.');
        }
      } else {
        stuckChecks = 0;
      }
    }, 3000);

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

function createMovementTools({ config, memoryManager }) {
  return [
    {
      name: 'move_to',
      category: 'movement',
      description: 'Walk/navigate safely to coordinates (x, y, z) within range using mineflayer-pathfinder.',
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
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute({ x, y, z, range = 1.5 }, { bot, abortSignal }) {
        const target = new Vec3(x, y, z);
        const safety = checkNavigationSafety(bot, target, config);
        if (!safety.allowed) {
          return { ok: false, errorCode: 'NAVIGATION_BLOCKED', error: safety.reason };
        }

        const goal = range <= 0.5
          ? new goals.GoalBlock(Math.floor(x), Math.floor(y), Math.floor(z))
          : new goals.GoalNear(x, y, z, range);

        await navigateWithRecovery(bot, goal, {
          timeoutMs: config.safety.toolExecutionTimeoutMs,
          abortSignal,
        });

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
        const player = Object.values(bot.players || {}).find(
          (p) => p?.username?.toLowerCase() === username.trim().toLowerCase()
        );
        if (!player || !player.entity) {
          return {
            ok: false,
            errorCode: 'PLAYER_NOT_VISIBLE',
            error: `Player "${username}" is either offline or too far away to locate.`,
          };
        }

        const safety = checkNavigationSafety(bot, player.entity.position, config);
        if (!safety.allowed) {
          return { ok: false, errorCode: 'NAVIGATION_BLOCKED', error: safety.reason };
        }

        if (comeOnce) {
          const goal = new goals.GoalNear(
            player.entity.position.x,
            player.entity.position.y,
            player.entity.position.z,
            distance
          );
          await navigateWithRecovery(bot, goal, {
            timeoutMs: config.safety.toolExecutionTimeoutMs,
            abortSignal,
          });
          return {
            ok: true,
            mode: 'arrived',
            player: player.username,
          };
        }

        bot.pathfinder.setGoal(new goals.GoalFollow(player.entity, distance), true);
        return {
          ok: true,
          mode: 'following',
          player: player.username,
          followDistance: distance,
        };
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
      description: 'Explore nearby terrain by moving to a safe offset to discover new trees, caves, or ores.',
      parameters: {
        type: 'object',
        properties: {
          distance: { type: 'number', minimum: 8, maximum: 80, default: 28 },
          direction: {
            type: 'string',
            enum: ['random', 'north', 'south', 'east', 'west'],
            default: 'random',
          },
        },
        additionalProperties: false,
      },
      async execute({ distance = 28, direction = 'random' }, { bot, abortSignal }) {
        const start = bot.entity.position;
        const dirVectors = {
          north: new Vec3(0, 0, -1),
          south: new Vec3(0, 0, 1),
          east: new Vec3(1, 0, 0),
          west: new Vec3(-1, 0, 0),
        };
        const baseAngle = dirVec
          ? Math.atan2(dirVec.z, dirVec.x)
          : Math.random() * Math.PI * 2;
        const candidateAngles = direction === 'random'
          ? [baseAngle, baseAngle + (Math.PI * 2) / 3, baseAngle - (Math.PI * 2) / 3]
          : [baseAngle];

        let lastErr = null;
        let blockedReason = null;
        const attemptTimeout = Math.min(config.safety.toolExecutionTimeoutMs || 30000, 16000);

        for (const angle of candidateAngles) {
          if (abortSignal?.aborted) break;
          const dx = Math.cos(angle);
          const dz = Math.sin(angle);
          const targetX = Math.round(start.x + dx * distance);
          const targetZ = Math.round(start.z + dz * distance);
          const safety = checkNavigationSafety(bot, new Vec3(targetX, start.y, targetZ), config);
          if (!safety.allowed) {
            blockedReason = safety.reason;
            continue;
          }
          try {
            await navigateWithRecovery(bot, new goals.GoalNearXZ(targetX, targetZ, 3), {
              timeoutMs: attemptTimeout,
              abortSignal,
            });
            const pos = bot.entity.position;
            return {
              ok: true,
              direction,
              newPosition: {
                x: Math.round(pos.x * 100) / 100,
                y: Math.round(pos.y * 100) / 100,
                z: Math.round(pos.z * 100) / 100,
              },
              distanceTraveled: Number(start.distanceTo(pos).toFixed(2)),
            };
          } catch (err) {
            lastErr = err;
            if (err.code === 'CANCELLED') throw err;
          }
        }

        if (lastErr) throw lastErr;
        return {
          ok: false,
          errorCode: 'NAVIGATION_BLOCKED',
          error: blockedReason || 'No safe exploration path available.',
        };
      },
    },
    {
      name: 'return_to_base',
      category: 'movement',
      description: 'Navigate back to the saved "base" coordinates stored in persistent memory.',
      parameters: {
        type: 'object',
        properties: {
          locationName: {
            type: 'string',
            default: 'base',
            description: 'Optional saved location name (defaults to "base").',
          },
        },
        additionalProperties: false,
      },
      async execute({ locationName = 'base' }, { bot, abortSignal }) {
        const loc = memoryManager ? memoryManager.getLocation(locationName) : null;
        if (!loc) {
          return {
            ok: false,
            errorCode: 'LOCATION_NOT_SAVED',
            error: `No saved location named "${locationName}" found in memory.`,
          };
        }

        const target = new Vec3(loc.x, loc.y, loc.z);
        const safety = checkNavigationSafety(bot, target, config);
        if (!safety.allowed) {
          return { ok: false, errorCode: 'NAVIGATION_BLOCKED', error: safety.reason };
        }

        await navigateWithRecovery(bot, new goals.GoalNear(loc.x, loc.y, loc.z, 2), {
          timeoutMs: config.safety.toolExecutionTimeoutMs,
          abortSignal,
        });

        const pos = bot.entity.position;
        return {
          ok: true,
          locationName: loc.name,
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
};
