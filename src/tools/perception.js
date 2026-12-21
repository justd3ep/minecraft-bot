'use strict';

const { Vec3 } = require('vec3');
const { evaluateSurvivalState, HOSTILE_MOB_TYPES } = require('../utils/safety');
const { normalizeMinecraftName } = require('../utils/validation');
const { detectStructureBounds, scanStructureRegion, computeSavedBlueprintRepairDiff } = require('../planning/structure-inspector');
const { getEquippedSlots } = require('./inventory');
const { capabilities } = require('../bot/creative');
const { scanCoversProject } = require('../planning/construction-verifier');
const { isCreative } = require('../bot/creative');
const { logReachableFrom, logApproaches } = require('./mining');
const { navigationFailure } = require('../bot/navigation-failures');
const { FOOD_DROPS } = require('../survival/food-hunting');
const { visibleThreat } = require('../survival/threats');

const SNAPSHOT_LEGEND = '@=you .=open +=step_up ^=cliff_up -=step_down v=drop_pit #=wall T=log L=leaves W=water ~=hazard C=crafting_table F=furnace B=bed X=chest D=door/fence O=ore H=hostile A=food_animal P=player i=drop ?=unloaded';
const HAZARD_BLOCK_RE = /^(?:lava|flowing_lava|fire|soul_fire|campfire|soul_campfire|cactus|magma_block|powder_snow)$/;
const CONTAINER_RE = /^(?:chest|trapped_chest|barrel|ender_chest)$/;
const FURNACE_RE = /^(?:furnace|blast_furnace|smoker)$/;
const DOOR_OR_FENCE_RE = /(?:_door|_trapdoor|_fence|_fence_gate|_wall)$|^iron_bars$/;

function yawToFacing(yaw = 0) {
  const fx = -Math.sin(yaw);
  const fz = -Math.cos(yaw);
  const dirs = [
    { name: 'north', dx: 0, dz: -1 },
    { name: 'northeast', dx: 1, dz: -1 },
    { name: 'east', dx: 1, dz: 0 },
    { name: 'southeast', dx: 1, dz: 1 },
    { name: 'south', dx: 0, dz: 1 },
    { name: 'southwest', dx: -1, dz: 1 },
    { name: 'west', dx: -1, dz: 0 },
    { name: 'northwest', dx: -1, dz: -1 },
  ];
  let best = dirs[0];
  let bestDot = -Infinity;
  for (const d of dirs) {
    const norm = Math.hypot(d.dx, d.dz);
    const dot = (fx * d.dx + fz * d.dz) / norm;
    if (dot > bestDot) {
      bestDot = dot;
      best = d;
    }
  }
  return best;
}

function classifySingleBlock(block) {
  if (!block) return '?';
  const name = block.name || '';
  if (HAZARD_BLOCK_RE.test(name)) return '~';
  if (name === 'water' || name === 'flowing_water') return 'W';
  if (name === 'crafting_table') return 'C';
  if (FURNACE_RE.test(name)) return 'F';
  if (CONTAINER_RE.test(name)) return 'X';
  if (name.endsWith('_bed')) return 'B';
  if (DOOR_OR_FENCE_RE.test(name)) return 'D';
  if (/_(?:log|stem|wood|hyphae)$/.test(name)) return 'T';
  if (/_leaves$/.test(name)) return 'L';
  if (/_ore$/.test(name)) return 'O';
  if (block.boundingBox === 'block') return '#';
  return '.';
}

