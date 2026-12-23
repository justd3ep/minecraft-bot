'use strict';

const { checkCombatPermission, evaluateSurvivalState, HOSTILE_MOB_TYPES, FOOD_MOB_TYPES } = require('../utils/safety');
const { normalizeMinecraftName } = require('../utils/validation');
const { findBestFoodInInventory } = require('../bot/events');
const { pickupDropsNear } = require('./mining');
const { fleeThreats } = require('../survival/escape');
const { urgentThreats, RANGED_MOBS, visibleThreat } = require('../survival/threats');
const { FOOD_DROPS, FoodApproachGoal, canHuntFoodAnimal, findFoodAnimal } = require('../survival/food-hunting');
const { rememberNavigationFailure } = require('../bot/navigation-failures');
const { goals } = require('mineflayer-pathfinder');
const { navigateMiningGoal } = require('./mining-navigation');

const WEAPON_PRIORITY = [
  'netherite_sword',
  'diamond_sword',
  'iron_sword',
  'copper_sword',
  'stone_sword',
  'wooden_sword',
  'netherite_axe',
  'diamond_axe',
  'iron_axe',
  'copper_axe',
  'stone_axe',
  'wooden_axe',
  'trident',
  'mace',
  'netherite_pickaxe',
  'diamond_pickaxe',
  'iron_pickaxe',
  'copper_pickaxe',
  'stone_pickaxe',
  'wooden_pickaxe',
  'netherite_shovel',
  'diamond_shovel',
  'iron_shovel',
  'copper_shovel',
  'stone_shovel',
  'wooden_shovel',
  'netherite_hoe',
  'diamond_hoe',
  'iron_hoe',
  'copper_hoe',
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

function meatCount(bot, raw) {
  return bot.inventory.items().reduce((n, item) => n + (item.name === raw || item.name === `cooked_${raw}` ? item.count : 0), 0);
}

async function collectHuntMeat(bot, position, raw, before, signal, danger) {
  const deadline = Date.now() + 3500;
  const attempted = new Set();
  // The death animation and the item spawn / inventory packets can arrive on different ticks.
  while (!signal?.aborted && !danger() && Date.now() < deadline && meatCount(bot, raw) <= before) {
    const drop = Object.values(bot.entities || {}).filter(e => {
      if (!e?.position || attempted.has(e.id) || e.isValid === false || e.position.distanceTo(position) > 6) return false;
      const item = e.getDroppedItem?.()?.name;
      return item === raw || item === `cooked_${raw}`;
    }).sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];
    if (drop && bot.entity.position.distanceTo(drop.position) > 0.9) {
      attempted.add(drop.id);
      const p = drop.position.floored();
      try {
        await navigateMiningGoal(bot, new goals.GoalBlock(p.x, p.y, p.z), signal, { maxMs: Math.min(2000, deadline - Date.now()) });
      } catch { /* Other nearby meat may still be collected. */ }
    } else await new Promise(resolve => setTimeout(resolve, 100));
  }
  return Math.max(0, meatCount(bot, raw) - before);
}

