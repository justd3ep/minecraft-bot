'use strict';

const { stopPathfinder } = require('./plugins');
const { rememberNavigationFailure } = require('./navigation-failures');

/**
 * Unified bounded pathfinder navigation wrapper:
 * - Honours abortSignal immediately
 * - Enforces hard timeoutMs with timer cleanup
 * - Optional stall detection (ignores stall while actively digging when checkDigging=true)
 * - Always calls stopPathfinder(bot) on abort, timeout, stall, or error
 * - Optional navigation-failure recording so repeated dead routes cool down cleanly
 */
async function gotoWithGuard(
  bot,
  goal,
  {
    timeoutMs = 10000,
    timeoutCode = 'NAVIGATION_TIMEOUT',
    timeoutMessage = 'Navigation timed out.',
    abortSignal = null,
    stallMs = 0,
    stallCode = 'PATH_STALLED',
    stallMessage = 'No movement progress toward navigation goal.',
    checkDigging = true,
    failureKind = null,
    failurePos = null,
  } = {}
) {
  const fail = (code, message) => Object.assign(new Error(message), { code });
  if (abortSignal?.aborted) throw fail('CANCELLED', 'Navigation cancelled.');

  let timer = null;
  let guard = null;
  let onAbort = null;
  const hasPos = typeof bot.entity?.position?.clone === 'function' && typeof bot.entity?.position?.distanceTo === 'function';
  let lastPosition = stallMs > 0 && hasPos ? bot.entity.position.clone() : null;
  let lastProgress = Date.now();

  try {
    await Promise.race([
      bot.pathfinder.goto(goal),
      new Promise((_, reject) => {
        if (timeoutMs > 0) {
          timer = setTimeout(() => reject(fail(timeoutCode, timeoutMessage)), timeoutMs);
        }
        if (stallMs > 0 && lastPosition) {
          guard = setInterval(() => {
            const isDigging = checkDigging && (Boolean(bot.targetDigBlock) || Boolean(bot.pathfinder?.isMining?.()));
            if (bot.entity.position.distanceTo(lastPosition) >= 0.2 || isDigging) {
              lastProgress = Date.now();
              lastPosition = bot.entity.position.clone();
            } else if (Date.now() - lastProgress >= stallMs) {
              reject(fail(stallCode, stallMessage));
            }
          }, 200);
        }
        if (abortSignal) {
          onAbort = () => reject(fail('CANCELLED', 'Navigation cancelled.'));
          abortSignal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
    if (abortSignal?.aborted) throw fail('CANCELLED', 'Navigation cancelled.');
  } catch (error) {
    stopPathfinder(bot);
    if (failureKind && failurePos && !abortSignal?.aborted) {
      rememberNavigationFailure(bot, failureKind, failurePos, error.code || timeoutCode);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (guard) clearInterval(guard);
    if (abortSignal && onAbort) abortSignal.removeEventListener('abort', onAbort);
  }
}

module.exports = { gotoWithGuard };
