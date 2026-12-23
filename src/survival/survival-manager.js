'use strict';

const { checkCombatPermission, evaluateSurvivalState } = require('../utils/safety');
const { isNonSurvivalMode } = require('../utils/creative');
const { findBestFoodInInventory } = require('../bot/events');
const { equipBestWeaponAndShield } = require('../tools/combat');
const { acquireMovement, releaseMovement } = require('../planning/movement-arbiter');
const { urgentThreats, RANGED_MOBS, escapeCandidates, nearbyEscapeStep, visibleThreat } = require('./threats');
const { quickEscapeStep } = require('./escape');
const { stopPathfinder } = require('../bot/plugins');

async function defendInPlace(bot, threats, gear, config, signal) {
  if (signal.aborted || (bot.health ?? 20) <= 0) return null;
  const canGuard = gear.equippedShield && typeof bot.activateItem === 'function';
  if (!canGuard && (!config.safety.autoDefendEnabled || typeof bot.attack !== 'function')) return null;
  const inReach = enemy => bot.entity.position.distanceTo(enemy.position) <= 2.8 && visibleThreat(bot, enemy);
  let enemy;
  for (const threat of threats) {
    const target = bot.entities?.[threat.id];
    if (!target?.position || target.isValid === false) continue;
    if (!canGuard && (threat.name === 'creeper' || !checkCombatPermission(target, config).allowed || !inReach(target))) continue;
    enemy = target;
    break;
  }
  if (!enemy) return null;
  await bot.lookAt?.(enemy.position.offset(0, (enemy.height || 1.8) * 0.75, 0), true);
  if (signal.aborted || (bot.health ?? 20) <= 0 || enemy.isValid === false) return null;
  if (!canGuard) {
    if (!inReach(enemy)) return null;
    await bot.attack(enemy);
    return 'defend_in_place';
  }

  bot.activateItem(true);
  try {
    await new Promise(resolve => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, 1400);
      signal.addEventListener('abort', finish, { once: true });
      if (signal.aborted) finish();
    });
  } finally {
    bot.deactivateItem?.();
  }
  return 'guard_in_place';
}

function escapeStateKey(bot, threats) {
  const locations = threats.map(h => `${h.id}:${Math.floor(h.position.x)},${Math.floor(h.position.y)},${Math.floor(h.position.z)}`).sort();
  return `${bot.game?.dimension}:${bot.entity.position.floored()}:${locations.join('|')}`;
}

/**
 * Dedicated critical-health & survival manager:
 * - Flees from hostile threats when health drops below CRITICAL_HEALTH_THRESHOLD
 * - Eats food immediately if available in inventory
 * - If health/hunger is low and inventory has NO food, moves out safely to hunt
 *   nearby free-roaming food animals using weapons or
 *   crafted tools, picks up meat, and eats so natural health regeneration kicks in
 * - Self-defends with weapons/crafted tools when attacked (if not at critical HP)
 */
class SurvivalManager {
  constructor({ config, registry, memoryManager, autoLearner, logger } = {}) {
    this.config = config;
    this.registry = registry;
    this.memoryManager = memoryManager;
    this.autoLearner = autoLearner;
    this.logger = logger;

    this._emergencyRunning = false;
    this._lastEmergencyAt = 0;
    this._lastHuntAt = 0;
  }