function createCombatTools({ config, memoryManager }) {
  const tools = [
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
          allowRaw: { type: 'boolean', description: 'Allow eating raw meat (beef, porkchop, mutton, chicken, rabbit, fish). Defaults to true only when food <= 8 or health <= 8.' },
        },
        additionalProperties: false,
      },
      async execute({ foodName, allowRaw }, { bot, abortSignal }) {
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

        const rawAllowed = typeof allowRaw === 'boolean'
          ? allowRaw
          : Boolean(foodName) || (bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8;
        let item = null;
        if (foodName) {
          const norm = normalizeMinecraftName(foodName);
          item = (bot.inventory?.items() || []).find((i) => normalizeMinecraftName(i.name) === norm);
        } else {
          item = findBestFoodInInventory(bot, { allowRaw: rawAllowed });
        }

        if (!item) {
          if (!foodName && !rawAllowed && findBestFoodInInventory(bot, { allowRaw: true })) {
            return {
              ok: false,
              errorCode: 'RAW_FOOD_ONLY',
              error: 'Only raw meat is in inventory. Cook it in a furnace first, or pass allowRaw=true if urgent.',
            };
          }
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

        const consumeOnce = async (targetItem) => {
          for (let attempt = 0; attempt < 2; attempt++) {
            await bot.equip(targetItem, 'hand');
            if (abortSignal?.aborted) return false;
            try {
              await bot.consume();
              return true;
            } catch (err) {
              bot.deactivateItem?.();
              if (attempt === 0 && /Promise timed out/i.test(err?.message || '') && !abortSignal?.aborted && (bot.food ?? 20) < 18) {
                await new Promise(resolve => setTimeout(resolve, 150));
                if (abortSignal?.aborted) return false;
                continue;
              }
              throw err;
            }
          }
          return false;
        };

        while ((bot.food ?? 20) < 18 && bites < maxBites) {
          if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Eating cancelled.' };
          let nextItem = null;
          if (foodName) {
            const norm = normalizeMinecraftName(foodName);
            nextItem = (bot.inventory?.items() || []).find((i) => normalizeMinecraftName(i.name) === norm);
          } else {
            nextItem = findBestFoodInInventory(bot, { allowRaw: rawAllowed });
          }
          if (!nextItem) break;
          if (!(await consumeOnce(nextItem))) {
            return { ok: false, errorCode: 'CANCELLED', error: 'Eating cancelled.' };
          }
          eatenItems.push(nextItem.name);
          bites += 1;
          // If mock doesn't change bot.food or only 1 bite was requested via full bar (>=18), break after 1st bite
          if (bites === 1 && bot.food === beforeFood) break;
        }

        if (eatenItems.length === 0) {
          if (!(await consumeOnce(item))) {
            return { ok: false, errorCode: 'CANCELLED', error: 'Eating cancelled.' };
          }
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
      description: 'Engage a hostile mob, a free-roaming food animal, or an explicitly authorized entity using weapons or crafted tools.',
      parameters: {
        type: 'object',
        properties: {
          entityId: { type: 'integer', description: 'Specific entity ID if known.' },
          entityName: { type: 'string', description: 'Entity type or player name (e.g. zombie, skeleton, sheep, cow, goat).' },
          forFood: {
            type: 'boolean',
            default: false,
            description: 'Set true when hunting free-roaming food animals like sheep, cow, pig, chicken or rabbit.',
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
            if (normName && eName !== normName) return false;
            if (forFood || (normName && FOOD_MOB_TYPES.has(eName) && survivalBefore.isLowFood && !explicitlyAuthorized)) {
              return canHuntFoodAnimal(bot, e, memoryManager);
            }
            if (normName) return true;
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
        if (isFoodMob && (!explicitlyAuthorized || forFood)) {
          if (!canHuntFoodAnimal(bot, target, memoryManager)) {
            return { ok: false, errorCode: 'PROTECTED_ANIMAL', error: 'Food hunts require a free-roaming animal on open ground.' };
          }
          const result = await huntFood.execute({ entityId: target.id, maxDistance: 32 }, { bot, abortSignal });
          return { ...result, target: targetName, outcome: result.hunted?.length ? 'killed' : 'stopped', healthRemaining: bot.health };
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

          let approachDistance = bot.entity.position.distanceTo(target.position);
          let lastApproach = Date.now();
          const guardTimer = setInterval(() => {
            const s = evaluateSurvivalState(bot, config);
            const creeperNearby = urgentThreats(bot, s).some(h => h.name === 'creeper');
            if (settled) return;
            if (!isFoodMob && (s.isLowHealth || creeperNearby)) {
              finish({
                ok: false,
                errorCode: creeperNearby ? 'EXPLOSIVE_THREAT' : 'RETREATED_LOW_HEALTH',
                error: `Aborted combat for low health or a nearby creeper (${s.health}/20).`,
              });
              bot.pvp.forceStop();
              return;
            }
            const distance = bot.entity.position.distanceTo(target.position);
            if (!isFoodMob && distance > 4 && bot.entities?.[target.id]) {
              if (distance < approachDistance - 0.35) {
                approachDistance = distance;
                lastApproach = Date.now();
              } else if (Date.now() - lastApproach >= 2600) {
                finish({ ok: false, errorCode: 'COMBAT_PATH_STALLED', error: 'Could not close the distance to the hostile. Disengaging.' });
                bot.pvp.forceStop();
                return;
              }
            } else {
              approachDistance = distance;
              lastApproach = Date.now();
            }
            if (gear.equippedShield && RANGED_MOBS.has(targetName) && distance > 3.5) {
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
          Promise.resolve().then(() => settled ? undefined : bot.pvp.attack(target)).then(() => {
            if ((settled || abortSignal?.aborted) && bot.pvp.target === target) bot.pvp.forceStop();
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
      description: 'Hunt free-roaming food animals on land (cow, mooshroom, pig, sheep, chicken or rabbit), then collect the meat. Leaves penned and named animals alone. Set eatAfter=false to cook the meat first.',
      parameters: {
        type: 'object',
        properties: {
          mobType: {
            type: 'string',
            description: 'Optional food animal type (e.g. sheep, cow, pig, chicken).',
          },
          entityId: { type: 'integer', description: 'Optional specific live animal to hunt. The same pen and safety checks apply.' },
          count: {
            type: 'integer',
            minimum: 1,
            maximum: 5,
            default: 1,
          },
          maxDistance: {
            type: 'number',
            minimum: 6,
            maximum: 256,
            default: 36,
          },
          eatAfter: {
            type: 'boolean',
            default: false,
          },
        },
        additionalProperties: false,
      },
      async execute({ mobType, entityId, count = 1, maxDistance = 36, eatAfter = false }, { bot, abortSignal }) {
        if (config.safety.allowFoodHunting === false) {
          return {
            ok: false,
            errorCode: 'HUNTING_DISABLED',
            error: 'Passive food hunting is disabled (ALLOW_FOOD_HUNTING=false).',
          };
        }
        const threats = urgentThreats(bot, evaluateSurvivalState(bot, config));
        if (threats.length) return { ok: false, errorCode: 'FOOD_HUNT_INTERRUPTED', error: `Hunt deferred while a ${threats[0].name} is nearby.` };

        const preferred = mobType ? normalizeMinecraftName(mobType) : null;
        if (bot.pvp.target) return { ok: false, errorCode: 'FOOD_HUNT_INTERRUPTED', error: 'Another combat target is active.' };
        const gear = await equipBestWeaponAndShield(bot);
        const hunted = [];
        let meatCollected = 0;
        let mealsWithPickup = 0;
        const attempted = new Set();
        let attackTimedOut = false;
        let huntBlocked = false;
        let pathStalled = false;
        const diagnostics = {};

        // The PvP plugin installs its own movements when starting an attack.
        const originalPvp = bot.pvp.movements;
        const originalPath = bot.pathfinder?.movements;
        const originalView = bot.pvp.viewDistance;
        const huntView = Math.max(originalView ?? 0, maxDistance);
        bot.pvp.viewDistance = huntView;
        const movements = originalPvp && Object.assign(Object.create(originalPvp), {
          canDig: false, canOpenDoors: false, allow1by1towers: false, scafoldingBlocks: [], allowParkour: true, allowFreeMotion: false, maxDropDown: 2,
        });
        if (movements) bot.pvp.movements = movements;

        try {
          for (let i = 0; i < count; i++) {
            if (abortSignal?.aborted) break;

            const target = findFoodAnimal(bot, { maxDistance, mobType: preferred, entityId, memoryManager, diagnostics,
              shouldTry: e => !attempted.has(e.id) && checkCombatPermission(e, config, { forFood: true }).allowed });

            if (!target) break;
            attempted.add(target.id);

            const mobPos = target.position.clone();
            const mobLabel = target.name || 'animal';
            const raw = FOOD_DROPS[normalizeMinecraftName(mobLabel)];
            const before = meatCount(bot, raw);
            const danger = () => urgentThreats(bot, evaluateSurvivalState(bot, config)).length > 0;
            let killed = false;

            await new Promise((resolve) => {
              let settled = false;
              const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                clearInterval(guard);
                bot.removeListener('stoppedAttacking', onStopped);
                bot.removeListener('startedAttacking', onStarted);
                bot.removeListener('entityMoved', onMoved);
                bot.removeListener('entityDead', onDeath);
                bot.removeListener('entityGone', onGone);
                if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
                resolve();
              };
              const onAbort = () => {
                done();
                bot.pvp.forceStop();
              };
              const onStarted = () => {
                if (bot.pvp.target !== target) return;
                bot.pathfinder.setGoal(new FoodApproachGoal(bot, target), true);
              };
              const onStopped = () => {
                if (bot.pvp.target !== target) done();
              };
              let checkedPosition = target.position.floored().toString();
              let bestDistance = bot.entity.position.distanceTo(target.position);
              let lastHealth = target.health;
              let lastApproach = Date.now();
              let lastGuardCheck = 0;
              const onDeath = entity => {
                if (entity.id !== target.id) return;
                killed = true;
                onAbort();
              };
              const onGone = entity => {
                if (entity.id !== target.id || killed) return;
                onAbort();
              };
              const checkTarget = (forceSafetyCheck = false) => {
                if (target.health === 0) return onDeath(target);
                if (killed) return;
                if (!bot.entities?.[target.id] || target.isValid === false) return onAbort();
                const now = Date.now();
                const distance = bot.entity.position.distanceTo(target.position);
                const dealtDamage = typeof target.health === 'number' && typeof lastHealth === 'number' && target.health < lastHealth;
                if (dealtDamage) lastHealth = target.health;
                if ((distance <= (bot.pvp.attackRange ?? 3.2) && visibleThreat(bot, target)) || dealtDamage || distance < bestDistance - 0.5) {
                  bestDistance = Math.min(bestDistance, distance);
                  lastApproach = now;
                } else if (now - lastApproach >= 6500) {
                  pathStalled = true;
                  onAbort();
                  return;
                }
                if (!forceSafetyCheck && now - lastGuardCheck < 1500) return;
                lastGuardCheck = now;
                if (canHuntFoodAnimal(bot, target, memoryManager) &&
                    !danger()) return;
                huntBlocked = true;
                onAbort();
              };
              const onMoved = entity => {
                if (entity.id !== target.id) return;
                const position = entity.position.floored().toString();
                if (position === checkedPosition) return;
                checkedPosition = position;
                checkTarget(true);
              };
              const guard = setInterval(() => checkTarget(false), 500);
              const timer = setTimeout(() => {
                attackTimedOut = true;
                onAbort();
              }, Math.max(15000, 5000 + mobPos.distanceTo(bot.entity.position) * 350));
              if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });
              bot.on('stoppedAttacking', onStopped);
              bot.on('startedAttacking', onStarted);
              bot.on('entityMoved', onMoved);
              bot.on('entityDead', onDeath);
              bot.on('entityGone', onGone);
              checkTarget(true);
              if (!settled) Promise.resolve().then(() => {
                if (settled || abortSignal?.aborted) return onAbort();
                return bot.pvp.attack(target);
              }).then(() => {
                if (settled && bot.pvp.target === target) bot.pvp.forceStop();
              }).catch(onAbort);
            });

            if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Food hunting cancelled.', hunted };
            if (killed || target.health === 0) {
              hunted.push(mobLabel);
              const gain = await collectHuntMeat(bot, target.position || mobPos, raw, before, abortSignal, danger);
              meatCollected += gain;
              if (gain > 0) mealsWithPickup++;
            } else if ((pathStalled || attackTimedOut) && !abortSignal?.aborted) {
              rememberNavigationFailure(bot, 'animal', target.position || mobPos, pathStalled ? 'FOOD_PATH_STALLED' : 'FOOD_HUNT_TIMEOUT');
            }
            if (attackTimedOut || huntBlocked) break;
          }
        } finally {
          if (bot.pvp.viewDistance === huntView) bot.pvp.viewDistance = originalView;
          if (movements && bot.pvp.movements === movements) bot.pvp.movements = originalPvp;
          if (movements && bot.pathfinder?.movements === movements && originalPath) bot.pathfinder.setMovements?.(originalPath);
        }

        if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Food hunting cancelled.', hunted, meatCollected };
        if (hunted.length && !meatCollected) return { ok: false, errorCode: 'HUNT_MEAT_NOT_COLLECTED',
          error: 'Animal killed, but no matching meat reached inventory.', hunted, meatCollected };
        if (hunted.length === 0) {
          const noTarget = diagnostics.seen
            ? `Detected ${diagnostics.seen} candidate food animals, but none were eligible (${Object.keys(diagnostics.rejected || {}).join(', ')}).`
            : `No eligible free-roaming food animal within ${maxDistance} loaded blocks.`;
          return {
            ok: false,
            errorCode: attackTimedOut ? 'FOOD_HUNT_TIMEOUT' : huntBlocked ? 'FOOD_HUNT_INTERRUPTED' : pathStalled ? 'FOOD_PATH_STALLED' : attempted.size ? 'FOOD_HUNT_UNVERIFIED' : 'NO_FOOD_MOBS_FOUND',
            error: attackTimedOut ? 'Food hunt timed out without a verified kill.' : huntBlocked
              ? 'Hunt stopped because the animal entered a protected area or a hostile approached.'
              : pathStalled ? 'Could not reach the animal. Try another free-roaming target.'
              : attempted.size ? 'The hunt ended without verifying a kill.' : noTarget,
            ...(!attempted.size && diagnostics.seen ? { animalScan: diagnostics } : {}),
          };
        }

        let ateItem = null;
        if (!abortSignal?.aborted && eatAfter && bot.food < 20) {
          const foodItem = findBestFoodInInventory(bot, { allowRaw: bot.food <= 8 || bot.health <= 8 });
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
          meatCollected,
          ...(mealsWithPickup < count ? { partial: true } : {}),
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
      description: 'Escape nearby hostiles on checked ground or via short cave footholds. If escape is blocked, take cover or defend rather than repeating the same flee call.',
      parameters: {
        type: 'object',
        properties: {
          distance: { type: 'number', minimum: 8, maximum: 64, default: 24 },
          preferBase: { type: 'boolean', default: true },
          attackerId: { type: 'integer', description: 'Known hostile attacker id, including an aggressive neutral mob.' },
        },
        additionalProperties: false,
      },
      async execute(args, { bot, abortSignal }) {
        return fleeThreats(bot, config, memoryManager, args, abortSignal);
      },
    },
  ];
  const huntFood = tools.find(tool => tool.name === 'hunt_food');
  return tools;
}

module.exports = {
  createCombatTools,
  equipBestWeaponAndShield,
};
