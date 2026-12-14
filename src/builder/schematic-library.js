'use strict';

const fs = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const nbt = require('prismarine-nbt');
const { Schematic } = require('prismarine-schematic');
const { blockStateToSurvivalItem } = require('./skill-adapter');

const LIBRARY = path.resolve(__dirname, '../../schematics');
const AIR = new Set(['air', 'cave_air', 'void_air']);

async function loadSchematic(filename, version) {
  if (!/^[a-zA-Z0-9_-]+\.schem$/.test(filename)) throw new Error('Choose a .schem filename from the local schematics library.');
  const root = await fs.realpath(LIBRARY);
  const file = await fs.realpath(path.join(root, filename));
  if (path.dirname(file) !== root) throw new Error('Schematic must be inside the local library.');
  if ((await fs.stat(file)).size > 4 * 1024 * 1024) throw new Error('Schematic file exceeds 4 MiB.');
  let bytes = await fs.readFile(file);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = zlib.gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 });
  const tree = nbt.parseUncompressed(bytes);
  let data = nbt.simplify(tree);
  if (data.Schematic) data = data.Schematic;
  if (![2, 3].includes(data.Version)) throw new Error('Supported format: WorldEdit Sponge .schem v2 or v3. Export legacy/Litematica files to this format first.');
  const { Width: width, Height: height, Length: length } = data;
  if (![width, height, length].every(n => Number.isInteger(n) && n > 0 && n <= 64) || width * height * length > 32768) {
    throw new Error('Schematic dimensions exceed the supported 64-axis / 32768-volume limit.');
  }
  const palette = data.Version === 3 ? data.Blocks?.Palette : data.Palette;
  const blockData = data.Version === 3 ? data.Blocks?.Data : data.BlockData;
  if (!palette || !blockData) throw new Error('Schematic palette or block data is missing.');
  const mc = require('minecraft-data')(version);
  if (!mc) throw new Error(`Unsupported Minecraft version ${version}.`);
  for (const state of Object.keys(palette)) {
    const name = state.split('[')[0].replace(/^minecraft:/, '');
    if (!mc.blocksByName[name]) throw new Error(`Unsupported block ${name}; no material substitutions are allowed.`);
  }
  // The published PrismarineJS reader handles v2. Normalize the v3 container
  // using Sponge's spec, preserving the exact palette and Y/Z/X block data.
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
    // Survival placement currently cannot control facing, stair half/shape,
    // waterlogging, multipart blocks or NBT. Refuse before changing the world.
    if (Object.keys(properties).length || block.boundingBox !== 'block' || !mc.itemsByName[block.name] || /^(sand|red_sand|gravel|.*_concrete_powder)$/.test(block.name)) unsupported.add(block.name);
    blocks.push({
      ...cell,
      properties,
      item: item.item,
      ...(properties.type === 'double' ? { itemCount: 2 } : {}),
      skipPlacement: item.skipPlacement,
    });
  });
  if ((data.Entities?.length || 0) || (data.BlockEntities?.length || 0) || (data.Blocks?.BlockEntities?.length || 0)) unsupported.add('entity or block-entity data');
  return { name: filename, template: 'schematic', source: 'WorldEdit Sponge / PrismarineJS', dimensions: { width, height, length }, blocks, air, unsupported: [...unsupported] };
}

function matchesBlock(actual, expected, { ignoreProperties = false, placement = false } = {}) {
  if (!actual || actual.name !== expected.block) return false;
  if (ignoreProperties) return true;
  const properties = expected.properties || parseProperties(expected.rawBlockState);
  const found = actual.getProperties?.() || {};
  return Object.entries(properties).every(([key, value]) => {
    // These properties are computed from neighbors, which may be placed later.
    // Only placement checks defer them; final verification remains exact.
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

module.exports = { LIBRARY, loadSchematic, matchesBlock, parseProperties, AIR };
