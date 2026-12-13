'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { checkCombatPermission, evaluateSurvivalState, HOSTILE_MOB_TYPES } = require('../utils/safety');
const { normalizeMinecraftName } = require('../utils/validation');
const { findBestFoodInInventory } = require('../bot/events');
const { stopPathfinder } = require('../bot/plugins');

const WEAPON_PRIORITY = [
  'netherite_sword',
  'diamond_sword',
  'iron_sword',
  'stone_sword',
  'wooden_sword',
  'netherite_axe',
  'diamond_axe',
  'iron_axe',
  'stone_axe',
  'wooden_axe',
];

async function equipBestWeaponAndShield(bot) {
  const items = bot.inventory?.items() || [];
  let equippedWeapon = null;

  for (const name of WEAPON_PRIORITY) {
    const found = items.find((i) => normalizeMinecraftName(i.name) === name);
    if (found) {
      await bot.equip(found, 'hand');
      equippedWeapon = found.name;
      break;
    }
  }

  let equippedShield = false;
  const shield = items.find((i) => normalizeMinecraftName(i.name) === 'shield');
  if (shield) {
    try {
      await bot.equip(shield, 'off-hand');
      equippedShield = true;
    } catch (_err) {
      // Off-hand equip optional
    }
  }

  return { equippedWeapon, equippedShield };
}

