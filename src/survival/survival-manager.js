'use strict';

const { evaluateSurvivalState } = require('../utils/safety');
const { isNonSurvivalMode } = require('../utils/creative');
const { findBestFoodInInventory } = require('../bot/events');
const { equipBestWeaponAndShield } = require('../tools/combat');
const { acquireMovement, releaseMovement } = require('../planning/movement-arbiter');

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
  async handleCriticalHealth(bot, survivalSnapshot = null) {
    if (!bot || !bot.entity) return { ok: false, reason: 'not_spawned' };
    if (isNonSurvivalMode(bot)) return { ok: true, skipped: true, reason: 'creative_mode' };

    const now = Date.now();
    if (this._emergencyRunning || now - this._lastEmergencyAt < 8000) {
      return { ok: false, reason: 'cooldown_or_busy' };
    }

    this._emergencyRunning = true;
    this._lastEmergencyAt = now;
    acquireMovement(bot, 'survival', 100);
    const interruptedTask = await this.taskManager?.beginEmergency?.();

    try {
      const survival = survivalSnapshot || evaluateSurvivalState(bot, this.config);
      const hasImmediateHostiles = (survival.nearbyHostiles || []).some((h) => h.distance <= 12);

      if (this.logger) {
        this.logger.warn(
          `SurvivalManager handling critical health (${survival.health}/20, food=${survival.food}/20, hostilesNearby=${hasImmediateHostiles}).`
        );
      }

      // Equip best defensive off-hand gear (totem_of_undying preferred at low HP, else shield)
      try {
        await equipBestWeaponAndShield(bot);
      } catch (_err) {
        // Off-hand equip best-effort during emergency
      }

      if (hasImmediateHostiles) {
        await this.registry.executeTool(
          'flee',
          { distance: 24, preferBase: true },
          { bot, memoryManager: this.memoryManager }
        );
      }

      // Try eating from inventory first
      const foodItem = findBestFoodInInventory(bot);
      if (foodItem) {
        const eatRes = await this.registry.executeTool(
          'eat_food',
          {},
          { bot, memoryManager: this.memoryManager }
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
        return { ok: true, action: 'flee_and_eat', eatRes };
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
          { bot, memoryManager: this.memoryManager }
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
        return { ok: true, action: 'hunt_and_eat', huntRes };
      }

      return { ok: true, action: hasImmediateHostiles ? 'fled_only' : 'no_food_found' };
    } finally {
      releaseMovement(bot, 'survival');
      const safe = Boolean(bot?.entity) && !evaluateSurvivalState(bot, this.config).isCriticalHealth;
      this.taskManager?.endEmergency?.(interruptedTask, { safe });
      this._emergencyRunning = false;
    }
  }

  /**
   * Handle being attacked by a nearby hostile mob when autoDefendEnabled is true.
   */
  async handleAttacked(bot, { attacker } = {}) {
    if (!bot || !bot.entity || !this.config.safety.autoDefendEnabled) return;
    if (isNonSurvivalMode(bot)) return { ok: true, skipped: true, reason: 'creative_mode' };
    if (this._emergencyRunning || bot.pvp?.target) return;

    const survival = evaluateSurvivalState(bot, this.config);
    if (survival.isCriticalHealth) {
      await this.handleCriticalHealth(bot, survival);
      return;
    }

    if (attacker && attacker.id && this.config.safety.allowHostileCombat) {
      if (this.logger) {
        this.logger.info(`Auto-defending against ${attacker.name} using best weapon/tool...`);
      }
      await this.registry.executeTool(
        'attack_entity',
        { entityId: attacker.id },
        { bot, memoryManager: this.memoryManager }
      );
    }
  }
}

module.exports = {
  SurvivalManager,
};
