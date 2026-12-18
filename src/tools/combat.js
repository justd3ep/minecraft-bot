'use strict';

const { checkCombatPermission, evaluateSurvivalState, HOSTILE_MOB_TYPES, FOOD_MOB_TYPES } = require('../utils/safety');
const { normalizeMinecraftName } = require('../utils/validation');
const { findBestFoodInInventory } = require('../bot/events');
const { pickupDropsNear } = require('./mining');
const { fleeThreats } = require('../survival/escape');
const { urgentThreats, RANGED_MOBS } = require('../survival/threats');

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
      async execute({ foodName }, { bot, abortSignal }) {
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
          if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Eating cancelled.' };
          let nextItem = null;
          if (foodName) {
            const norm = normalizeMinecraftName(foodName);
            nextItem = (bot.inventory?.items() || []).find((i) => normalizeMinecraftName(i.name) === norm);
          } else {
            nextItem = findBestFoodInInventory(bot);
          }
          if (!nextItem) break;
          await bot.equip(nextItem, 'hand');
          if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Eating cancelled.' };
          await bot.consume();
          eatenItems.push(nextItem.name);
          bites += 1;
          // If mock doesn't change bot.food or only 1 bite was requested via full bar (>=18), break after 1st bite
          if (bites === 1 && bot.food === beforeFood) break;
        }

        if (eatenItems.length === 0) {
          await bot.equip(item, 'hand');
          if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Eating cancelled.' };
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

        if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Combat cancelled.' };
        const explosive = urgentThreats(bot, survivalBefore).find(h => h.name === 'creeper');
        if (explosive) return { ok: false, errorCode: 'EXPLOSIVE_THREAT', error: 'Evade the nearby creeper before melee combat.' };
        bot.pvp.forceStop();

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
            const alive = bot.entities?.[target.id] && bot.entities[target.id].isValid !== false;
            finish({
              ok: !alive,
              ...(alive ? { errorCode: 'COMBAT_INTERRUPTED', error: 'Combat stopped while the target was still present.' } : {}),
              target: target.username || target.name || 'entity',
              weaponUsed: gear.equippedWeapon || 'hand',
              outcome: alive ? 'stopped' : 'target_gone',
              healthRemaining: bot.health,
            });
          };

          const onAbort = () => {
            finish({ ok: false, errorCode: 'CANCELLED', error: 'Combat cancelled.' });
            bot.pvp.forceStop();
          };

          const guardTimer = setInterval(() => {
            const s = evaluateSurvivalState(bot, config);
            const creeperNearby = urgentThreats(bot, s).some(h => h.name === 'creeper');
            if (!isFoodMob && (s.isLowHealth || creeperNearby)) {
              finish({
                ok: false,
                errorCode: creeperNearby ? 'EXPLOSIVE_THREAT' : 'RETREATED_LOW_HEALTH',
                error: `Aborted combat for low health or a nearby creeper (${s.health}/20).`,
              });
              bot.pvp.forceStop();
              return;
            }
            if (gear.equippedShield && RANGED_MOBS.has(targetName) && bot.entity.position.distanceTo(target.position) > 3.5) {
              Promise.resolve(bot.lookAt?.(target.position.offset(0, 1.4, 0), true)).catch(() => {});
              bot.activateItem?.(true);
            }
          }, 150);

          const timeoutTimer = setTimeout(() => {
            finish({
              ok: false, errorCode: 'COMBAT_TIMEOUT', error: 'Target was not verified defeated before the combat deadline.',
              target: target.username || target.name || 'entity',
              weaponUsed: gear.equippedWeapon || 'hand',
              outcome: 'combat_timeout',
              healthRemaining: bot.health,
            });
            bot.pvp.forceStop();
          }, 25000);

          if (abortSignal) {
            abortSignal.addEventListener('abort', onAbort, { once: true });
          }

          bot.on('stoppedAttacking', onStopped);
          Promise.resolve(bot.pvp.attack(target)).then(() => {
            if (settled || abortSignal?.aborted) bot.pvp.forceStop();
          }).catch(err => {
            finish({ ok: false, errorCode: 'COMBAT_FAILED', error: err.message });
            bot.pvp.forceStop();
          });
        });

        if (attackOutcome.ok && isFoodMob) {
          await pickupDropsNear(bot, target.position || bot.entity.position, 6);
        }
        bot.deactivateItem?.();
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
        let attackTimedOut = false;

        for (let i = 0; i < count; i++) {
          if (abortSignal?.aborted) break;

          const target = bot.nearestEntity((e) => {
            if (!e || e === bot.entity || !e.position) return false;
            if (bot.entity.position.distanceTo(e.position) > maxDistance) return false;
            const eName = normalizeMinecraftName(e.name || '');
            if (!FOOD_MOB_TYPES.has(eName) || !checkCombatPermission(e, config, { forFood: true }).allowed) return false;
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
              attackTimedOut = true;
              bot.pvp.forceStop();
              done();
            }, 15000);
            if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });
            bot.on('stoppedAttacking', done);
            bot.pvp.attack(target);
          });

          if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Food hunting cancelled.', hunted };
          await pickupDropsNear(bot, target.position || mobPos, 6, abortSignal);
          // stoppedAttacking also fires for timeouts/unreachable targets. It is
          // not evidence of a kill or food collected.
          if (!attackTimedOut && (!bot.entities?.[target.id] || target.isValid === false || target.health === 0)) hunted.push(mobLabel);
          if (attackTimedOut) break;
        }

        if (hunted.length === 0) {
          return {
            ok: false,
            errorCode: attackTimedOut ? 'FOOD_HUNT_TIMEOUT' : 'NO_FOOD_MOBS_FOUND',
            error: attackTimedOut ? 'Food hunt timed out without a verified kill.' : `No verified food animal kill within ${maxDistance} blocks.`,
          };
        }

        let ateItem = null;
        if (!abortSignal?.aborted && eatAfter && bot.food < 20) {
          const foodItem = findBestFoodInInventory(bot);
          if (foodItem) {
            try {
              await bot.equip(foodItem, 'hand');
              if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Food hunting cancelled.', hunted };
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
      async execute({ distance = 24, preferBase = true }, { bot, abortSignal }) {
        return fleeThreats(bot, config, memoryManager, { distance, preferBase }, abortSignal);
      },
    },
  ];
}

module.exports = {
  createCombatTools,
  equipBestWeaponAndShield,
};