function classifyTopDownCell(bot, x, baseY, z) {
  const feet = bot.blockAt?.(new Vec3(x, baseY, z));
  const head = bot.blockAt?.(new Vec3(x, baseY + 1, z));
  const below = bot.blockAt?.(new Vec3(x, baseY - 1, z));
  if (!feet && !head && !below) return '?';

  const special = [feet, head].map(classifySingleBlock).find(ch => !['.', '#', '?', 'L'].includes(ch));
  if (special) return special;
  if (feet && classifySingleBlock(feet) === 'L') return 'L';
  if (head && classifySingleBlock(head) === 'L') return 'L';
  if (feet && classifySingleBlock(feet) === 'T') return 'T';

  const feetSolid = feet?.boundingBox === 'block';
  const headSolid = head?.boundingBox === 'block';
  const belowSolid = below?.boundingBox === 'block';

  if (feetSolid || headSolid) {
    const above1 = bot.blockAt?.(new Vec3(x, baseY + 1, z));
    const above2 = bot.blockAt?.(new Vec3(x, baseY + 2, z));
    if (feetSolid && !headSolid && above1?.boundingBox === 'empty' && above2?.boundingBox === 'empty') {
      const specialUp = classifySingleBlock(feet);
      if (['C', 'F', 'X', 'B', 'T', 'O', 'D'].includes(specialUp)) return specialUp;
      return '+';
    }
    const above3 = bot.blockAt?.(new Vec3(x, baseY + 3, z));
    if (feetSolid && headSolid && above2?.boundingBox === 'empty' && above3?.boundingBox === 'empty') return '^';
    const specialBlock = classifySingleBlock(feetSolid ? feet : head);
    return specialBlock === '.' ? '#' : specialBlock;
  }

  if (belowSolid) {
    const belowChar = classifySingleBlock(below);
    if (belowChar === '~') return '~';
    return '.';
  }
  const belowChar = classifySingleBlock(below);
  if (belowChar === 'W' || belowChar === '~') return belowChar;

  const below2 = bot.blockAt?.(new Vec3(x, baseY - 2, z));
  if (below2?.boundingBox === 'block') return '-';
  const below2Char = classifySingleBlock(below2);
  if (below2Char === 'W' || below2Char === '~') return below2Char;
  return 'v';
}

function summarizeExit(bot, feet, dx, dz) {
  const target = feet.offset(dx, 0, dz);
  const b0 = bot.blockAt?.(target);
  const b1 = bot.blockAt?.(target.offset(0, 1, 0));
  const bm1 = bot.blockAt?.(target.offset(0, -1, 0));
  const bm2 = bot.blockAt?.(target.offset(0, -2, 0));
  const b2 = bot.blockAt?.(target.offset(0, 2, 0));
  if (!b0 || !b1) return { status: 'unloaded' };
  if (HAZARD_BLOCK_RE.test(b0.name || '') || HAZARD_BLOCK_RE.test(bm1?.name || '')) {
    return { status: 'hazard', block: b0.boundingBox === 'block' ? b0.name : bm1?.name };
  }
  if (b0.name === 'water' || bm1?.name === 'water') return { status: 'water' };
  if (b0.boundingBox === 'empty' && b1.boundingBox === 'empty') {
    if (bm1?.boundingBox === 'block') return { status: 'open', dy: 0 };
    if (bm2?.boundingBox === 'block') return { status: 'step_down', dy: -1 };
    let drop = 2;
    for (let d = 3; d <= 6; d++) {
      if (bot.blockAt?.(target.offset(0, -d, 0))?.boundingBox === 'block') break;
      drop++;
    }
    return { status: 'pit_drop', dy: -drop };
  }
  if (b0.boundingBox === 'block' && b1.boundingBox === 'empty' && (!b2 || b2.boundingBox === 'empty')) {
    return { status: 'step_up', dy: 1, stepBlock: b0.name };
  }
  const blocker = b0.boundingBox === 'block' ? b0 : b1;
  return {
    status: 'blocked',
    block: blocker?.name || 'solid',
    position: { x: blocker.position.x, y: blocker.position.y, z: blocker.position.z },
  };
}

