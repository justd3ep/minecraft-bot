'use strict';

const { evaluateSurvivalState, HOSTILE_MOB_TYPES } = require('../utils/safety');
const { normalizeMinecraftName } = require('../utils/validation');
const { capabilities } = require('./creative');
const { attachPlayerTracking } = require('./player-tracker');
const { RANGED_MOBS, urgentThreats } = require('../survival/threats');

/**
 * Attach event-driven Mineflayer observers without sending raw tick spam to the LLM.
 */
function attachBotEvents(bot, { config, logger, memoryManager, emitter }) {
  attachPlayerTracking(bot);
  let lastSurvivalCheck = 0;
  let lastStatusBroadcast = 0;
  let lastDamageEvent = -Infinity;
  let previousHealth = bot.health;
  let survivalActionRunning = false;

  const reportHurt = source => {
    const now = Date.now();
    if (!bot.entity?.position || (bot.health ?? 20) <= 0 || now - lastDamageEvent < 125) return;
    lastDamageEvent = now;
    const nearestThreat = source || bot.nearestEntity?.(entity => {
      if (!entity || entity === bot.entity || !entity.position) return false;
      const distance = bot.entity.position.distanceTo(entity.position);
      const name = normalizeMinecraftName(entity.name || '');
      if (RANGED_MOBS.has(name)) return distance <= 24;
      if (name === 'enderman') return distance <= 4.5;
      return distance <= 6.5 && (entity.type === 'hostile' || HOSTILE_MOB_TYPES.has(name));
    });
    emitter.emit('bot_hurt', {
      health: bot.health,
      attacker: nearestThreat ? { id: nearestThreat.id, name: nearestThreat.name, type: nearestThreat.type } : null,
    });
  };

  // Periodic throttled telemetry + local reflex survival checks (NOT sent to LLM every tick)
  bot.on('physicsTick', async () => {
    const now = Date.now();
    if (!bot.entity) return;

    if (now - lastStatusBroadcast >= 2000) {
      lastStatusBroadcast = now;
      emitter.emit('telemetry', buildTelemetrySnapshot(bot, config));
    }

    if (now - lastSurvivalCheck < 1500 || survivalActionRunning) {
      return;
    }
    lastSurvivalCheck = now;

    const survival = evaluateSurvivalState(bot, config);

    // Local auto-eat reflex (fast, zero LLM cost); avoid interrupting active digging unless food <= 6
    const busyDigging = Boolean(bot.targetDigBlock) && (bot.food ?? 20) > 6;
    if (config.safety.autoEatEnabled && survival.isLowFood && !bot.pvp?.target && !busyDigging && !bot._survivalRoutineActive && !urgentThreats(bot, survival).length) {
      const edible = findBestFoodInInventory(bot, { allowRaw: (bot.food ?? 20) <= 8 || (bot.health ?? 20) <= 8 });
      if (edible) {
        survivalActionRunning = true;
        bot._autoEating = true;
        const learningId = `auto_eat_${Date.now()}`;
        emitter.emit('reflex_action', { phase: 'start', id: learningId, tool: 'auto_eat', args: { itemName: edible.name } });
        let learningResult = { ok: false, errorCode: 'EAT_INTERRUPTED' };
        try {
          await bot.equip(edible, 'hand');
          await bot.consume();
          learningResult = { ok: true, ate: edible.name };
          logger.debug(`Auto-ate ${edible.name} (food=${bot.food})`);
        } catch (_err) {
          // Ignore interrupted eat attempt
        } finally {
          survivalActionRunning = false;
          bot._autoEating = false;
          emitter.emit('reflex_action', { phase: 'finish', id: learningId, result: learningResult });
        }
      }
    }

    // Critical health warning event for planner / recovery
    if (survival.shouldRetreat) {
      emitter.emit('survival_emergency', survival);
    }
  });

  bot.on('health', () => {
    const tookDamage = Number.isFinite(previousHealth) && bot.health < previousHealth;
    previousHealth = bot.health;
    if (tookDamage) reportHurt();
    const survival = evaluateSurvivalState(bot, config);
    emitter.emit('health_update', survival);
    emitter.emit('telemetry', buildTelemetrySnapshot(bot, config));

    if (survival.isCriticalHealth) {
      logger.warn(`CRITICAL HEALTH (${bot.health}/20, food=${bot.food}/20)!`);
      emitter.emit('survival_emergency', survival);
    }
  });

  bot.on('death', () => {
    const pos = bot.entity?.position
      ? {
          x: Math.round(bot.entity.position.x),
          y: Math.round(bot.entity.position.y),
          z: Math.round(bot.entity.position.z),
        }
      : null;
    logger.warn(`Bot died${pos ? ` near (${pos.x}, ${pos.y}, ${pos.z})` : ''}. Waiting to respawn.`);
    if (memoryManager && pos) {
      memoryManager.saveLocation({
        name: 'last_death',
        category: 'hazard',
        dimension: bot.game?.dimension || 'overworld',
        x: pos.x,
        y: pos.y,
        z: pos.z,
        notes: `Died at ${new Date().toISOString()}`,
      });
    }
    emitter.emit('bot_death', { position: pos, timestamp: new Date().toISOString() });
  });

  bot.on('respawn', () => {
    logger.info('Bot respawned.');
    emitter.emit('bot_respawn', {
      position: bot.entity?.position
        ? {
            x: Math.round(bot.entity.position.x),
            y: Math.round(bot.entity.position.y),
            z: Math.round(bot.entity.position.z),
          }
        : null,
    });
  });

  bot.on('entityHurt', (entity, source) => {
    if (bot.entity && (entity === bot.entity || (entity?.id !== undefined && entity.id === bot.entity.id))) reportHurt(source);
  });

  bot.on('playerJoined', (player) => {
    if (!player || !player.username) return;
    if (player.username === bot.username) return;
    logger.debug(`Player joined: ${player.username}`);
    if (memoryManager) {
      memoryManager.upsertPlayer({
        username: player.username,
        position: player.entity?.position || null,
      });
    }
    emitter.emit('player_joined', player.username);
  });

  bot.on('playerLeft', (player) => {
    if (!player || !player.username) return;
    if (player.username === bot.username) return;
    logger.debug(`Player left: ${player.username}`);
    emitter.emit('player_left', player.username);
  });
}

