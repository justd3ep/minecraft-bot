'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { checkCombatPermission, evaluateSurvivalState, HOSTILE_MOB_TYPES, FOOD_MOB_TYPES } = require('../utils/safety');
const { normalizeMinecraftName } = require('../utils/validation');
const { findBestFoodInInventory } = require('../bot/events');
const { stopPathfinder } = require('../bot/plugins');
const { pickupDropsNear } = require('./mining');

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
  'trident',
  'mace',
  'netherite_pickaxe',
  'diamond_pickaxe',
  'iron_pickaxe',
  'stone_pickaxe',
  'wooden_pickaxe',
  'netherite_shovel',
  'diamond_shovel',
  'iron_shovel',
  'stone_shovel',
  'wooden_shovel',
  'netherite_hoe',
  'diamond_hoe',
  'iron_hoe',
  'stone_hoe',
  'wooden_hoe',
];

async function equipBestWeaponAndShield(bot) {
  const items = bot.inventory?.items() || [];
  let equippedWeapon = null;

  for (const name of WEAPON_PRIORITY) {
    const found = items.find((i) => normalizeMinecraftName(i.name) === name);
    if (found) {
      if (!bot.heldItem || bot.heldItem.type !== found.type || bot.heldItem.slot !== found.slot) {
        await bot.equip(found, 'hand');
      }
      equippedWeapon = found.name;
      break;
    }
  }

  const currentOffHand = bot.inventory?.slots?.[45] || null;
  const currentOffHandName = currentOffHand ? normalizeMinecraftName(currentOffHand.name) : null;
  const totemInInv = items.find((i) => normalizeMinecraftName(i.name) === 'totem_of_undying');
  const shieldInInv = items.find((i) => normalizeMinecraftName(i.name) === 'shield');
  const preferTotem = (bot.health ?? 20) <= 8;

  let equippedShield = currentOffHandName === 'shield';
  let offHand = currentOffHand ? currentOffHand.name : null;

  if (preferTotem && totemInInv && currentOffHandName !== 'totem_of_undying') {
    try {
      await bot.equip(totemInInv, 'off-hand');
      offHand = totemInInv.name;
      equippedShield = false;
    } catch (_err) {
      // Off-hand equip optional
    }
  } else if (currentOffHandName !== 'totem_of_undying' && currentOffHandName !== 'shield') {
    const offHandCandidate = shieldInInv || totemInInv;
    if (offHandCandidate) {
      try {
        await bot.equip(offHandCandidate, 'off-hand');
        offHand = offHandCandidate.name;
        equippedShield = normalizeMinecraftName(offHandCandidate.name) === 'shield';
      } catch (_err) {
        // Off-hand equip optional
      }
    }
  }

  return { equippedWeapon, equippedShield, offHand };
}