function renderFirstPersonAscii(bot, { width = 35, height = 11, maxDist = 18 } = {}) {
  const eyeHeight = Number(bot.entity.eyeHeight) || 1.62;
  const eye = bot.entity.position.offset(0, eyeHeight, 0);
  const yaw = bot.entity.yaw ?? 0;
  const pitch = bot.entity.pitch ?? 0;
  const fovH = (85 * Math.PI) / 180;
  const fovV = (55 * Math.PI) / 180;
  const useRaycast = typeof bot.world?.raycast === 'function';

  // Camera basis (Mineflayer yaw=0 faces -Z, +yaw turns left toward -X)
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const forward = new Vec3(-Math.sin(yaw) * cosP, sinP, -Math.cos(yaw) * cosP);
  const right = new Vec3(Math.cos(yaw), 0, -Math.sin(yaw));
  const up = new Vec3(Math.sin(yaw) * sinP, cosP, Math.cos(yaw) * sinP);

  const screen = [];
  const depthBuf = [];
  for (let row = 0; row < height; row++) {
    const sy = (0.5 - (row + 0.5) / height) * 2 * Math.tan(fovV / 2);
    const chars = [];
    const depths = [];
    for (let col = 0; col < width; col++) {
      const sx = ((col + 0.5) / width - 0.5) * 2 * Math.tan(fovH / 2);
      const dir = forward.plus(right.scaled(sx)).plus(up.scaled(sy)).normalize();
      let hitBlock = null;
      let hitDist = maxDist;
      if (useRaycast) {
        const ray = bot.world.raycast(eye, dir, maxDist);
        if (ray?.position) {
          hitBlock = bot.blockAt?.(ray.position) || ray;
          hitDist = eye.distanceTo(ray.intersect || ray.position.offset(0.5, 0.5, 0.5));
        }
      } else {
        for (let d = 0.6; d <= maxDist; d += 0.5) {
          const p = eye.plus(dir.scaled(d)).floored();
          const b = bot.blockAt?.(p);
          if (b && (b.boundingBox === 'block' || b.name === 'water' || b.name === 'flowing_water' || HAZARD_BLOCK_RE.test(b.name || ''))) {
            hitBlock = b;
            hitDist = d;
            break;
          }
        }
      }
      depths.push(hitDist);
      if (!hitBlock) {
        chars.push(' ');
        continue;
      }
      const ch = classifySingleBlock(hitBlock);
      if (ch !== '#') chars.push(ch);
      else if (hitDist < 4) chars.push('#');
      else if (hitDist < 8) chars.push('=');
      else chars.push(':');
    }
    screen.push(chars);
    depthBuf.push(depths);
  }

  // Project nearby entities into the ASCII camera (depth-tested against blocks)
  const tanH = Math.tan(fovH / 2);
  const tanV = Math.tan(fovV / 2);
  for (const entity of Object.values(bot.entities || {})) {
    if (!entity || entity === bot.entity || !entity.position) continue;
    const target = entity.position.offset(0, (entity.height || 1.4) * 0.55, 0);
    const delta = target.minus(eye);
    const depth = delta.dot(forward);
    if (depth <= 0.4 || depth > maxDist) continue;
    const nx = delta.dot(right) / (depth * tanH);
    const ny = delta.dot(up) / (depth * tanV);
    if (Math.abs(nx) > 1 || Math.abs(ny) > 1) continue;
    const col = Math.min(width - 1, Math.max(0, Math.floor(((nx + 1) / 2) * width)));
    const row = Math.min(height - 1, Math.max(0, Math.floor(((1 - ny) / 2) * height)));
    if (depth >= depthBuf[row][col] - 0.15) continue;
    const name = normalizeMinecraftName(entity.username || entity.name || '');
    let marker = null;
    if (entity.name === 'item' || entity.type === 'object') marker = 'i';
    else if (entity.type === 'player') marker = 'P';
    else if (entity.type === 'hostile' || HOSTILE_MOB_TYPES.has(name)) marker = 'H';
    else if (Object.hasOwn(FOOD_DROPS, name)) marker = 'A';
    if (marker) {
      screen[row][col] = marker;
      depthBuf[row][col] = depth;
    }
  }

  return screen.map(r => r.join('')).join('\n');
}

