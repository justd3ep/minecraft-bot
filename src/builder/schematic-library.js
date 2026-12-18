'use strict';

const fs = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const nbt = require('prismarine-nbt');
const { Schematic } = require('prismarine-schematic');
const { blockStateToSurvivalItem } = require('./skill-adapter');

const LIBRARY = path.resolve(__dirname, '../../schematics');
const AIR = new Set(['air', 'cave_air', 'void_air']);

const LEGACY_BLOCK_IDS = {
  0: 'air', 1: 'stone', 2: 'grass_block', 3: 'dirt', 4: 'cobblestone', 5: 'oak_planks',
  6: 'oak_sapling', 7: 'bedrock', 12: 'sand', 13: 'gravel', 14: 'gold_ore', 15: 'iron_ore',
  16: 'coal_ore', 17: 'oak_log', 18: 'oak_leaves', 20: 'glass', 24: 'sandstone', 35: 'white_wool',
  41: 'gold_block', 42: 'iron_block', 43: 'smooth_stone_slab', 44: 'stone_slab', 45: 'bricks',
  47: 'bookshelf', 48: 'mossy_cobblestone', 49: 'obsidian', 50: 'torch', 53: 'oak_stairs',
  54: 'chest', 58: 'crafting_table', 61: 'furnace', 64: 'oak_door', 65: 'ladder',
  67: 'cobblestone_stairs', 79: 'ice', 80: 'snow_block', 82: 'clay', 85: 'oak_fence',
  87: 'netherrack', 89: 'glowstone', 95: 'white_stained_glass', 96: 'oak_trapdoor',
  98: 'stone_bricks', 102: 'glass_pane', 107: 'oak_fence_gate', 108: 'brick_stairs',
  109: 'stone_brick_stairs', 112: 'nether_bricks', 114: 'nether_brick_stairs',
  121: 'end_stone', 126: 'oak_slab', 134: 'spruce_stairs', 135: 'birch_stairs',
  136: 'jungle_stairs', 155: 'quartz_block', 156: 'quartz_stairs', 162: 'acacia_log',
  163: 'acacia_stairs', 164: 'dark_oak_stairs', 169: 'sea_lantern',
};

const MOJANG_BLOCK_RENAMES = {
  grass: 'short_grass',
  chain: 'iron_chain',
};

function formatBlockEntry(mc, name, properties = {}, blocks, air, unsupported, pos, hasNbt = false) {
  let cleanName = String(name || 'air').replace(/^minecraft:/, '');
  if (AIR.has(cleanName)) {
    air.push({ dx: pos.x, dy: pos.y, dz: pos.z, block: cleanName });
    return;
  }
  if (!mc.blocksByName[cleanName] && MOJANG_BLOCK_RENAMES[cleanName] && mc.blocksByName[MOJANG_BLOCK_RENAMES[cleanName]]) {
    cleanName = MOJANG_BLOCK_RENAMES[cleanName];
  }
  if (!mc.blocksByName[cleanName]) {
    throw new Error(`Unsupported block ${cleanName}; no material substitutions are allowed.`);
  }
  const propKeys = Object.keys(properties || {});
  const propStr = propKeys.length
    ? `${cleanName}[${propKeys.map((k) => `${k}=${properties[k]}`).join(',')}]`
    : null;
  const item = blockStateToSurvivalItem(cleanName, properties || {});
  const def = mc.blocksByName[cleanName];
  if (propKeys.length || def.boundingBox !== 'block' || !mc.itemsByName[cleanName] || /^(sand|red_sand|gravel|.*_concrete_powder)$/.test(cleanName)) {
    unsupported.add(cleanName);
  }
  if (hasNbt) unsupported.add('block-entity data');
  blocks.push({
    dx: pos.x,
    dy: pos.y,
    dz: pos.z,
    block: cleanName,
    ...(propStr ? { rawBlockState: propStr } : {}),
    properties: properties || {},
    item: item.item,
    ...(properties?.type === 'double' ? { itemCount: 2 } : {}),
    skipPlacement: item.skipPlacement,
  });
}