function readEquippedSlotsMap(bot) {
  const slots = bot?.inventory?.slots;
  if (!Array.isArray(slots)) {
    return { hand: null, offHand: null, head: null, torso: null, legs: null, feet: null };
  }
  const slotObj = (idx) => {
    const it = slots[idx];
    return it ? { name: it.name, count: it.count } : null;
  };
  return {
    hand: bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : null,
    offHand: slotObj(45),
    head: slotObj(5),
    torso: slotObj(6),
    legs: slotObj(7),
    feet: slotObj(8),
  };
}

function readCompactEquipped(bot) {
  const eq = readEquippedSlotsMap(bot);
  const compact = {};
  for (const key of ['offHand', 'head', 'torso', 'legs', 'feet']) {
    if (eq[key]) {
      compact[key] = eq[key].count > 1 ? `${eq[key].name}x${eq[key].count}` : eq[key].name;
    }
  }
  return compact;
}

function buildTelemetrySnapshot(bot, config) {
  if (!bot || !bot.entity) return null;
  const pos = bot.entity.position;
  const items = (bot.inventory?.items() || []).map((item) => ({
    name: item.name,
    displayName: item.displayName,
    count: item.count,
    slot: item.slot,
  }));
  const held = bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : null;
  const equipped = readEquippedSlotsMap(bot);

  return {
    connected: true,
    username: bot.username,
    version: bot.version,
    dimension: bot.game?.dimension || 'overworld',
    gameMode: bot.game?.gameMode || 'survival',
    capabilities: capabilities(bot),
    health: Math.round((bot.health ?? 20) * 10) / 10,
    food: Math.round((bot.food ?? 20) * 10) / 10,
    oxygen: bot.oxygenLevel ?? 20,
    timeOfDay: bot.time?.timeOfDay ?? 0,
    isDay: bot.time ? bot.time.isDay : true,
    position: {
      x: Math.round(pos.x * 100) / 100,
      y: Math.round(pos.y * 100) / 100,
      z: Math.round(pos.z * 100) / 100,
    },
    heldItem: held,
    offHand: equipped.offHand,
    equipped,
    inventoryCount: items.length,
    inventorySlotsFree: 36 - items.length,
    inventory: items,
    survival: evaluateSurvivalState(bot, config),
  };
}