function buildSpatialSnapshot(bot, { radius = 6 } = {}) {
  const pos = bot.entity.position;
  const feet = pos.floored();
  const r = Math.max(3, Math.min(12, Math.floor(radius)));
  const facing = yawToFacing(bot.entity.yaw ?? 0);
  const botBlock = bot.blockAt?.(feet);
  const skyLight = typeof botBlock?.skyLight === 'number' ? botBlock.skyLight : null;
  let roofBlocks = 0;
  for (let dy = 2; dy <= 14; dy++) {
    const above = bot.blockAt?.(feet.offset(0, dy, 0));
    if (!above || above.boundingBox !== 'block') continue;
    if (/(?:_leaves|_log|_wood|vine|mushroom_block)$/.test(above.name || '')) continue;
    roofBlocks++;
  }
  const inCave = skyLight !== null && skyLight <= 2 && roofBlocks >= 2;

  // Build top-down grid (north = top row, west = left col)
  const grid = [];
  for (let dz = -r; dz <= r; dz++) {
    const row = [];
    for (let dx = -r; dx <= r; dx++) {
      row.push(dx === 0 && dz === 0 ? '@' : classifyTopDownCell(bot, feet.x + dx, feet.y, feet.z + dz));
    }
    grid.push(row);
  }

  // Overlay visible/nearby entities onto the grid + build structured list
  const entities = [];
  const droppedItems = [];
  for (const entity of Object.values(bot.entities || {})) {
    if (!entity || entity === bot.entity || !entity.position) continue;
    const dist = pos.distanceTo(entity.position);
    if (dist > Math.max(r + 6, 16)) continue;
    const name = normalizeMinecraftName(entity.username || entity.name || entity.displayName || 'entity');
    const relX = Math.floor(entity.position.x) - feet.x;
    const relZ = Math.floor(entity.position.z) - feet.z;
    const relY = Number((entity.position.y - pos.y).toFixed(1));
    let marker = null;
    if (entity.name === 'item' || entity.type === 'object') {
      const item = entity.getDroppedItem?.();
      if (item) {
        marker = 'i';
        droppedItems.push({ item: item.name, count: item.count || 1, distance: Number(dist.toFixed(1)), dy: relY });
      }
    } else if (entity.type === 'player') {
      marker = 'P';
    } else if (entity.type === 'hostile' || HOSTILE_MOB_TYPES.has(name)) {
      marker = 'H';
    } else if (Object.hasOwn(FOOD_DROPS, name)) {
      marker = 'A';
    }
    if (marker && Math.abs(relX) <= r && Math.abs(relZ) <= r && !(relX === 0 && relZ === 0)) {
      const current = grid[relZ + r][relX + r];
      if (marker === 'H' || (marker === 'P' && current !== 'H') || (marker === 'A' && !['H', 'P'].includes(current)) || (marker === 'i' && !['H', 'P', 'A'].includes(current))) {
        grid[relZ + r][relX + r] = marker;
      }
    }
    if (marker && marker !== 'i') {
      entities.push({
        id: entity.id,
        name,
        kind: marker === 'H' ? 'hostile' : marker === 'A' ? 'food_animal' : 'player',
        distance: Number(dist.toFixed(1)),
        dy: relY,
        los: visibleThreat(bot, entity),
        position: { x: Math.round(entity.position.x), y: Math.round(entity.position.y), z: Math.round(entity.position.z) },
      });
    }
  }
  entities.sort((a, b) => a.distance - b.distance);
  droppedItems.sort((a, b) => a.distance - b.distance);

  const topDownMap = grid.map(row => row.join('')).join('\n');

  // Front vertical slice (dy = +3 down to -2, distance 1..6 ahead along facing direction)
  const frontRows = [];
  for (let dy = 3; dy >= -2; dy--) {
    let line = `${dy >= 0 ? '+' : ''}${dy} | ${dy === 0 || dy === 1 ? '@' : ' '} `;
    for (let step = 1; step <= 6; step++) {
      const p = feet.offset(facing.dx * step, dy, facing.dz * step);
      line += classifySingleBlock(bot.blockAt?.(p));
    }
    frontRows.push(line);
  }

  const exits = {
    north: summarizeExit(bot, feet, 0, -1),
    east: summarizeExit(bot, feet, 1, 0),
    south: summarizeExit(bot, feet, 0, 1),
    west: summarizeExit(bot, feet, -1, 0),
  };

  return {
    ok: true,
    position: { x: feet.x, y: feet.y, z: feet.z },
    facing: facing.name,
    standingOn: bot.blockAt?.(feet.offset(0, -1, 0))?.name || 'unknown',
    skyLight,
    inCave,
    radius: r,
    legend: `${SNAPSHOT_LEGEND} (first-person: #=near =/mid :=far)`,
    firstPersonView: renderFirstPersonAscii(bot),
    topDownNorthUp: topDownMap,
    frontSliceFacing: frontRows.join('\n'),
    exits,
    entities: entities.slice(0, 15),
    droppedItems: droppedItems.slice(0, 10),
  };
}

