'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { gotoWithGuard } = require('../bot/navigation-guard');
const { AIR_BLOCKS, WATER_RE } = require('../utils/blocks');
const isAirBlock = name => AIR_BLOCKS.has(name || '');
const { normalizeMinecraftName } = require('../utils/validation');

const CROPS = Object.freeze({
  wheat: { seed: 'wheat_seeds', produce: ['wheat', 'wheat_seeds'], maxAge: 7 },
  carrots: { seed: 'carrot', produce: ['carrot'], maxAge: 7 },
  potatoes: { seed: 'potato', produce: ['potato', 'poisonous_potato'], maxAge: 7 },
  beetroots: { seed: 'beetroot_seeds', produce: ['beetroot', 'beetroot_seeds'], maxAge: 3 },
});

const CROP_NAMES = Object.keys(CROPS);
const TILLABLE = new Set(['dirt', 'grass_block']);

function inventoryCounts(bot) {
  const counts = {};
  for (const item of bot.inventory?.items?.() || []) {
    counts[item.name] = (counts[item.name] || 0) + item.count;
  }
  return counts;
}

function findItem(bot, predicate) {
  return (bot.inventory?.items?.() || []).find(predicate) || null;
}

function cropAge(block) {
  const props = block?.getProperties?.() || {};
  const age = Number(props.age);
  return Number.isFinite(age) ? age : -1;
}

function isHydrated(bot, farmlandPos, maxWaterDistance = 4) {
  const block = bot.blockAt(farmlandPos);
  const moisture = Number(block?.getProperties?.().moisture);
  if (Number.isFinite(moisture) && moisture > 0) return true;
  for (let dx = -maxWaterDistance; dx <= maxWaterDistance; dx++) {
    for (let dz = -maxWaterDistance; dz <= maxWaterDistance; dz++) {
      for (const dy of [0, 1]) {
        const check = bot.blockAt(farmlandPos.offset(dx, dy, dz));
        if (check && WATER_RE.test(check.name || '')) return true;
      }
    }
  }
  return false;
}

function scanFarmPlots(bot, anchor, radius, cropFilter, maxWaterDistance, memoryManager) {
  const dim = bot.game?.dimension || 'overworld';
  const result = {
    farmland: [],
    hydratedCount: 0,
    mature: [],
    growing: [],
    emptyFarmland: [],
    tillable: [],
    waterNearby: false,
  };
  const base = anchor.floored();
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dy = -2; dy <= 2; dy++) {
        const p = base.offset(dx, dy, dz);
        const block = bot.blockAt(p);
        if (!block) continue;
        if (WATER_RE.test(block.name || '')) result.waterNearby = true;
        if (memoryManager?.isProtectedPosition?.(p, dim)?.protected) continue;
        const above = bot.blockAt(p.offset(0, 1, 0));
        if (block.name === 'farmland') {
          const hydrated = isHydrated(bot, p, maxWaterDistance);
          result.farmland.push({ pos: p, hydrated });
          if (hydrated) result.hydratedCount++;
          if (!above || isAirBlock(above.name)) {
            result.emptyFarmland.push({ pos: p, hydrated });
          } else if (CROPS[above.name]) {
            const spec = CROPS[above.name];
            const matches = cropFilter === 'any' || cropFilter === above.name;
            const age = cropAge(above);
            if (matches && age >= spec.maxAge) {
              result.mature.push({ cropPos: p.offset(0, 1, 0), soilPos: p, crop: above.name, age });
            } else {
              result.growing.push({ cropPos: p.offset(0, 1, 0), soilPos: p, crop: above.name, age });
            }
          }
        } else if (TILLABLE.has(block.name) && (!above || isAirBlock(above.name))) {
          if (isHydrated(bot, p, maxWaterDistance)) {
            result.tillable.push({ pos: p, hydrated: true });
          }
        }
      }
    }
  }
  return result;
}

async function moveWithinReach(bot, pos, abortSignal, range = 3.2) {
  if (!bot.entity?.position || bot.entity.position.distanceTo(pos) <= range) return;
  if (!bot.pathfinder?.goto) return;
  await gotoWithGuard(bot, new goals.GoalNear(pos.x, pos.y, pos.z, Math.min(range, 3)), {
    timeoutMs: 12000,
    timeoutCode: 'FARM_PATH_TIMEOUT',
    timeoutMessage: `Timed out reaching farm plot at (${pos.x}, ${pos.y}, ${pos.z}).`,
    abortSignal,
    stallMs: 4000,
    failureKind: 'farm',
    failurePos: pos,
  });
}