function createCombatTools({ config, memoryManager }) {
  return [
    {
      name: 'equip_weapon',
      category: 'combat',
      description: 'Equip the strongest melee weapon or crafted tool (sword, axe, pickaxe, shovel) in hand and shield or totem_of_undying in off-hand.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(_args, { bot }) {
        const gear = await equipBestWeaponAndShield(bot);
        if (!gear.equippedWeapon && !gear.equippedShield && !gear.offHand) {
          return {
            ok: false,
            errorCode: 'NO_WEAPON_AVAILABLE',
            error: 'No sword, axe, tool, shield, or totem found in inventory.',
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
        if (String(bot?.game?.gameMode || '').toLowerCase() === 'creative') {
          return {
            ok: true,
            ate: null,
            skipped: true,
            reason: 'Creative mode does not require eating.',
          };
        }
        if ((bot.food ?? 20) >= 20) {
          return {
            ok: false,
            errorCode: 'FOOD_FULL',
            error: 'Hunger bar is already full (20/20).',
          };
        }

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
        const eatenItems = [];
        let bites = 0;
        const maxBites = 4;

        while ((bot.food ?? 20) < 18 && bites < maxBites) {
          let nextItem = null;
          if (foodName) {
            const norm = normalizeMinecraftName(foodName);
            nextItem = (bot.inventory?.items() || []).find((i) => normalizeMinecraftName(i.name) === norm);
          } else {
            nextItem = findBestFoodInInventory(bot);
          }
          if (!nextItem) break;
          await bot.equip(nextItem, 'hand');
          await bot.consume();
          eatenItems.push(nextItem.name);
          bites += 1;
          // If mock doesn't change bot.food or only 1 bite was requested via full bar (>=18), break after 1st bite
          if (bites === 1 && bot.food === beforeFood) break;
        }

        if (eatenItems.length === 0) {
          await bot.equip(item, 'hand');
          await bot.consume();
          eatenItems.push(item.name);
        }

        return {
          ok: true,
          ate: eatenItems[0],
          itemsEaten: eatenItems,
          foodBefore: beforeFood,
          foodAfter: bot.food,
          health: bot.health,
        };
      },
    },
    {
      name: 'attack_entity',
      category: 'combat',
      description: 'Engage a hostile mob, food mob (e.g. sheep, cow, pig, goat when hunting for food), or explicitly authorized entity using weapons or crafted tools.',
      parameters: {
        type: 'object',
        properties: {
          entityId: { type: 'integer', description: 'Specific entity ID if known.' },
          entityName: { type: 'string', description: 'Entity type or player name (e.g. zombie, skeleton, sheep, cow, goat).' },
          forFood: {
            type: 'boolean',
            default: false,
            description: 'Set true when hunting food animals like sheep, cow, pig, chicken, rabbit, or goat.',
          },
          explicitlyAuthorized: {
            type: 'boolean',
            default: false,
            description: 'Must be true for PvP or non-food passive mobs when authorized.',
          },
        },
        additionalProperties: false,
      },
      async execute({ entityId, entityName, forFood = false, explicitlyAuthorized = false }, { bot, abortSignal }) {
        const survivalBefore = evaluateSurvivalState(bot, config);

        let target = null;
        if (entityId !== undefined) {
          target = bot.entities?.[entityId] || null;
        } else {
          const normName = entityName ? normalizeMinecraftName(entityName) : null;
          target = bot.nearestEntity((e) => {
            if (!e || e === bot.entity || !e.position) return false;
            if (bot.entity.position.distanceTo(e.position) > 32) return false;
            const eName = normalizeMinecraftName(e.username || e.name || '');
            if (normName) return eName === normName;
            if (forFood) return FOOD_MOB_TYPES.has(eName);
            return e.type === 'hostile' || HOSTILE_MOB_TYPES.has(eName);
          });
        }

        if (!target) {
          return {
            ok: false,
            errorCode: 'ENTITY_NOT_FOUND',
            error: `No target entity "${entityName || entityId || (forFood ? 'food_mob' : 'hostile')}" within 32 blocks.`,
          };
        }

        const targetName = normalizeMinecraftName(target.username || target.name || '');
        const isFoodMob = FOOD_MOB_TYPES.has(targetName);
        if (survivalBefore.isCriticalHealth && !isFoodMob) {
          return {
            ok: false,
            errorCode: 'CRITICAL_HEALTH',
            error: `Health is critical (${survivalBefore.health}/20). Flee or eat before fighting hostiles.`,
          };
        }

        const perm = checkCombatPermission(target, config, {
          explicitlyAuthorized,
          forFood: forFood || (isFoodMob && survivalBefore.isLowFood),
        });
        if (!perm.allowed) {
          return { ok: false, errorCode: 'COMBAT_NOT_PERMITTED', error: perm.reason };
        }

        const gear = await equipBestWeaponAndShield(bot);

        const attackOutcome = await new Promise((resolve) => {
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
              weaponUsed: gear.equippedWeapon || 'hand',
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
            if (s.isCriticalHealth && !isFoodMob) {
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
              weaponUsed: gear.equippedWeapon || 'hand',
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

        if (attackOutcome.ok && isFoodMob) {
          await pickupDropsNear(bot, target.position || bot.entity.position, 6);
        }
        return attackOutcome;
      },
    },
    {
      name: 'hunt_food',
      category: 'combat',
      description: 'Hunt nearby food mobs (sheep, cow, pig, chicken, rabbit, goat) using equipped weapons or crafted tools, collect dropped meat, and eat to restore hunger and health.',
      parameters: {
        type: 'object',
        properties: {
          mobType: {
            type: 'string',
            description: 'Optional preferred animal (e.g. sheep, cow, pig, chicken, goat).',
          },
          count: {
            type: 'integer',
            minimum: 1,
            maximum: 5,
            default: 1,
          },
          maxDistance: {
            type: 'number',
            minimum: 6,
            maximum: 64,
            default: 36,
          },
          eatAfter: {
            type: 'boolean',
            default: true,
          },
        },
        additionalProperties: false,
      },
      async execute({ mobType, count = 1, maxDistance = 36, eatAfter = true }, { bot, abortSignal }) {
        if (config.safety.allowFoodHunting === false) {
          return {
            ok: false,
            errorCode: 'HUNTING_DISABLED',
            error: 'Passive food hunting is disabled (ALLOW_FOOD_HUNTING=false).',
          };
        }

        const preferred = mobType ? normalizeMinecraftName(mobType) : null;
        const gear = await equipBestWeaponAndShield(bot);
        const hunted = [];

        for (let i = 0; i < count; i++) {
          if (abortSignal?.aborted) break;

          const target = bot.nearestEntity((e) => {
            if (!e || e === bot.entity || !e.position) return false;
            if (bot.entity.position.distanceTo(e.position) > maxDistance) return false;
            const eName = normalizeMinecraftName(e.name || '');
            if (preferred) return eName === preferred;
            return FOOD_MOB_TYPES.has(eName);
          });

          if (!target) break;

          const mobPos = target.position.clone();
          const mobLabel = target.name || 'animal';

          await new Promise((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              bot.removeListener('stoppedAttacking', done);
              if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
              resolve();
            };
            const onAbort = () => {
              bot.pvp.forceStop();
              done();
            };
            const timer = setTimeout(() => {
              bot.pvp.forceStop();
              done();
            }, 15000);
            if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });
            bot.on('stoppedAttacking', done);
            bot.pvp.attack(target);
          });

          await pickupDropsNear(bot, target.position || mobPos, 6);
          hunted.push(mobLabel);
        }

        if (hunted.length === 0) {
          return {
            ok: false,
            errorCode: 'NO_FOOD_MOBS_FOUND',
            error: `No ${preferred || 'food animals (sheep, cow, pig, chicken, rabbit, goat)'} found within ${maxDistance} blocks.`,
          };
        }

        let ateItem = null;
        if (eatAfter && bot.food < 20) {
          const foodItem = findBestFoodInInventory(bot);
          if (foodItem) {
            try {
              await bot.equip(foodItem, 'hand');
              await bot.consume();
              ateItem = foodItem.name;
            } catch (_err) {
              // Eat attempt interrupted
            }
          }
        }

        return {
          ok: true,
          hunted,
          weaponUsed: gear.equippedWeapon || 'hand',
          ate: ateItem,
          foodAfter: bot.food,
          healthAfter: bot.health,
        };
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

        let timer = null;
        try {
          bot.setControlState('sprint', true);
          await Promise.race([
            bot.pathfinder.goto(new goals.GoalNearXZ(targetVec.x, targetVec.z, 3)),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('Flee path timed out')), 8000);
            }),
          ]);
        } catch (_err) {
          stopPathfinder(bot);
        } finally {
          if (timer) clearTimeout(timer);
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