function createCombatTools({ config, memoryManager }) {
  return [
    {
      name: 'equip_weapon',
      category: 'combat',
      description: 'Equip the strongest melee weapon in hand and shield in off-hand if available.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(_args, { bot }) {
        const gear = await equipBestWeaponAndShield(bot);
        if (!gear.equippedWeapon && !gear.equippedShield) {
          return {
            ok: false,
            errorCode: 'NO_WEAPON_AVAILABLE',
            error: 'No sword, axe, or shield found in inventory.',
          };
        }
        return { ok: true, ...gear };
      },
    },
    {
      name: 'eat_food',
      category: 'combat',
      description: 'Eat the best edible food from inventory to restore hunger and health regeneration.',
      parameters: {
        type: 'object',
        properties: {
          foodName: { type: 'string', description: 'Optional specific food item name.' },
        },
        additionalProperties: false,
      },
      async execute({ foodName }, { bot }) {
        let item = null;
        if (foodName) {
          const norm = normalizeMinecraftName(foodName);
          item = (bot.inventory?.items() || []).find((i) => normalizeMinecraftName(i.name) === norm);
        } else {
          item = findBestFoodInInventory(bot);
        }

        if (!item) {
          return {
            ok: false,
            errorCode: 'NO_FOOD_IN_INVENTORY',
            error: foodName ? `Food "${foodName}" not found in inventory.` : 'No safe edible food in inventory.',
          };
        }

        const beforeFood = bot.food;
        await bot.equip(item, 'hand');
        await bot.consume();
        return {
          ok: true,
          ate: item.name,
          foodBefore: beforeFood,
          foodAfter: bot.food,
          health: bot.health,
        };
      },
    },
    {
      name: 'attack_entity',
      category: 'combat',
      description: 'Engage a hostile mob (or explicitly authorized entity) using mineflayer-pvp with automatic low-health abort.',
      parameters: {
        type: 'object',
        properties: {
          entityId: { type: 'integer', description: 'Specific entity ID if known.' },
          entityName: { type: 'string', description: 'Entity type or player name (e.g. zombie, skeleton).' },
          explicitlyAuthorized: {
            type: 'boolean',
            default: false,
            description: 'Must be true for PvP or passive mobs when authorized.',
          },
        },
        additionalProperties: false,
      },
      async execute({ entityId, entityName, explicitlyAuthorized = false }, { bot, abortSignal }) {
        const survivalBefore = evaluateSurvivalState(bot, config);
        if (survivalBefore.isCriticalHealth) {
          return {
            ok: false,
            errorCode: 'CRITICAL_HEALTH',
            error: `Health is critical (${survivalBefore.health}/20). Flee or eat before fighting.`,
          };
        }

        let target = null;
        if (entityId !== undefined) {
          target = bot.entities?.[entityId] || null;
        } else {
          const normName = entityName ? normalizeMinecraftName(entityName) : null;
          target = bot.nearestEntity((e) => {
            if (!e || e === bot.entity || !e.position) return false;
            if (bot.entity.position.distanceTo(e.position) > 24) return false;
            const eName = normalizeMinecraftName(e.username || e.name || '');
            if (normName) return eName === normName;
            return e.type === 'hostile' || HOSTILE_MOB_TYPES.has(eName);
          });
        }

        if (!target) {
          return {
            ok: false,
            errorCode: 'ENTITY_NOT_FOUND',
            error: `No target entity "${entityName || entityId || 'hostile'}" within 24 blocks.`,
          };
        }

        const perm = checkCombatPermission(target, config, { explicitlyAuthorized });
        if (!perm.allowed) {
          return { ok: false, errorCode: 'COMBAT_NOT_PERMITTED', error: perm.reason };
        }

        await equipBestWeaponAndShield(bot);

        return new Promise((resolve) => {
          let settled = false;
          const finish = (payload) => {
            if (settled) return;
            settled = true;
            clearInterval(guardTimer);
            clearTimeout(timeoutTimer);
            bot.removeListener('stoppedAttacking', onStopped);
            if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
            resolve(payload);
          };

          const onStopped = () => {
            finish({
              ok: true,
              target: target.username || target.name || 'entity',
              outcome: 'stopped_or_defeated',
              healthRemaining: bot.health,
            });
          };

          const onAbort = () => {
            bot.pvp.forceStop();
            finish({ ok: false, errorCode: 'CANCELLED', error: 'Combat cancelled.' });
          };

          const guardTimer = setInterval(() => {
            const s = evaluateSurvivalState(bot, config);
            if (s.isCriticalHealth) {
              bot.pvp.forceStop();
              finish({
                ok: false,
                errorCode: 'RETREATED_LOW_HEALTH',
                error: `Aborted combat at critical health (${s.health}/20).`,
              });
            }
          }, 500);

          const timeoutTimer = setTimeout(() => {
            bot.pvp.forceStop();
            finish({
              ok: true,
              target: target.username || target.name || 'entity',
              outcome: 'combat_timeout',
              healthRemaining: bot.health,
            });
          }, 25000);

          if (abortSignal) {
            abortSignal.addEventListener('abort', onAbort, { once: true });
          }

          bot.on('stoppedAttacking', onStopped);
          bot.pvp.attack(target);
        });
      },
    },
    {
      name: 'flee',
      category: 'combat',
      description: 'Stop any combat and sprint/navigate away from nearby hostile threats or toward base.',
      parameters: {
        type: 'object',
        properties: {
          distance: { type: 'number', minimum: 8, maximum: 64, default: 24 },
          preferBase: { type: 'boolean', default: true },
        },
        additionalProperties: false,
      },
      async execute({ distance = 24, preferBase = true }, { bot }) {
        if (bot.pvp) bot.pvp.forceStop();
        stopPathfinder(bot);

        const pos = bot.entity.position;
        const survival = evaluateSurvivalState(bot, config);
        const threat = survival.nearbyHostiles[0];

        let targetVec;
        const base = preferBase && memoryManager ? memoryManager.getBaseLocation() : null;
        if (base && pos.distanceTo(new Vec3(base.x, base.y, base.z)) <= config.safety.maxNavigationDistance) {
          targetVec = new Vec3(base.x, base.y, base.z);
        } else if (threat) {
          const dx = pos.x - threat.position.x;
          const dz = pos.z - threat.position.z;
          const len = Math.max(0.1, Math.sqrt(dx * dx + dz * dz));
          targetVec = new Vec3(
            Math.round(pos.x + (dx / len) * distance),
            pos.y,
            Math.round(pos.z + (dz / len) * distance)
          );
        } else {
          targetVec = new Vec3(Math.round(pos.x + distance), pos.y, Math.round(pos.z));
        }

        try {
          bot.setControlState('sprint', true);
          await bot.pathfinder.goto(new goals.GoalNearXZ(targetVec.x, targetVec.z, 3));
        } finally {
          bot.setControlState('sprint', false);
        }

        return {
          ok: true,
          fledTo: {
            x: Math.round(bot.entity.position.x * 10) / 10,
            y: Math.round(bot.entity.position.y * 10) / 10,
            z: Math.round(bot.entity.position.z * 10) / 10,
          },
          health: bot.health,
        };
      },
    },
  ];
}

module.exports = {
  createCombatTools,
  equipBestWeaponAndShield,
};
