'use strict';

const { Vec3 } = require('vec3');
const { HOSTILE_MOB_TYPES, evaluateSurvivalState } = require('../utils/safety');
const { normalizeMinecraftName } = require('../utils/validation');
const { isNonSurvivalMode } = require('../utils/creative');
const { urgentThreats } = require('../survival/threats');
const {
  MEMORY_TYPES,
  MEMORY_STATUS,
  ACTIVITIES,
  SmartBrainSchedule,
  ExtendedSensor,
  ExtendedBehaviour,
  FirstApplicableBehaviour,
  AllApplicableBehaviours,
  SmartBrain,
} = require('./smart-brain');

const PROJECTILE_NAMES = new Set([
  'arrow',
  'spectral_arrow',
  'trident',
  'fireball',
  'small_fireball',
  'wither_skull',
  'dragon_fireball',
  'shulker_bullet',
  'wind_charge',
  'breeze_wind_charge',
  'llama_spit',
]);

function createDefaultSensors() {
  const nearbyHostilesSensor = new ExtendedSensor({
    name: 'NearbyHostilesSensor',
    scanRateMs: 350,
    memoriesUsed: [MEMORY_TYPES.NEARBY_HOSTILES, MEMORY_TYPES.IMMEDIATE_THREATS],
    sense: ({ bot, brain, config }) => {
      const survival = evaluateSurvivalState(bot, config);
      const list = Array.isArray(survival?.nearbyHostiles) ? survival.nearbyHostiles : [];
      if (list.length > 0) {
        brain.setMemory(MEMORY_TYPES.NEARBY_HOSTILES, list, 1500);
        const hurtBy = brain.getMemory(MEMORY_TYPES.HURT_BY_ENTITY);
        const immediate = urgentThreats(bot, survival, { attackerId: hurtBy?.id });
        if (immediate.length > 0) {
          brain.setMemory(MEMORY_TYPES.IMMEDIATE_THREATS, immediate, 1500);
        } else {
          brain.eraseMemory(MEMORY_TYPES.IMMEDIATE_THREATS);
        }
      } else {
        brain.eraseMemory(MEMORY_TYPES.NEARBY_HOSTILES);
        brain.eraseMemory(MEMORY_TYPES.IMMEDIATE_THREATS);
      }
    },
  });

  const incomingProjectilesSensor = new ExtendedSensor({
    name: 'IncomingProjectilesSensor',
    scanRateMs: 120,
    memoriesUsed: [MEMORY_TYPES.INCOMING_PROJECTILES],
    sense: ({ bot, brain }) => {
      const botPos = bot.entity?.position;
      if (!botPos) return;
      const incoming = [];
      for (const e of Object.values(bot.entities || {})) {
        if (!e || e === bot.entity || !e.position) continue;
        const name = normalizeMinecraftName(e.name || '');
        if (!PROJECTILE_NAMES.has(name) && e.type !== 'projectile') continue;
        const dist = botPos.distanceTo(e.position);
        if (dist > 14) continue;
        if (e.velocity && typeof e.velocity.norm === 'function' && e.velocity.norm() > 0.05) {
          const toBot = botPos.offset(0, 1, 0).minus(e.position);
          const dot = e.velocity.dot ? e.velocity.dot(toBot) : 1;
          if (dot <= 0 && dist > 4) continue;
        }
        incoming.push({
          id: e.id,
          name,
          distance: Number(dist.toFixed(1)),
        });
      }
      if (incoming.length > 0) {
        incoming.sort((a, b) => a.distance - b.distance);
        brain.setMemory(MEMORY_TYPES.INCOMING_PROJECTILES, incoming, 1200);
      } else {
        brain.eraseMemory(MEMORY_TYPES.INCOMING_PROJECTILES);
      }
    },
  });

  const inFluidOrHazardSensor = new ExtendedSensor({
    name: 'InFluidOrHazardSensor',
    scanRateMs: 220,
    memoriesUsed: [MEMORY_TYPES.IN_FLUID_OR_HAZARD],
    sense: ({ bot, brain }) => {
      const feet = bot.entity?.position?.floored?.();
      const feetBlk = feet && typeof bot.blockAt === 'function' ? bot.blockAt(feet) : null;
      const belowBlk = feet && typeof bot.blockAt === 'function' ? bot.blockAt(feet.offset(0, -1, 0)) : null;
      const feetName = feetBlk?.name || '';
      const belowName = belowBlk?.name || '';

      const inWater =
        Boolean(bot.entity?.isInWater) ||
        feetName === 'water' ||
        feetName === 'flowing_water';
      const inLava =
        Boolean(bot.entity?.isInLava) ||
        feetName === 'lava' ||
        feetName === 'flowing_lava';
      const inFire =
        feetName === 'fire' ||
        feetName === 'soul_fire' ||
        belowName === 'magma_block' ||
        belowName === 'campfire' ||
        belowName === 'soul_campfire';

      if (inWater || inLava || inFire) {
        brain.setMemory(
          MEMORY_TYPES.IN_FLUID_OR_HAZARD,
          { inWater, inLava, inFire, feetName, belowName },
          800
        );
      } else {
        brain.eraseMemory(MEMORY_TYPES.IN_FLUID_OR_HAZARD);
      }
    },
  });

  const nearbyItemsSensor = new ExtendedSensor({
    name: 'NearbyItemsSensor',
    scanRateMs: 1200,
    memoriesUsed: [MEMORY_TYPES.NEARBY_ITEMS],
    sense: ({ bot, brain }) => {
      const botPos = bot.entity?.position;
      if (!botPos) return;
      const items = [];
      for (const e of Object.values(bot.entities || {})) {
        if (!e || !e.position) continue;
        if (e.name !== 'item' && e.type !== 'object') continue;
        const dist = botPos.distanceTo(e.position);
        if (dist <= 10) {
          items.push({
            id: e.id,
            distance: Number(dist.toFixed(1)),
            x: Math.round(e.position.x),
            y: Math.round(e.position.y),
            z: Math.round(e.position.z),
          });
        }
      }
      if (items.length > 0) {
        brain.setMemory(MEMORY_TYPES.NEARBY_ITEMS, items.slice(0, 12), 2500);
      } else {
        brain.eraseMemory(MEMORY_TYPES.NEARBY_ITEMS);
      }
    },
  });

  const nearbyStationsSensor = new ExtendedSensor({
    name: 'NearbyStationsSensor',
    scanRateMs: 3000,
    memoriesUsed: [MEMORY_TYPES.NEARBY_STATIONS],
    onlyScanIf: ({ bot }) => typeof bot.findBlocks === 'function' && Boolean(bot.registry?.blocksByName),
    sense: ({ bot, brain }) => {
      const stationNames = ['crafting_table', 'furnace', 'blast_furnace', 'chest', 'barrel'];
      const ids = new Set(
        stationNames.map((n) => bot.registry.blocksByName[n]?.id).filter((id) => id !== undefined)
      );
      if (ids.size === 0) return;
      try {
        const found = bot.findBlocks({
          matching: (b) => ids.has(b.type),
          maxDistance: 16,
          count: 10,
        });
        const stations = [];
        for (const vec of found) {
          const blk = bot.blockAt(vec);
          if (blk) stations.push(`${blk.name}@(${vec.x},${vec.y},${vec.z})`);
        }
        if (stations.length > 0) {
          brain.setMemory(MEMORY_TYPES.NEARBY_STATIONS, stations, 6000);
        } else {
          brain.eraseMemory(MEMORY_TYPES.NEARBY_STATIONS);
        }
      } catch (_err) {
        // Ignore in lightweight unit-test mocks
      }
    },
  });

  const unreachableTargetSensor = new ExtendedSensor({
    name: 'UnreachableTargetSensor',
    scanRateMs: 1000,
    memoriesUsed: [MEMORY_TYPES.TARGET_UNREACHABLE, MEMORY_TYPES.CANT_REACH_WALK_TARGET_SINCE],
    sense: ({ bot, brain, now }) => {
      const moving = typeof bot.pathfinder?.isMoving === 'function' && bot.pathfinder.isMoving();
      const goal = bot.pathfinder?.goal;
      if (moving && goal) {
        const pos = bot.entity?.position;
        const stallState = brain.getMemory(MEMORY_TYPES.CANT_REACH_WALK_TARGET_SINCE);
        if (
          stallState &&
          pos &&
          stallState.pos &&
          Math.hypot(pos.x - stallState.pos.x, pos.z - stallState.pos.z) < 0.25
        ) {
          // Keep original stall timestamp until progress happens
          brain.setMemory(MEMORY_TYPES.CANT_REACH_WALK_TARGET_SINCE, stallState, 5000);
        } else if (pos) {
          brain.setMemory(
            MEMORY_TYPES.CANT_REACH_WALK_TARGET_SINCE,
            { since: now, pos: { x: pos.x, y: pos.y, z: pos.z } },
            5000
          );
        }
      } else {
        brain.eraseMemory(MEMORY_TYPES.CANT_REACH_WALK_TARGET_SINCE);
      }
    },
  });

  return [
    nearbyHostilesSensor,
    incomingProjectilesSensor,
    inFluidOrHazardSensor,
    nearbyItemsSensor,
    nearbyStationsSensor,
    unreachableTargetSensor,
  ];
}