function buildCompactPromptState(bot, config) {
  if (!bot || !bot.entity) return null;
  const pos = bot.entity.position;
  const inventoryCounts = {};
  for (const item of bot.inventory?.items() || []) {
    inventoryCounts[item.name] = (inventoryCounts[item.name] || 0) + item.count;
  }

  const nearbyBlocks = {};
  if (typeof bot.findBlocks === 'function' && bot.registry?.blocksByName) {
    const interestingNames = [
      'oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log',
      'coal_ore', 'deepslate_coal_ore', 'iron_ore', 'deepslate_iron_ore',
      'copper_ore', 'gold_ore', 'diamond_ore', 'deepslate_diamond_ore',
      'crafting_table', 'furnace', 'blast_furnace', 'chest', 'barrel',
    ];
    const interestingIds = new Set(
      interestingNames.map((n) => bot.registry.blocksByName[n]?.id).filter((id) => id !== undefined)
    );
    try {
      const found = bot.findBlocks({ matching: (b) => interestingIds.has(b.type), maxDistance: 20, count: 40 });
      for (const vec of found) {
        const blk = bot.blockAt(vec);
        if (blk) nearbyBlocks[blk.name] = (nearbyBlocks[blk.name] || 0) + 1;
      }
    } catch (_err) {
      // Ignore in mocked bots
    }
  }

  const nearbyPlayers = [];
  for (const [username, p] of Object.entries(bot.players || {})) {
    if (username === bot.username) continue;
    const dist = p?.entity?.position ? Number(pos.distanceTo(p.entity.position).toFixed(1)) : null;
    nearbyPlayers.push({ username, online: true, distance: dist });
  }

  const survival = evaluateSurvivalState(bot, config);
  const equipped = readCompactEquipped(bot);
  return {
    position: {
      x: Math.round(pos.x * 10) / 10,
      y: Math.round(pos.y * 10) / 10,
      z: Math.round(pos.z * 10) / 10,
    },
    dimension: bot.game?.dimension || 'overworld',
    health: survival.health,
    food: survival.food,
    isDay: bot.time ? bot.time.isDay : true,
    heldItem: bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : null,
    equipped,
    inventoryCounts,
    gameMode: bot.game?.gameMode ?? 'survival',
    capabilities: capabilities(bot),
    nearbyBlocks,
    nearbyPlayers,
    nearbyHostiles: survival.nearbyHostiles,
  };
}

function findBestFoodInInventory(bot, { allowRaw = true } = {}) {
  const foodsByName = bot.registry?.foodsByName || {};
  const items = bot.inventory?.items() || [];
  const edible = items.filter((item) => {
    if (!allowRaw && ['beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cod', 'salmon'].includes(item.name)) return false;
    if (item.name === 'rotten_flesh' || item.name === 'spider_eye' || item.name === 'poisonous_potato' || item.name === 'pufferfish') {
      return false;
    }
    return Boolean(foodsByName[item.name]);
  });
  if (edible.length === 0) return null;

  const scoreFood = (item) => {
    const pts = foodsByName[item.name]?.foodPoints || 0;
    const isCooked = item.name.startsWith('cooked_') || item.name === 'bread' || item.name === 'baked_potato';
    const isRawChicken = item.name === 'chicken';
    return pts + (isCooked ? 10 : 0) - (isRawChicken ? 20 : 0);
  };

  edible.sort((a, b) => scoreFood(b) - scoreFood(a));
  return edible[0];
}

module.exports = {
  attachBotEvents,
  buildTelemetrySnapshot,
  buildCompactPromptState,
  findBestFoodInInventory,
};