function chooseCropSeed(bot, cropFilter) {
  const candidates = cropFilter === 'any' ? CROP_NAMES : [cropFilter];
  for (const crop of candidates) {
    const item = findItem(bot, i => normalizeMinecraftName(i.name) === CROPS[crop].seed);
    if (item) return { crop, item };
  }
  return null;
}

function createFarmingTools({ memoryManager } = {}) {
  return [
    {
      name: 'farm_crops',
      category: 'interaction',
      timeoutMs: 90000,
      description:
        'Run a verified crop-farming lifecycle (inspect, harvest, plant, or full cycle): checks hydrated farmland/water, harvests mature crops, verifies inventory gains, tills hydrated dirt if a hoe is carried, and replants seeds.',
      parameters: {
        type: 'object',
        properties: {
          crop: { type: 'string', enum: ['wheat', 'carrots', 'potatoes', 'beetroots', 'any'], default: 'any' },
          action: { type: 'string', enum: ['cycle', 'harvest', 'plant', 'inspect'], default: 'cycle' },
          maxPlots: { type: 'integer', minimum: 1, maximum: 16, default: 6 },
          radius: { type: 'integer', minimum: 4, maximum: 24, default: 12 },
          maxWaterDistance: { type: 'integer', minimum: 1, maximum: 4, default: 4 },
          anchor: {
            type: 'object',
            properties: {
              x: { type: 'integer' },
              y: { type: 'integer' },
              z: { type: 'integer' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      async execute(
        { crop = 'any', action = 'cycle', maxPlots = 6, radius = 12, maxWaterDistance = 4, anchor = null },
        { bot, abortSignal }
      ) {
        const origin = anchor
          ? new Vec3(anchor.x, anchor.y, anchor.z)
          : bot.entity.position.floored();
        const scan = scanFarmPlots(bot, origin, radius, crop, maxWaterDistance, memoryManager);
        const summary = {
          action,
          crop,
          anchor: { x: origin.x, y: origin.y, z: origin.z },
          waterNearby: scan.waterNearby,
          farmlandCount: scan.farmland.length,
          hydratedCount: scan.hydratedCount,
          matureFound: scan.mature.length,
          growingCount: scan.growing.length,
          emptyFarmlandCount: scan.emptyFarmland.length,
          tillableCount: scan.tillable.length,
        };

        if (action === 'inspect') {
          return { ok: true, ...summary, harvested: 0, replanted: 0, planted: 0, tilled: 0, itemGains: {} };
        }

        const beforeInv = inventoryCounts(bot);
        const errors = [];
        const harvestedSoils = [];
        let harvested = 0;
        let tilled = 0;
        let planted = 0;
        let replanted = 0;
        let missingSeeds = false;
        let missingHoe = false;

        if (action === 'harvest' || action === 'cycle') {
          const targets = [...scan.mature]
            .sort((a, b) => bot.entity.position.distanceTo(a.cropPos) - bot.entity.position.distanceTo(b.cropPos))
            .slice(0, maxPlots);
          for (const target of targets) {
            if (abortSignal?.aborted) break;
            try {
              await moveWithinReach(bot, target.cropPos, abortSignal);
              const blk = bot.blockAt(target.cropPos);
              if (!blk || blk.name !== target.crop) continue;
              await bot.dig(blk);
              const afterBlk = bot.blockAt(target.cropPos);
              if (afterBlk && afterBlk.name === target.crop) {
                errors.push(`Harvest not verified at (${target.cropPos.x}, ${target.cropPos.y}, ${target.cropPos.z}).`);
                continue;
              }
              harvested++;
              harvestedSoils.push({ pos: target.soilPos, crop: target.crop });
            } catch (err) {
              errors.push(err.message);
            }
          }
        }

        if (harvested > 0 && !abortSignal?.aborted && typeof bot.findBlocks === 'function') {
          // Brief pause so live server drop packets settle before measuring inventory gains.
          await new Promise(resolve => setTimeout(resolve, 150));
        }

        if (action === 'plant' || action === 'cycle') {
          const replantSet = new Set(harvestedSoils.map(h => h.pos.toString()));
          const plantTargets = [
            ...harvestedSoils.map(h => ({ pos: h.pos, preferredCrop: h.crop, isReplant: true })),
            ...scan.emptyFarmland
              .filter(f => !replantSet.has(f.pos.toString()))
              .sort((a, b) => Number(b.hydrated) - Number(a.hydrated) || bot.entity.position.distanceTo(a.pos) - bot.entity.position.distanceTo(b.pos))
              .map(f => ({ pos: f.pos, preferredCrop: crop === 'any' ? null : crop, isReplant: false })),
          ];

          if (plantTargets.length < maxPlots && scan.tillable.length > 0) {
            const hoe = findItem(bot, i => /_hoe$/.test(i.name || ''));
            if (!hoe) {
              if (plantTargets.length === 0) missingHoe = true;
            } else {
              const tillNeeded = Math.min(maxPlots - plantTargets.length, scan.tillable.length);
              const tillPool = [...scan.tillable]
                .sort((a, b) => bot.entity.position.distanceTo(a.pos) - bot.entity.position.distanceTo(b.pos))
                .slice(0, tillNeeded);
              for (const cell of tillPool) {
                if (abortSignal?.aborted) break;
                try {
                  await moveWithinReach(bot, cell.pos, abortSignal);
                  await bot.equip(hoe, 'hand');
                  const soil = bot.blockAt(cell.pos);
                  if (!soil || !TILLABLE.has(soil.name)) continue;
                  await bot.activateBlock(soil);
                  const updated = bot.blockAt(cell.pos);
                  if (updated?.name === 'farmland') {
                    tilled++;
                    plantTargets.push({ pos: cell.pos, preferredCrop: crop === 'any' ? null : crop, isReplant: false });
                  }
                } catch (err) {
                  errors.push(err.message);
                }
              }
            }
          }

          for (const slot of plantTargets.slice(0, maxPlots)) {
            if (abortSignal?.aborted) break;
            const above = bot.blockAt(slot.pos.offset(0, 1, 0));
            if (above && !isAirBlock(above.name)) continue;
            const choice = (slot.preferredCrop && chooseCropSeed(bot, slot.preferredCrop)) || chooseCropSeed(bot, crop);
            if (!choice) {
              missingSeeds = true;
              break;
            }
            try {
              await moveWithinReach(bot, slot.pos, abortSignal);
              await bot.equip(choice.item, 'hand');
              const soil = bot.blockAt(slot.pos);
              if (!soil || soil.name !== 'farmland') continue;
              await bot.placeBlock(soil, new Vec3(0, 1, 0));
              const plantedBlock = bot.blockAt(slot.pos.offset(0, 1, 0));
              if (plantedBlock?.name === choice.crop) {
                planted++;
                if (slot.isReplant) replanted++;
              } else {
                errors.push(`Planting ${choice.crop} not verified at (${slot.pos.x}, ${slot.pos.y + 1}, ${slot.pos.z}).`);
              }
            } catch (err) {
              errors.push(err.message);
            }
          }
        }

        const afterInv = inventoryCounts(bot);
        const itemGains = {};
        const relevantItems = new Set(Object.values(CROPS).flatMap(c => [c.seed, ...c.produce]));
        for (const name of relevantItems) {
          const delta = (afterInv[name] || 0) - (beforeInv[name] || 0);
          if (delta > 0) itemGains[name] = delta;
        }

        const changed = harvested > 0 || tilled > 0 || planted > 0;
        let errorCode = null;
        let error = null;
        if (!changed) {
          if (action === 'harvest' && scan.mature.length === 0) {
            errorCode = 'NO_MATURE_CROPS';
            error = `No mature ${crop === 'any' ? 'crops' : crop} found within ${radius} blocks (${scan.growing.length} still growing).`;
          } else if (missingSeeds) {
            errorCode = 'MISSING_SEEDS';
            error = `No matching seeds or plantable crops in inventory for ${crop}.`;
          } else if (missingHoe && scan.farmland.length === 0) {
            errorCode = 'MISSING_HOE';
            error = 'Hydrated tillable dirt is nearby, but no hoe is in inventory.';
          } else if (scan.farmland.length === 0 && scan.tillable.length === 0) {
            errorCode = 'NO_FARMLAND_FOUND';
            error = `No farmland or hydrated tillable dirt found within ${radius} blocks.`;
          } else {
            errorCode = 'FARM_NO_VERIFIED_CHANGE';
            error = errors[0] || 'No verified harvest, tilling, or planting changes occurred.';
          }
        }

        return {
          ok: changed,
          ...summary,
          harvested,
          tilled,
          planted,
          replanted,
          itemGains,
          missingSeeds,
          missingHoe,
          ...(errorCode ? { errorCode, error } : {}),
          ...(errors.length ? { errors: errors.slice(0, 5) } : {}),
        };
      },
    },
  ];
}

module.exports = { createFarmingTools, CROPS, scanFarmPlots, isHydrated };