function buildCompatibilityReport({ filename, format, dimensions, blocks, air, unsupported }) {
  const hasEntities = unsupported.includes('entity data');
  const hasBlockEntities = unsupported.includes('block-entity data');
  return {
    filename,
    format,
    supported: true,
    dimensions,
    volume: dimensions.width * dimensions.height * dimensions.length,
    solidBlockCount: blocks.length,
    airBlockCount: air.length,
    requiresBestEffortInSurvival: unsupported.length > 0,
    hasEntities,
    hasBlockEntities,
    hasEntitiesOrNbt: hasEntities || hasBlockEntities,
    unsupportedStates: unsupported,
  };
}

function decodeLitematicaBlockStates(longArray, volume, paletteLen) {
  const bits = Math.max(2, Math.ceil(Math.log2(Math.max(2, paletteLen))));
  const mask = (1n << BigInt(bits)) - 1n;
  const words = (Array.isArray(longArray) ? longArray : []).map((entry) => {
    if (typeof entry === 'bigint') return BigInt.asUintN(64, entry);
    if (Array.isArray(entry) && entry.length === 2) {
      const hi = BigInt.asUintN(32, BigInt(entry[0]));
      const lo = BigInt.asUintN(32, BigInt(entry[1]));
      return (hi << 32n) | lo;
    }
    return BigInt.asUintN(64, BigInt(entry || 0));
  });
  const indices = new Array(volume).fill(0);
  for (let i = 0; i < volume; i++) {
    const startBit = i * bits;
    const startWord = Math.floor(startBit / 64);
    const bitOffset = startBit % 64;
    if (startWord >= words.length) break;
    let val = (words[startWord] >> BigInt(bitOffset)) & mask;
    if (bitOffset + bits > 64 && startWord + 1 < words.length) {
      const spill = bitOffset + bits - 64;
      const hiBits = (words[startWord + 1] & ((1n << BigInt(spill)) - 1n)) << BigInt(bits - spill);
      val = (val | hiBits) & mask;
    }
    indices[i] = Number(val);
  }
  return indices;
}

async function loadSchematic(filename, version) {
  if (!/^[a-zA-Z0-9_-]+\.(?:schem|nbt|schematic|litematic)$/.test(filename)) {
    throw new Error('Choose a .schem, .nbt, .schematic, or .litematic filename from the local schematics library.');
  }
  const root = await fs.realpath(LIBRARY);
  const file = await fs.realpath(path.join(root, filename));
  if (path.dirname(file) !== root) throw new Error('Schematic must be inside the local library.');
  if ((await fs.stat(file)).size > 4 * 1024 * 1024) throw new Error('Schematic file exceeds 4 MiB.');
  return parseSchematicBuffer(filename, await fs.readFile(file), version);
}