function createPerceptionTools({ config, memoryManager }) {
  return [
    {
      name: 'get_player_status',
      category: 'perception',
      description: 'Get bot health, hunger, position, dimension, time of day, held item, and immediate threats.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(_args, { bot }) {
        const pos = bot.entity.position;
        const survival = evaluateSurvivalState(bot, config);
        return {
          ok: true,
          username: bot.username,
          version: bot.version,
          dimension: bot.game?.dimension || 'overworld',
          gameMode: bot.game?.gameMode || 'survival',
          capabilities: capabilities(bot),
          position: {
            x: Math.round(pos.x * 100) / 100,
            y: Math.round(pos.y * 100) / 100,
            z: Math.round(pos.z * 100) / 100,
          },
          health: survival.health,
          food: survival.food,
          oxygen: bot.oxygenLevel ?? 20,
          isDay: bot.time ? bot.time.isDay : true,
          timeOfDay: bot.time?.timeOfDay ?? 0,
          equipped: getEquippedSlots(bot),
          survival,
        };
      },
    },
    {
      name: 'look_around',
      category: 'perception',
      description: 'Survey nearby blocks, resource blocks, crafting stations, chests, entities, and players around the bot.',
      parameters: {
        type: 'object',
        properties: {
          radius: {
            type: 'integer',
            minimum: 4,
            maximum: 64,
            default: 32,
            description: 'Search radius in loaded blocks (4 to 64). Explore to load more terrain.',
          },
        },
        additionalProperties: false,
      },
      async execute({ radius = 32 }, { bot }) {
        const pos = bot.entity.position;
        const interestingBlockNames = [
          'oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log',
          'coal_ore', 'deepslate_coal_ore', 'iron_ore', 'deepslate_iron_ore',
          'copper_ore', 'gold_ore', 'diamond_ore', 'deepslate_diamond_ore',
          'crafting_table', 'furnace', 'blast_furnace', 'chest', 'barrel', 'water', 'lava',
          'oak_door', 'spruce_door', 'birch_door', 'dark_oak_door', 'white_bed', 'red_bed',
        ];
        const blockCounts = {};
        const notableBlocks = [];

        const interestingIds = new Set(
          interestingBlockNames
            .map((name) => bot.registry.blocksByName[name]?.id)
            .filter((id) => id !== undefined)
        );

        const foundPositions = bot.findBlocks({
          matching: (blk) => interestingIds.has(blk.type),
          maxDistance: radius,
          count: 80,
        });

        for (const vec of foundPositions) {
          const blk = bot.blockAt(vec);
          if (!blk) continue;
          blockCounts[blk.name] = (blockCounts[blk.name] || 0) + 1;
          if (
            [
              'crafting_table',
              'furnace',
              'chest',
              'barrel',
              'iron_ore',
              'diamond_ore',
              'coal_ore',
              'oak_door',
              'spruce_door',
              'birch_door',
              'white_bed',
              'red_bed',
            ].includes(blk.name)
          ) {
            if (notableBlocks.length < 20) {
              notableBlocks.push({
                name: blk.name,
                x: vec.x,
                y: vec.y,
                z: vec.z,
                distance: Number(pos.distanceTo(vec).toFixed(1)),
              });
            }
          }
        }

        const nearbyEntities = [];
        for (const entity of Object.values(bot.entities || {})) {
          if (!entity || entity === bot.entity || !entity.position) continue;
          const dist = pos.distanceTo(entity.position);
          if (dist > radius) continue;
          nearbyEntities.push({
            id: entity.id,
            name: entity.username || entity.name || entity.displayName || 'entity',
            type: entity.type,
            distance: Number(dist.toFixed(1)),
            position: {
              x: Math.round(entity.position.x * 10) / 10,
              y: Math.round(entity.position.y * 10) / 10,
              z: Math.round(entity.position.z * 10) / 10,
            },
          });
        }
        nearbyEntities.sort((a, b) => a.distance - b.distance);

        const groundBlock = bot.blockAt(pos.offset(0, -1, 0));

        return {
          ok: true,
          position: {
            x: Math.round(pos.x * 10) / 10,
            y: Math.round(pos.y * 10) / 10,
            z: Math.round(pos.z * 10) / 10,
          },
          standingOn: groundBlock?.name || 'unknown',
          radius,
          nearbyBlockSummary: blockCounts,
          notableBlocks,
          nearbyEntities: nearbyEntities.slice(0, 20),
        };
      },
    },
    {
      name: 'look_snapshot',
      category: 'perception',
      description: 'Fast compact visual spatial snapshot around the bot: first-person ASCII camera view (raycasted forward view with distance shading and entities), top-down North-up grid map (walls, pits, drops, water, lava, logs, stations, hostiles, animals, items), front vertical cross-section slice, cardinal exit status, skyLight/inCave flag, and entity LOS list. Use when stuck, navigating pits/caves, or inspecting tight surroundings.',
      parameters: {
        type: 'object',
        properties: {
          radius: {
            type: 'integer',
            minimum: 3,
            maximum: 12,
            default: 7,
            description: 'Half-width of the top-down grid map (default 7 -> 15x15 grid).',
          },
        },
        additionalProperties: false,
      },
      async execute({ radius = 7 }, { bot }) {
        return buildSpatialSnapshot(bot, { radius });
      },
    },
    {
      name: 'inspect_block',
      category: 'perception',
      description: 'Inspect the exact block and properties at coordinates (x, y, z).',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute({ x, y, z }, { bot }) {
        const vec = new Vec3(x, y, z);
        const block = bot.blockAt(vec);
        if (!block) {
          return {
            ok: false,
            errorCode: 'CHUNK_NOT_LOADED',
            error: `Block at (${x}, ${y}, ${z}) is outside loaded chunks.`,
          };
        }
        const protectedInfo = memoryManager ? memoryManager.isProtectedPosition(vec) : { protected: false };
        return {
          ok: true,
          position: { x, y, z },
          name: block.name,
          displayName: block.displayName,
          diggable: block.diggable,
          hardness: block.hardness,
          boundingBox: block.boundingBox,
          canDig: bot.canDigBlock(block),
          protected: protectedInfo.protected,
          protectionReason: protectedInfo.reason || null,
        };
      },
    },
    {
      name: 'inspect_blocks',
      category: 'perception',
      description: 'Inspect up to 32 exact block coordinates in ONE call. Prefer this over multiple inspect_block calls for walls, columns or confirmed repair targets.',
      parameters: { type: 'object', properties: { positions: { type: 'array', minItems: 1, maxItems: 32,
        items: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } }, required: ['x', 'y', 'z'], additionalProperties: false } } }, required: ['positions'], additionalProperties: false },
      async execute({ positions }, { bot }) {
        const blocks = positions.map(position => {
          const pos = new Vec3(position.x, position.y, position.z);
          const block = bot.blockAt(pos);
          return { position, loaded: Boolean(block), name: block?.name || null, properties: block?.getProperties?.() || {},
            protected: memoryManager?.isProtectedPosition(pos)?.protected || false };
        });
        return { ok: true, blocks, unloadedCount: blocks.filter(b => !b.loaded).length };
      },
    },
    {
      name: 'scan_structure',
      category: 'perception',
      description:
        'Scan a building in 3D. Supplied min/max bounds are always honored; omitted bounds are inferred within the supplied footprint. Returns exact rescanArgs, structured defect coordinates, layer maps, wall/roof completeness, stations, and debris.',
      parameters: {
        type: 'object',
        properties: {
          centerX: { type: 'integer', description: 'Optional center X near target structure (defaults to bot X).' },
          centerY: { type: 'integer', description: 'Optional center Y near target structure (defaults to bot Y).' },
          centerZ: { type: 'integer', description: 'Optional center Z near target structure (defaults to bot Z).' },
          searchRadius: { type: 'integer', minimum: 4, maximum: 24, default: 14 },
          minX: { type: 'integer' },
          minY: { type: 'integer' },
          minZ: { type: 'integer' },
          maxX: { type: 'integer' },
          maxY: { type: 'integer' },
          maxZ: { type: 'integer' },
          maxLayers: { type: 'integer', minimum: 1, maximum: 12, default: 8 },
        },
        additionalProperties: false,
      },
      async execute(args, { bot, task }) {
        let bounds = null;
        const hasExplicitBounds =
          args.minX !== undefined &&
          args.minY !== undefined &&
          args.minZ !== undefined &&
          args.maxX !== undefined &&
          args.maxY !== undefined &&
          args.maxZ !== undefined;

        if (hasExplicitBounds) {
          bounds = {
            minX: args.minX,
            minY: args.minY,
            minZ: args.minZ,
            maxX: args.maxX,
            maxY: args.maxY,
            maxZ: args.maxZ,
          };
        } else {
          const detected = detectStructureBounds(bot, {
            ...args,
            centerX: args.centerX,
            centerY: args.centerY,
            centerZ: args.centerZ,
            searchRadius: args.searchRadius ?? 14,
          });
          if (!detected.ok) {
            return detected;
          }
          bounds = { ...detected.bounds };
          for (const key of ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ']) {
            if (args[key] !== undefined) bounds[key] = args[key];
          }
        }

        for (const [min, max, limit] of [['minX', 'maxX', 64], ['minY', 'maxY', 64], ['minZ', 'maxZ', 64]]) {
          if (bounds[min] > bounds[max] || bounds[max] - bounds[min] + 1 > limit) {
            return {
              ok: false,
              errorCode: 'INVALID_STRUCTURE_BOUNDS',
              error: `Invalid ${min}/${max}: supply ordered bounds spanning at most ${limit} blocks.`,
              bounds,
            };
          }
        }
        const result = scanStructureRegion(bot, bounds, { maxLayers: args.maxLayers ?? 12 });
        const project = memoryManager?.projects?.get(task?.progress?.projectId);
        if (project && result.damageReport && !scanCoversProject(result, project)) result.damageReport = { ...result.damageReport, enclosureIntact: result.damageReport.isIntact, isIntact: false, overallVerdict: 'PARTIAL_SCAN', issues: [...result.damageReport.issues, 'Scan bounds cover only part of the saved build. Use the full project bounds for completion verification.'] };
        const savedStructure = memoryManager?.findConstructedStructureNear?.({
          dimension: bot.game?.dimension || 'overworld',
          min: { x: bounds.minX, y: bounds.minY, z: bounds.minZ },
          max: { x: bounds.maxX, y: bounds.maxY, z: bounds.maxZ },
        }) || null;
        const exactBlueprintDiff = savedStructure ? computeSavedBlueprintRepairDiff(bot, savedStructure) : null;
        return {
          ...result,
          ...(exactBlueprintDiff
            ? { repairMode: 'exact_repair', repairConfidence: exactBlueprintDiff.confidence, exactBlueprintDiff }
            : {}),
          boundsSource: hasExplicitBounds ? 'explicit' : Object.keys(args).some((key) => /^(min|max)[XYZ]$/.test(key)) ? 'mixed' : 'detected',
          inferredBounds: Object.keys(bounds).filter((key) => args[key] === undefined),
          rescanArgs: { minX: bounds.minX, maxX: bounds.maxX, minY: bounds.minY, maxY: bounds.maxY, minZ: bounds.minZ, maxZ: bounds.maxZ },
        };
      },
    },
    {
      name: 'find_nearest_block',
      category: 'perception',
      description: 'Search nearby terrain for one or more block types (e.g. oak_log, iron_ore, stone, chest).',
      parameters: {
        type: 'object',
        properties: {
          blockType: {
            type: 'string',
            description: 'Block name to find (e.g. oak_log, iron_ore, coal_ore, cobblestone, crafting_table, furnace).',
          },
          maxDistance: {
            type: 'integer',
            minimum: 2,
            maximum: 96,
            default: 48,
          },
          count: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            default: 5,
          },
        },
        required: ['blockType'],
        additionalProperties: false,
      },
      async execute({ blockType, maxDistance = 48, count = 5 }, { bot }) {
        const targetName = normalizeMinecraftName(blockType);
        const candidateNames = [targetName];
        // Automatically include deepslate variant for ores
        if (targetName.endsWith('_ore') && !targetName.startsWith('deepslate_')) {
          candidateNames.push(`deepslate_${targetName}`);
        }

        const ids = candidateNames
          .map((n) => bot.registry.blocksByName[n]?.id)
          .filter((id) => id !== undefined);

        if (ids.length === 0) {
          return {
            ok: false,
            errorCode: 'UNKNOWN_BLOCK_TYPE',
            error: `Unknown Minecraft block type "${blockType}".`,
          };
        }

        const woodSearch = !isCreative(bot) && /_(log|wood|stem|hyphae)$/.test(targetName);
        let positions = bot.findBlocks({
          matching: ids,
          maxDistance,
          count: woodSearch ? Math.max(32, count) : count,
        });

        if (!positions || positions.length === 0) {
          return {
            ok: false,
            errorCode: 'BLOCK_NOT_FOUND',
            error: `No "${targetName}" found within ${maxDistance} blocks.`,
            searchedTypes: candidateNames,
          };
        }

        const botPos = bot.entity.position;
        const approaches = new Map();
        if (woodSearch) {
          positions.sort((a, b) => botPos.distanceTo(a) + Math.max(0, a.y - botPos.y - 3) * 8 -
            botPos.distanceTo(b) - Math.max(0, b.y - botPos.y - 3) * 8);
          positions = positions.filter(p => {
            if (navigationFailure(bot, 'harvest', p) || p.y - botPos.y > 7) return false;
            const direct = logReachableFrom(bot, p);
            const stand = direct ? botPos.floored() : logApproaches(bot, p)[0];
            if (!stand) return false;
            approaches.set(p.toString(), { x: stand.x, y: stand.y, z: stand.z });
            return true;
          }).slice(0, count);
          if (!positions.length) return { ok: false, errorCode: 'NO_REACHABLE_BLOCKS', searchedTypes: candidateNames,
            error: 'Logs were detected, but none has usable mining footing near your elevation or their approaches recently failed. Find a different trunk or a different cave exit; do not move directly to canopy coordinates.' };
        }
        const matches = positions.map((p) => {
          const blk = bot.blockAt(p);
          return {
            name: blk?.name || targetName,
            x: p.x,
            y: p.y,
            z: p.z,
            distance: Number(botPos.distanceTo(p).toFixed(2)),
            ...(woodSearch ? { approachPosition: approaches.get(p.toString()), suggestedTool: 'mine_block' } : {}),
          };
        });

        if (memoryManager && matches.length > 0) {
          memoryManager.recordResourceDeposit({
            resourceType: targetName,
            dimension: bot.game?.dimension || 'overworld',
            x: matches[0].x,
            y: matches[0].y,
            z: matches[0].z,
            estimatedCount: matches.length,
          });
        }

        return {
          ok: true,
          blockType: targetName,
          countFound: matches.length,
          nearest: matches[0],
          matches,
        };
      },
    },
    {
      name: 'find_nearest_entity',
      category: 'perception',
      description: 'Find the nearest entity (hostile mob, passive mob, player, dropped item, or specific entity name).',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['any', 'hostile', 'passive', 'player', 'item'],
            default: 'any',
          },
          entityName: {
            type: 'string',
            description: 'Optional exact entity or player name (e.g. zombie, cow, creeper).',
          },
          maxDistance: {
            type: 'number',
            minimum: 1,
            maximum: 96,
            default: 32,
          },
        },
        additionalProperties: false,
      },
      async execute({ category = 'any', entityName, maxDistance = 32 }, { bot }) {
        const targetName = entityName ? normalizeMinecraftName(entityName) : null;
        const botPos = bot.entity.position;
        const matches = [];

        for (const e of Object.values(bot.entities || {})) {
          if (!e || e === bot.entity || !e.position) continue;
          const dist = botPos.distanceTo(e.position);
          if (dist > maxDistance) continue;

          const name = normalizeMinecraftName(e.username || e.name || '');
          if (targetName && name !== targetName) continue;

          const isHostile = e.type === 'hostile' || HOSTILE_MOB_TYPES.has(name);
          const isPlayer = e.type === 'player';
          const isItem = e.name === 'item' || e.type === 'object';

          if (category === 'hostile' && !isHostile) continue;
          if (category === 'player' && !isPlayer) continue;
          if (category === 'item' && !isItem) continue;
          if (category === 'passive' && (isHostile || isPlayer || isItem)) continue;

          matches.push({
            id: e.id,
            name: e.username || e.name || 'entity',
            type: e.type,
            distance: Number(dist.toFixed(2)),
            position: {
              x: Math.round(e.position.x * 100) / 100,
              y: Math.round(e.position.y * 100) / 100,
              z: Math.round(e.position.z * 100) / 100,
            },
          });
        }

        matches.sort((a, b) => a.distance - b.distance);
        if (matches.length === 0) {
          return {
            ok: false,
            errorCode: 'ENTITY_NOT_FOUND',
            error: `No matching ${entityName || category} entity found within ${maxDistance} blocks.`,
          };
        }

        return {
          ok: true,
          nearest: matches[0],
          matches: matches.slice(0, 10),
        };
      },
    },
    {
      name: 'get_nearby_players',
      category: 'perception',
      description: 'List players currently online and whether they are within visible range with coordinates.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(_args, { bot }) {
        const botPos = bot.entity.position;
        const players = [];

        for (const [username, player] of Object.entries(bot.players || {})) {
          if (username === bot.username) continue;
          const entity = player?.entity;
          const entry = {
            username,
            inRange: Boolean(entity),
            ping: player?.ping ?? null,
            distance: entity ? Number(botPos.distanceTo(entity.position).toFixed(2)) : null,
            position: entity
              ? {
                  x: Math.round(entity.position.x * 100) / 100,
                  y: Math.round(entity.position.y * 100) / 100,
                  z: Math.round(entity.position.z * 100) / 100,
                }
              : null,
          };
          players.push(entry);

          if (memoryManager) {
            memoryManager.upsertPlayer({
              username,
              position: entity?.position || null,
            });
          }
        }

        return {
          ok: true,
          count: players.length,
          players,
        };
      },
    },
  ];
}

module.exports = {
  createPerceptionTools,
  buildSpatialSnapshot,
};