  /**
   * Handle critical health emergency triggered by events or physics ticks.
   */
  async handleCriticalHealth(bot, survivalSnapshot = null, { attackerId } = {}) {
    if (!bot || !bot.entity || (bot.health ?? 20) <= 0) return { ok: false, reason: 'not_spawned' };
    if (isNonSurvivalMode(bot)) return { ok: true, skipped: true, reason: 'creative_mode' };

    const now = Date.now();
    const initial = survivalSnapshot || evaluateSurvivalState(bot, this.config);
    const immediate = urgentThreats(bot, initial, { attackerId });
    if (this._emergencyRunning || (bot._autoEating && !immediate.length) || now - this._lastEmergencyAt < (immediate.length ? 750 : 8000)) {
      return { ok: false, reason: 'cooldown_or_busy' };
    }

    this._emergencyRunning = true;
    this._lastEmergencyAt = now;
    const controller = new AbortController();
    this._emergencyController = controller;
    const generation = this.routine?.commandGeneration;
    let interruptedTask = null;

    try {
      if (immediate.length) bot.deactivateItem?.();
      const backgroundDrained = this.routine?.interrupt();
      const taskPaused = this.taskManager?.beginEmergency?.();
      acquireMovement(bot, 'survival', 100);
      let firstStep;
      // Request task cancellation and start moving as soon as a threat is
      // close enough to hit before a slow task has finished cancelling.
      const immediateDanger = h => h.id === attackerId || h.name === 'creeper' || h.distance <= 8;
      if (immediate.some(immediateDanger)) {
        bot.pvp?.forceStop();
        stopPathfinder(bot);
        firstStep = (async () => {
          const visited = new Set();
          for (let n = 0; n < 4 && !controller.signal.aborted; n++) {
            const state = evaluateSurvivalState(bot, this.config);
            const threats = urgentThreats(bot, state, { attackerId });
            if (!threats.some(immediateDanger)) break;
            visited.add(bot.entity.position.floored().toString());
            const route = escapeCandidates(bot, threats, 4).find(c => c.direct && !visited.has(c.point.floored().toString())) ||
              nearbyEscapeStep(bot, threats, key => visited.has(key));
            if (!route?.direct) break;
            if (await quickEscapeStep(bot, route.point, controller.signal) < 0.2) break;
          }
        })().catch(() => {});
      }
      await backgroundDrained;
      interruptedTask = await taskPaused;
      await firstStep;
      if (controller.signal.aborted || this.taskManager?.activeTask) return { ok: false, reason: 'waiting_for_task_to_stop' };
      bot._survivalRoutineActive = true;
      const survival = evaluateSurvivalState(bot, this.config);
      const threats = urgentThreats(bot, survival, { attackerId });
      const hasImmediateHostiles = threats.length > 0;

      if (this.logger) {
        this.logger.debug?.(
          `SurvivalManager handling survival needs (health=${survival.health}/20, food=${survival.food}/20, hostilesNearby=${hasImmediateHostiles}).`
        );
      }

      // Equip best defensive off-hand gear (totem_of_undying preferred at low HP, else shield)
      let gear = {};
      try {
        gear = await equipBestWeaponAndShield(bot);
      } catch (_err) {
        // Off-hand equip best-effort during emergency
      }
      if (controller.signal.aborted) return { ok: false, reason: 'cancelled' };

      let responseResult;
      const target = threats[0];
      const armed = /_(sword|axe)$|^(trident|mace)$/.test(gear.equippedWeapon || '');
      const nearbyPack = (survival.nearbyHostiles || []).some(h =>
        h.id !== target?.id && (h.name === 'creeper' ? h.distance <= 16 : h.distance <= 20)
      );
      const shieldedSingleMelee = Boolean(gear.equippedShield) && target && !RANGED_MOBS.has(target.name);
      const minDefendHp = shieldedSingleMelee ? 6 : Math.max(10, this.config.safety.lowHealthThreshold);
      const canDefend = target && target.name !== 'creeper' && threats.length === 1 && !nearbyPack &&
        this.config.safety.autoDefendEnabled && this.config.safety.allowHostileCombat &&
        (bot.health ?? 20) > minDefendHp && (bot.food ?? 20) > 8 && armed &&
        (RANGED_MOBS.has(target.name) || target.distance <= 8) &&
        (!RANGED_MOBS.has(target.name) || gear.equippedShield || ((bot.health ?? 20) >= 14 && target.distance <= 8));
      if (canDefend) {
        responseResult = await this.registry.executeTool('attack_entity', { entityId: target.id },
          { bot, memoryManager: this.memoryManager, abortSignal: controller.signal });
      }
      if (controller.signal.aborted) return { ok: false, reason: 'cancelled' };
      const remaining = urgentThreats(bot, evaluateSurvivalState(bot, this.config), { attackerId });
      if (remaining.length) {
        const key = escapeStateKey(bot, remaining);
        const posKey = `${bot.game?.dimension}:${bot.entity.position.floored()}`;
        const blocked = this._blockedEscape;
        const hpNow = bot.health ?? 20;
        const immediateContact = remaining.some(h => h.id === attackerId || h.name === 'creeper' || h.distance <= 5);
        const sameSpotStuck = this._stuckFlee?.bot === bot && this._stuckFlee.entity === bot.entity &&
          this._stuckFlee.posKey === posKey && this._stuckFlee.until > Date.now() &&
          hpNow >= this._stuckFlee.health && !immediateContact;
        const creeperClose = remaining.some(h => h.name === 'creeper' && h.distance <= 5);
        const failStreakActive = this._fleeFailures?.bot === bot && this._fleeFailures.entity === bot.entity &&
          this._fleeFailures.count >= 2 && this._fleeFailures.until > Date.now() && !creeperClose;
        if (blocked?.bot === bot && blocked.entity === bot.entity && blocked.key === key && blocked.until > Date.now()) {
          responseResult = blocked.result;
        } else if (sameSpotStuck) {
          responseResult = this._stuckFlee.result;
        } else if (failStreakActive) {
          // Stop dropping the shield and turning our back into a failing flee loop.
          const singleMelee = remaining.length === 1 && remaining[0].name !== 'creeper' &&
            remaining[0].distance <= 6 && armed &&
            this.config.safety.autoDefendEnabled && this.config.safety.allowHostileCombat;
          if (singleMelee) {
            responseResult = await this.registry.executeTool('attack_entity', { entityId: remaining[0].id },
              { bot, memoryManager: this.memoryManager, abortSignal: controller.signal });
          } else {
            responseResult = this._fleeFailures.result;
          }
        } else {
          responseResult = await this.registry.executeTool(
            'flee',
            { distance: 24, preferBase: false, ...(attackerId === undefined ? {} : { attackerId }) },
            { bot, memoryManager: this.memoryManager, abortSignal: controller.signal }
          );
          const noMove = responseResult.errorCode === 'ESCAPE_UNVERIFIED' && responseResult.distanceMoved < 0.75;
          const ineffectiveFlee = responseResult.errorCode === 'ESCAPE_UNVERIFIED' && !responseResult.madeProgress;
          this._blockedEscape = noMove
            ? { bot, entity: bot.entity, key, until: Date.now() + 2500, result: responseResult } : null;
          if (noMove) {
            const count = this._stuckFlee?.posKey === posKey ? this._stuckFlee.count + 1 : 1;
            const cooldownMs = count >= 2 ? 10000 : 2500;
            this._stuckFlee = { bot, entity: bot.entity, posKey, count, health: hpNow, until: Date.now() + cooldownMs, result: responseResult };
          } else {
            this._stuckFlee = null;
          }
          if (ineffectiveFlee) {
            const nowMs = Date.now();
            const sameStreak = this._fleeFailures?.bot === bot && this._fleeFailures.entity === bot.entity &&
              nowMs - this._fleeFailures.lastAt <= 12000;
            const count = sameStreak ? this._fleeFailures.count + 1 : 1;
            this._fleeFailures = { bot, entity: bot.entity, count, lastAt: nowMs, until: count >= 2 ? nowMs + 4000 : 0, result: responseResult };
          } else if (responseResult.ok || responseResult.madeProgress) {
            this._fleeFailures = null;
          }
        }
        const afterFlee = urgentThreats(bot, evaluateSurvivalState(bot, this.config), { attackerId });
        const hasEatingWindow = (bot.food ?? 20) <= 8 && responseResult.distanceMoved >= 4 && afterFlee.length > 0 &&
          afterFlee.every(h => !RANGED_MOBS.has(h.name) && h.name !== 'creeper' && h.id !== attackerId && h.distance >= 12) &&
          Boolean(findBestFoodInInventory(bot));
        if (!responseResult.ok && !hasEatingWindow && afterFlee.length) {
          const action = await defendInPlace(bot, afterFlee, gear, this.config, controller.signal).catch(() => null);
          return { ok: false, action: action || 'escape_failed', responseResult };
        }
        if (afterFlee.length && !hasEatingWindow) {
          return { ok: false, action: 'still_threatened', responseResult };
        }
      }

      // Try eating from inventory first (avoid wasting raw meat while not urgently starving/low HP)
      const allowRaw = (bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8;
      const foodItem = (bot.food ?? 20) < 18 && findBestFoodInInventory(bot, { allowRaw });
      if (foodItem) {
        const eatRes = await this.registry.executeTool(
          'eat_food',
          { allowRaw },
          { bot, memoryManager: this.memoryManager, abortSignal: controller.signal }
        );
        if (this.autoLearner && eatRes.ok) {
          this.autoLearner.observeSurvivalEvent({
            type: 'survival_emergency',
            health: bot.health,
            food: bot.food,
            position: bot.entity.position,
            attacker: survival.nearbyHostiles?.[0]?.name || 'low_health',
            actionTaken: `${hasImmediateHostiles ? 'fled and ' : ''}ate ${eatRes.ate}`,
            gameMode: bot.game?.gameMode,
            dimension: bot.game?.dimension,
          });
        }
        return { ok: eatRes.ok, action: 'flee_and_eat', eatRes };
      }

      // No food in inventory & actually hungry -> hunt passive food mobs only when clear of hostiles.
      const postFleeSurvival = evaluateSurvivalState(bot, this.config);
      const stillInDanger = (postFleeSurvival.nearbyHostiles || []).some((h) =>
        h.distance <= 12 ||
        (h.name === 'creeper' && h.distance <= 16) ||
        (RANGED_MOBS.has(h.name) && h.distance <= 20)
      );

      if (
        !stillInDanger &&
        this.config.safety.allowFoodHunting !== false &&
        (bot.food ?? 20) <= 14 &&
        now - this._lastHuntAt > 15000
      ) {
        this._lastHuntAt = now;
        if (this.logger) {
          this.logger.info('No food in inventory while low health. Hunting nearby free-roaming food animals.');
        }
        const huntRes = await this.registry.executeTool(
          'hunt_food',
          { count: 1, maxDistance: 36, eatAfter: true },
          { bot, memoryManager: this.memoryManager, abortSignal: controller.signal }
        );
        if (this.autoLearner && huntRes.ok) {
          this.autoLearner.observeSurvivalEvent({
            type: 'survival_emergency',
            health: bot.health,
            food: bot.food,
            position: bot.entity.position,
            attacker: 'starving_low_hp',
            actionTaken: `hunted ${huntRes.hunted.join(', ')} with ${huntRes.weaponUsed} and ate ${huntRes.ate || 'meat'}`,
            gameMode: bot.game?.gameMode,
            dimension: bot.game?.dimension,
          });
        }
        return { ok: huntRes.ok, action: 'hunt_and_eat', huntRes };
      }

      return { ok: responseResult?.ok ?? true, action: hasImmediateHostiles ? 'threat_response' : 'no_food_found', responseResult };
    } finally {
      releaseMovement(bot, 'survival');
      bot._survivalRoutineActive = false;
      const finalState = evaluateSurvivalState(bot, this.config);
      const safe = Boolean(bot?.entity) && (bot.health ?? 20) > 0 && !finalState.isCriticalHealth &&
        !urgentThreats(bot, finalState, { attackerId }).length && (bot.food ?? 20) > this.config.safety.lowFoodThreshold;
      this._emergencyRunning = false;
      this._emergencyController = null;
      const current = !this.routine || generation === this.routine.commandGeneration;
      if (current && immediate.length && this.routine) this.routine.resumeAfterThreat = this.routine.now() + 3000;
      if (current && interruptedTask && this.routine && (immediate.length || !safe)) {
        this.routine.pausedTaskId ||= interruptedTask;
        if (immediate.length) this.routine.resumeAfterThreat = this.routine.now() + 3000;
      } else if (current && !controller.signal.aborted) {
        this.taskManager?.endEmergency?.(interruptedTask, { safe });
      }
      this.taskManager?._processNext?.();
    }
  }

  /**
   * Handle being attacked by a nearby hostile mob when autoDefendEnabled is true.
   */
  async handleAttacked(bot, { attacker, proactive = false } = {}) {
    if (!bot || !bot.entity || !this.config.safety.autoDefendEnabled) return;
    if (isNonSurvivalMode(bot)) return { ok: true, skipped: true, reason: 'creative_mode' };
    if (this._emergencyRunning) return { ok: false, reason: 'busy' };
    const attackerId = proactive ? undefined : attacker?.id;
    const survival = evaluateSurvivalState(bot, this.config);
    if (!survival.shouldRetreat && !urgentThreats(bot, survival, { attackerId }).length) return { ok: false, reason: 'no_immediate_threat' };
    return this.handleCriticalHealth(bot, survival, { attackerId });
  }
}

module.exports = {
  SurvivalManager,
};