async function parseSchematicBuffer(filename, sourceBytes, version) {
  if (!Buffer.isBuffer(sourceBytes) || sourceBytes.length > 4 * 1024 * 1024) throw new Error('Schematic source must be a buffer of at most 4 MiB.');
  let bytes = sourceBytes;
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = zlib.gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 });
  const tree = nbt.parseUncompressed(bytes);
  let data = nbt.simplify(tree);
  if (data.Schematic && !data.Regions) data = data.Schematic;
  const mc = require('minecraft-data')(version);
  if (!mc) throw new Error(`Unsupported Minecraft version ${version}.`);
  const ext = path.extname(filename).toLowerCase();

  // 1. Vanilla Minecraft Structure (.nbt)
  if (ext === '.nbt' || (Array.isArray(data.size) && Array.isArray(data.palette) && Array.isArray(data.blocks))) {
    const [width, height, length] = (data.size || []).map(Number);
    if (![width, height, length].every((n) => Number.isInteger(n) && n > 0 && n <= 64) || width * height * length > 32768) {
      throw new Error('Structure dimensions exceed the supported 64-axis / 32768-volume limit.');
    }
    const blocks = [];
    const air = [];
    const unsupported = new Set();
    if (Array.isArray(data.entities) && data.entities.length > 0) unsupported.add('entity data');
    for (const cell of data.blocks || []) {
      const [dx, dy, dz] = (cell.pos || [0, 0, 0]).map(Number);
      const palEntry = data.palette[cell.state];
      if (!palEntry) continue;
      formatBlockEntry(mc, palEntry.Name, palEntry.Properties || {}, blocks, air, unsupported, { x: dx, y: dy, z: dz }, Boolean(cell.nbt));
    }
    const dimensions = { width, height, length };
    const result = { name: filename, template: 'schematic', format: 'vanilla_nbt', source: 'Minecraft Structure (.nbt)', dimensions, blocks, air, unsupported: [...unsupported] };
    result.compatibility = buildCompatibilityReport({ filename, format: result.format, ...result });
    return result;
  }

  // 2. Litematica (.litematic)
  if (ext === '.litematic' || data.Regions) {
    const regions = Object.values(data.Regions || {});
    if (regions.length === 0) throw new Error('Litematica file contains no Regions.');
    const region = regions[0];
    const width = Math.abs(Number(region.Size?.x || 0));
    const height = Math.abs(Number(region.Size?.y || 0));
    const length = Math.abs(Number(region.Size?.z || 0));
    if (![width, height, length].every((n) => Number.isInteger(n) && n > 0 && n <= 64) || width * height * length > 32768) {
      throw new Error('Litematica region dimensions exceed the supported 64-axis / 32768-volume limit.');
    }
    const palette = Array.isArray(region.BlockStatePalette) ? region.BlockStatePalette : [];
    const indices = decodeLitematicaBlockStates(region.BlockStates, width * height * length, palette.length);
    const blocks = [];
    const air = [];
    const unsupported = new Set();
    if ((region.Entities?.length || 0) > 0) {
      unsupported.add('entity data');
    }
    if ((region.TileEntities?.length || 0) > 0) {
      unsupported.add('block-entity data');
    }
    for (let y = 0; y < height; y++) {
      for (let z = 0; z < length; z++) {
        for (let x = 0; x < width; x++) {
          const idx = indices[x + z * width + y * width * length] || 0;
          const pal = palette[idx];
          if (!pal) continue;
          formatBlockEntry(mc, pal.Name, pal.Properties || {}, blocks, air, unsupported, { x, y, z }, false);
        }
      }
    }
    const dimensions = { width, height, length };
    const result = { name: filename, template: 'schematic', format: 'litematica', source: 'Litematica (.litematic)', dimensions, blocks, air, unsupported: [...unsupported] };
    result.compatibility = buildCompatibilityReport({ filename, format: result.format, ...result });
    return result;
  }

  // 3. Legacy MCEdit (.schematic)
  if (ext === '.schematic' || (data.Blocks && data.Materials)) {
    const width = Number(data.Width);
    const height = Number(data.Height);
    const length = Number(data.Length);
    if (![width, height, length].every((n) => Number.isInteger(n) && n > 0 && n <= 64) || width * height * length > 32768) {
      throw new Error('Legacy schematic dimensions exceed the supported 64-axis / 32768-volume limit.');
    }
    const blockBytes = Array.from(data.Blocks || []);
    const blocks = [];
    const air = [];
    const unsupported = new Set();
    if ((data.Entities?.length || 0) > 0) {
      unsupported.add('entity data');
    }
    if ((data.TileEntities?.length || 0) > 0) {
      unsupported.add('block-entity data');
    }
    for (let y = 0; y < height; y++) {
      for (let z = 0; z < length; z++) {
        for (let x = 0; x < width; x++) {
          const id = (blockBytes[(y * length + z) * width + x] || 0) & 0xff;
          const legacyName = LEGACY_BLOCK_IDS[id] || mc.blocks?.[id]?.name || null;
          if (!legacyName) continue;
          formatBlockEntry(mc, legacyName, {}, blocks, air, unsupported, { x, y, z }, false);
        }
      }
    }
    const dimensions = { width, height, length };
    const result = { name: filename, template: 'schematic', format: 'mcedit_legacy', source: 'Legacy MCEdit (.schematic)', dimensions, blocks, air, unsupported: [...unsupported] };
    result.compatibility = buildCompatibilityReport({ filename, format: result.format, ...result });
    return result;
  }

  // 4. WorldEdit Sponge (.schem v2/v3)
  if (![2, 3].includes(data.Version)) throw new Error('Supported formats: Sponge .schem (v2/v3), Minecraft .nbt, Litematica .litematic, and legacy .schematic.');
  const { Width: width, Height: height, Length: length } = data;
  if (![width, height, length].every(n => Number.isInteger(n) && n > 0 && n <= 64) || width * height * length > 32768) {
    throw new Error('Schematic dimensions exceed the supported 64-axis / 32768-volume limit.');
  }
  const palette = data.Version === 3 ? data.Blocks?.Palette : data.Palette;
  const blockData = data.Version === 3 ? data.Blocks?.Data : data.BlockData;
  if (!palette || !blockData) throw new Error('Schematic palette or block data is missing.');
  for (const state of Object.keys(palette)) {
    const name = state.split('[')[0].replace(/^minecraft:/, '');
    if (!mc.blocksByName[name]) throw new Error(`Unsupported block ${name}; no material substitutions are allowed.`);
  }
  const normalized = { type: 'compound', name: 'Schematic', value: {
    Version: { type: 'int', value: 2 }, DataVersion: { type: 'int', value: data.DataVersion || 0 },
    Width: { type: 'short', value: width }, Height: { type: 'short', value: height }, Length: { type: 'short', value: length },
    Palette: { type: 'compound', value: Object.fromEntries(Object.entries(palette).map(([k, v]) => [k, { type: 'int', value: v }])) },
    BlockData: { type: 'byteArray', value: blockData },
  } };
  const schematic = await Schematic.read(nbt.writeUncompressed(normalized), version);
  if (schematic.blocks.length !== width * height * length || schematic.blocks.some(i => !Number.isInteger(i) || schematic.palette[i] === undefined)) {
    throw new Error('Invalid schematic block count or palette reference.');
  }
  const blocks = [];
  const air = [];
  const unsupported = new Set();
  await schematic.forEach((block, pos) => {
    const cell = { dx: pos.x, dy: pos.y, dz: pos.z, block: block.name };
    if (AIR.has(block.name)) { air.push(cell); return; }
    const properties = block.getProperties();
    const item = blockStateToSurvivalItem(block.name, properties);
    if (Object.keys(properties).length || block.boundingBox !== 'block' || !mc.itemsByName[block.name] || /^(sand|red_sand|gravel|.*_concrete_powder)$/.test(block.name)) unsupported.add(block.name);
    blocks.push({
      ...cell,
      properties,
      item: item.item,
      ...(properties.type === 'double' ? { itemCount: 2 } : {}),
      skipPlacement: item.skipPlacement,
    });
  });
  if ((data.Entities?.length || 0) || (data.Blocks?.Entities?.length || 0)) unsupported.add('entity data');
  if ((data.BlockEntities?.length || 0) || (data.Blocks?.BlockEntities?.length || 0)) unsupported.add('block-entity data');
  const dimensions = { width, height, length };
  const result = { name: filename, template: 'schematic', format: `sponge_v${data.Version}`, source: 'WorldEdit Sponge / PrismarineJS', dimensions, blocks, air, unsupported: [...unsupported] };
  result.compatibility = buildCompatibilityReport({ filename, format: result.format, ...result });
  return result;
}

function matchesBlock(actual, expected, { ignoreProperties = false, placement = false } = {}) {
  if (!actual || actual.name !== expected.block) return false;
  if (ignoreProperties) return true;
  const properties = expected.properties || parseProperties(expected.rawBlockState);
  const found = actual.getProperties?.() || {};
  return Object.entries(properties).every(([key, value]) => {
    // Neighbor-computed properties (stair corners, fence/wall/pane connections)
    // settle once adjacent blocks exist. Defer them during placement; verify strictly at the end.
    if (placement && isNeighborProperty(expected.block, key)) return true;
    return String(found[key]) === String(value);
  });
}

function isNeighborProperty(block, key) {
  if (block.endsWith('_stairs')) return key === 'shape';
  if (/(?:_fence|_pane|_wall)$/.test(block) || block === 'iron_bars') return ['north', 'south', 'east', 'west', 'up'].includes(key);
  return false;
}

function parseProperties(state) {
  const body = String(state || '').match(/\[([^\]]+)\]/)?.[1];
  return body ? Object.fromEntries(body.split(',').map(pair => pair.split('='))) : {};
}

module.exports = { LIBRARY, loadSchematic, parseSchematicBuffer, decodeLitematicaBlockStates, matchesBlock, parseProperties, AIR };
