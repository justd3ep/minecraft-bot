'use strict';

const { evaluateSurvivalState } = require('../utils/safety');
const { isNonSurvivalMode } = require('../utils/creative');
const { findBestFoodInInventory } = require('../bot/events');
const { equipBestWeaponAndShield } = require('../tools/combat');
const { acquireMovement, releaseMovement } = require('../planning/movement-arbiter');
const { urgentThreats, RANGED_MOBS, escapeCandidates } = require('./threats');
const { quickEscapeStep } = require('./escape');
const { stopPathfinder } = require('../bot/plugins');

/**
 * Dedicated critical-health & survival manager:
 * - Flees from hostile threats when health drops below CRITICAL_HEALTH_THRESHOLD
 * - Eats food immediately if available in inventory
 * - If health/hunger is low and inventory has NO food, moves out safely to hunt
 *   nearby food mobs (sheep, cow, pig, chicken, rabbit, goat) using weapons or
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
      // A creeper's fuse is shorter than a slow task's cancellation timeout.
      // Start a checked escape step as soon as cancellation has been requested.
      if (immediate.some(h => h.name === 'creeper')) {
        bot.pvp?.forceStop();
        stopPathfinder(bot);
        firstStep = (async () => {
          for (let n = 0; n < 4 && !controller.signal.aborted; n++) {
            const state = evaluateSurvivalState(bot, this.config);
            if (!urgentThreats(bot, state).some(h => h.name === 'creeper')) break;
            const route = escapeCandidates(bot, state.nearbyHostiles.filter(h => h.name !== 'enderman'), 4).find(c => c.direct);
            if (!route) break;
            await quickEscapeStep(bot, route.point, controller.signal);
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
        this.logger.warn(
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
      const canDefend = target && target.name !== 'creeper' && threats.length === 1 &&
        this.config.safety.autoDefendEnabled && this.config.safety.allowHostileCombat &&
        (bot.health ?? 20) > Math.max(10, this.config.safety.lowHealthThreshold) && armed &&
        (!RANGED_MOBS.has(target.name) || gear.equippedShield || target.distance <= 8);
      if (canDefend) {
        responseResult = await this.registry.executeTool('attack_entity', { entityId: target.id },
          { bot, memoryManager: this.memoryManager, abortSignal: controller.signal });
      }
      if (controller.signal.aborted) return { ok: false, reason: 'cancelled' };
      const remaining = urgentThreats(bot, evaluateSurvivalState(bot, this.config), { attackerId });
      if (remaining.length) {
        responseResult = await this.registry.executeTool(
          'flee',
          { distance: 24, preferBase: false },
          { bot, memoryManager: this.memoryManager, abortSignal: controller.signal }
        );
        if (!responseResult.ok) return { ok: false, action: 'escape_failed', responseResult };
        if (urgentThreats(bot, evaluateSurvivalState(bot, this.config), { attackerId }).length) {
          return { ok: false, action: 'still_threatened', responseResult };
        }
      }

      // Try eating from inventory first
      const foodItem = (bot.food ?? 20) < 18 && findBestFoodInInventory(bot);
      if (foodItem) {
        const eatRes = await this.registry.executeTool(
          'eat_food',
          {},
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

      // No food in inventory & hunger < 18 -> hunt passive food mobs safely if clear of close hostiles
      const postFleeSurvival = evaluateSurvivalState(bot, this.config);
      const stillInDanger = (postFleeSurvival.nearbyHostiles || []).some((h) => h.distance <= 8);

      if (
        !stillInDanger &&
        this.config.safety.allowFoodHunting !== false &&
        (bot.food ?? 20) < 18 &&
        now - this._lastHuntAt > 15000
      ) {
        this._lastHuntAt = now;
        if (this.logger) {
          this.logger.info('No food in inventory while low health — hunting nearby food mobs (sheep/cow/pig/goat)...');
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
      if (current && !safe && interruptedTask && this.routine) this.routine.pausedTaskId ||= interruptedTask;
      if (current && !controller.signal.aborted) this.taskManager?.endEmergency?.(interruptedTask, { safe });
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
    return this.handleCriticalHealth(bot, null, { attackerId: proactive ? undefined : attacker?.id });
  }
}

module.exports = {
  SurvivalManager,
};