function createDefaultActivities({ survivalManager = null, logger = null } = {}) {
  let holdingFloatJump = false;
  const floatToSurfaceBehaviour = new ExtendedBehaviour({
    name: 'FloatToSurfaceOfFluid',
    memoryRequirements: { [MEMORY_TYPES.IN_FLUID_OR_HAZARD]: MEMORY_STATUS.PRESENT },
    startCondition: ({ bot, brain }) => {
      if (isNonSurvivalMode(bot)) return false;
      const hazard = brain.getMemory(MEMORY_TYPES.IN_FLUID_OR_HAZARD);
      if (!hazard) return false;
      return Boolean((hazard.inWater || hazard.inLava) && !bot.targetDigBlock);
    },
    stopIf: ({ bot, brain }) => {
      const hazard = brain.getMemory(MEMORY_TYPES.IN_FLUID_OR_HAZARD);
      return !hazard || (!hazard.inWater && !hazard.inLava) || Boolean(bot.targetDigBlock);
    },
    tick: ({ bot }) => {
      if (typeof bot.setControlState === 'function') {
        bot.setControlState('jump', true);
        holdingFloatJump = true;
      }
    },
    whenStopping: ({ bot }) => {
      if (holdingFloatJump && typeof bot.setControlState === 'function') {
        try {
          bot.setControlState('jump', false);
        } catch (_err) {
          // Ignore disconnect
        }
      }
      holdingFloatJump = false;
    },
  });

  const reactToUnreachableBehaviour = new ExtendedBehaviour({
    name: 'ReactToUnreachableTarget',
    memoryRequirements: { [MEMORY_TYPES.CANT_REACH_WALK_TARGET_SINCE]: MEMORY_STATUS.PRESENT },
    cooldownMs: 3000,
    startCondition: ({ brain, now }) => {
      const stall = brain.getMemory(MEMORY_TYPES.CANT_REACH_WALK_TARGET_SINCE);
      return Boolean(stall && now - stall.since >= 4500);
    },
    whenStarting: ({ bot, brain }) => {
      const goal = bot.pathfinder?.goal;
      if (goal && Number.isFinite(goal.x) && Number.isFinite(goal.y) && Number.isFinite(goal.z)) {
        brain.markUnreachableTarget(new Vec3(goal.x, goal.y, goal.z), 'STALLED_PATHFINDER');
        logger?.debug?.(
          `[SmartBrain] Marked stalled path goal (${Math.round(goal.x)}, ${Math.round(goal.y)}, ${Math.round(goal.z)}) unreachable.`
        );
      }
    },
  });

  const tryExtinguishSelf = async ({ bot, brain }) => {
    if (String(bot.game?.dimension || '').includes('nether')) return false;
    const invItems = bot.inventory?.items?.() || [];
    const bucket = invItems.find((i) => i && i.name === 'water_bucket');
    if (!bucket || typeof bot.equip !== 'function' || typeof bot.activateItem !== 'function') {
      return false;
    }
    await bot.equip(bucket, 'hand');
    if (typeof bot.look === 'function') {
      await bot.look(bot.entity?.yaw || 0, -Math.PI / 2, true);
    } else if (typeof bot.lookAt === 'function' && bot.entity?.position) {
      await bot.lookAt(bot.entity.position.offset(0, -1, 0), true);
    }
    bot.activateItem(false);
    brain.setMemory(MEMORY_TYPES.ACTIVE_THREAT_RESPONSE, 'extinguish_water_bucket', 2500);
    logger?.warn?.('[SmartBrain] Placed water_bucket at feet to extinguish fire/lava hazard.');
    return true;
  };

  const evadeCreeperOrHazardBehaviour = new ExtendedBehaviour({
    name: 'EvadeCreeperOrHazard',
    cooldownMs: 250,
    runForMs: 700,
    startCondition: ({ bot, brain }) => {
      if (isNonSurvivalMode(bot)) return false;
      const hazard = brain.getMemory(MEMORY_TYPES.IN_FLUID_OR_HAZARD);
      if (hazard?.inLava || hazard?.inFire) return true;
      const threats = brain.getMemory(MEMORY_TYPES.IMMEDIATE_THREATS) || [];
      return threats.some((t) => String(t.name || '').toLowerCase() === 'creeper' && t.distance <= 8);
    },
    whenStarting: async ({ bot, brain }) => {
      const hazard = brain.getMemory(MEMORY_TYPES.IN_FLUID_OR_HAZARD);
      if ((hazard?.inFire || hazard?.inLava) && (await tryExtinguishSelf({ bot, brain }))) {
        return;
      }
      const threats = brain.getMemory(MEMORY_TYPES.IMMEDIATE_THREATS) || [];
      const creeper = threats.find((t) => String(t.name || '').toLowerCase() === 'creeper');
      if (creeper && survivalManager) {
        brain.setMemory(MEMORY_TYPES.ACTIVE_THREAT_RESPONSE, 'evade_creeper', 1500);
        await survivalManager.handleAttacked(bot, { attacker: bot.entities?.[creeper.id], proactive: true });
        return;
      }
      if (survivalManager && hazard?.inLava) {
        await survivalManager.handleCriticalHealth(bot);
      }
    },
  });

  const smartCriticalSurvivalBehaviour = new ExtendedBehaviour({
    name: 'SmartCriticalSurvival',
    cooldownMs: 8000,
    runForMs: 500,
    startCondition: ({ bot, config }) => {
      if (isNonSurvivalMode(bot)) return false;
      const crit = config?.safety?.criticalHealthThreshold ?? 5;
      return (bot.health ?? 20) <= crit && Boolean(survivalManager);
    },
    whenStarting: async ({ bot }) => {
      await survivalManager.handleCriticalHealth(bot);
    },
  });

  let raisedShield = false;
  const blockWithShieldBehaviour = new ExtendedBehaviour({
    name: 'BlockWithShield',
    runForMs: 900,
    cooldownMs: 1400,
    startCondition: ({ bot, brain }) => {
      if (isNonSurvivalMode(bot) || bot.targetDigBlock || bot.pvp?.target || bot._survivalRoutineActive) return false;
      const projectiles = brain.getMemory(MEMORY_TYPES.INCOMING_PROJECTILES) || [];
      const hurtBy = brain.getMemory(MEMORY_TYPES.HURT_BY_ENTITY);
      if (projectiles.length === 0 && !hurtBy) return false;
      const slots = bot.inventory?.slots || [];
      const hasShieldOffHand = slots[45]?.name === 'shield';
      const hasShieldInv = (bot.inventory?.items?.() || []).some((i) => i.name === 'shield');
      return hasShieldOffHand || hasShieldInv;
    },
    stopIf: ({ bot, brain }) => {
      if (bot.targetDigBlock) return true;
      const projectiles = brain.getMemory(MEMORY_TYPES.INCOMING_PROJECTILES) || [];
      const hurtBy = brain.getMemory(MEMORY_TYPES.HURT_BY_ENTITY);
      return projectiles.length === 0 && !hurtBy;
    },
    whenStarting: async ({ bot, brain }) => {
      const slots = bot.inventory?.slots || [];
      if (slots[45]?.name !== 'shield') {
        const shield = (bot.inventory?.items?.() || []).find((i) => i.name === 'shield');
        if (shield && typeof bot.equip === 'function') {
          await bot.equip(shield, 'off-hand');
        }
      }
      if (typeof bot.activateItem === 'function') {
        const hurt = brain.getMemory(MEMORY_TYPES.HURT_BY_ENTITY);
        const projectile = (brain.getMemory(MEMORY_TYPES.INCOMING_PROJECTILES) || [])[0];
        const source = bot.entities?.[hurt?.id] || bot.entities?.[projectile?.id];
        if (source?.position && bot.lookAt) await bot.lookAt(source.position.offset(0, 1, 0), true);
        bot.activateItem(true);
        raisedShield = true;
        brain.setMemory(MEMORY_TYPES.ACTIVE_THREAT_RESPONSE, 'shield_block', 1200);
        logger?.debug?.('[SmartBrain] Raised shield against incoming threat/projectile.');
      }
    },
    whenStopping: ({ bot }) => {
      if (raisedShield && typeof bot.deactivateItem === 'function') {
        try {
          bot.deactivateItem();
        } catch (_err) {
          // Ignore
        }
      }
      raisedShield = false;
    },
  });

  const retaliateCloseThreatBehaviour = new ExtendedBehaviour({
    name: 'RetaliateCloseThreat',
    cooldownMs: 3000,
    runForMs: 400,
    memoryRequirements: { [MEMORY_TYPES.HURT_BY_ENTITY]: MEMORY_STATUS.PRESENT },
    startCondition: ({ bot, brain, config }) => {
      if (isNonSurvivalMode(bot) || !survivalManager || !config?.safety?.autoDefendEnabled || !config?.safety?.allowHostileCombat) {
        return false;
      }
      if (bot.pvp?.target) return false;
      const crit = config?.safety?.criticalHealthThreshold ?? 5;
      if ((bot.health ?? 20) <= crit) return false;
      const hurt = brain.getMemory(MEMORY_TYPES.HURT_BY_ENTITY);
      return Boolean(hurt && hurt.id);
    },
    whenStarting: async ({ bot, brain }) => {
      const hurt = brain.getMemory(MEMORY_TYPES.HURT_BY_ENTITY);
      const attacker = hurt?.id ? bot.entities?.[hurt.id] : null;
      if (attacker) {
        await survivalManager.handleAttacked(bot, { attacker });
      }
    },
  });

  const respondToNearbyThreat = new ExtendedBehaviour({
    name: 'RespondToNearbyThreat', cooldownMs: 500, runForMs: 250,
    startCondition: ({ bot, brain, config }) => !isNonSurvivalMode(bot) && config?.safety?.autoDefendEnabled &&
      Boolean(survivalManager) && !survivalManager._emergencyRunning &&
      (brain.getMemory(MEMORY_TYPES.IMMEDIATE_THREATS) || []).length > 0,
    whenStarting: async ({ bot, brain }) => {
      const target = (brain.getMemory(MEMORY_TYPES.IMMEDIATE_THREATS) || [])[0];
      if (target) await survivalManager.handleAttacked(bot, { attacker: bot.entities?.[target.id], proactive: true });
    },
  });

  return {
    core: new AllApplicableBehaviours([floatToSurfaceBehaviour, reactToUnreachableBehaviour], {
      name: 'SmartBrainCore',
    }),
    survival: new FirstApplicableBehaviour(
      [smartCriticalSurvivalBehaviour, evadeCreeperOrHazardBehaviour],
      { name: 'SmartBrainSurvival' }
    ),
    defend: new FirstApplicableBehaviour(
      [respondToNearbyThreat, blockWithShieldBehaviour, retaliateCloseThreatBehaviour],
      { name: 'SmartBrainDefend' }
    ),
  };
}

/**
 * Assemble the bot's high-priority SmartBrain instance matching SmartBrainBuilder pattern.
 */
function createDefaultSmartBrain({
  config = {},
  logger = null,
  survivalManager = null,
  getTask = () => null,
  now = Date.now,
} = {}) {
  const brain = new SmartBrain({
    config,
    logger,
    getTask,
    minTickIntervalMs: 150,
    now,
  });

  for (const sensor of createDefaultSensors()) {
    brain.addSensor(sensor);
  }

  const groups = createDefaultActivities({ survivalManager, logger });
  brain.setCoreBehaviours(groups.core);
  brain.addActivity(ACTIVITIES.SURVIVAL, groups.survival, 100);
  brain.addActivity(ACTIVITIES.DEFEND, groups.defend, 80);

  const critThreshold = config?.safety?.criticalHealthThreshold ?? 5;
  brain.setSchedule(
    SmartBrainSchedule.byHealthThreshold([
      { maxHealth: critThreshold, activity: ACTIVITIES.SURVIVAL },
    ])
  );

  return brain;
}

module.exports = {
  PROJECTILE_NAMES,
  createDefaultSensors,
  createDefaultActivities,
  createDefaultSmartBrain,
};
