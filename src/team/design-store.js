'use strict';

const fs = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const { canonical, digest, fault } = require('./protocol');
const { cellKey } = require('./reservations');
const { AIR, policy, defaults, pairPosition } = require('./placement-policy');

function transform(x, z, properties, width, length, rotation, mirror) {
  const p = { ...properties };
  let facing = p.facing;
  if (mirror === 'x') {
    x = width - 1 - x;
    if (facing === 'east') facing = 'west'; else if (facing === 'west') facing = 'east';
    if (p.hinge) p.hinge = p.hinge === 'left' ? 'right' : 'left';
    if (p.shape?.endsWith('_left')) p.shape = p.shape.replace('_left', '_right');
    else if (p.shape?.endsWith('_right')) p.shape = p.shape.replace('_right', '_left');
    if (p.type === 'left') p.type = 'right'; else if (p.type === 'right') p.type = 'left';
    [p.east, p.west] = [p.west, p.east];
  }
  const turns = rotation / 90;
  const directions = ['north', 'east', 'south', 'west'];
  if (directions.includes(facing)) p.facing = directions[(directions.indexOf(facing) + turns) % 4];
  if (turns % 2 && ['x', 'z'].includes(p.axis)) p.axis = p.axis === 'x' ? 'z' : 'x';
  const connections = Object.fromEntries(directions.filter((d) => p[d] !== undefined).map((d) => [d, p[d]]));
  for (const d of Object.keys(connections)) delete p[d];
  for (const [d, value] of Object.entries(connections)) p[directions[(directions.indexOf(d) + turns) % 4]] = value;
  if (turns === 1) [x, z] = [length - 1 - z, x];
  if (turns === 2) [x, z] = [width - 1 - x, length - 1 - z];
  if (turns === 3) [x, z] = [z, width - 1 - x];
  return { x, z, properties: Object.fromEntries(Object.entries(p).filter(([, value]) => value !== undefined)) };
}

async function sourceBlueprint(source, version) {
  if (source.kind === 'blueprint') {
    const { BlueprintEngine } = require('../planning/blueprint-engine');
    const blueprint = await BlueprintEngine.resolveBlueprint(source.spec || {}, version);
    return { blueprint, sourceDigest: digest(canonical(source)), source: { kind: source.kind, spec: source.spec || {} } };
  }
  if (source.kind === 'cells') {
    if (source.blueprint?.entities?.length || source.blueprint?.blockEntities?.length || source.blueprint?.blocks?.some((entry) => entry.nbt)) throw fault(400, 'UNSUPPORTED_NBT', 'Explicit cell designs cannot silently discard entity data.');
    return { blueprint: source.blueprint, sourceDigest: digest(canonical(source.blueprint)), source: { kind: 'cells' } };
  }
  if (source.kind !== 'schematic' || !/^[a-zA-Z0-9_-]+\.(schem|nbt|litematic)$/.test(source.filename || '')) throw fault(400, 'INVALID_SOURCE', 'Choose a blueprint, explicit cells, or a supported local schematic filename.');
  const { LIBRARY, parseSchematicBuffer } = require('../builder/schematic-library');
  const root = await fs.realpath(LIBRARY);
  const file = await fs.realpath(path.join(root, source.filename));
  if (path.dirname(file) !== root) throw fault(400, 'INVALID_SOURCE', 'Schematic must be inside the boss library.');
  if ((await fs.stat(file)).size > 4 * 1024 * 1024) throw fault(400, 'SOURCE_TOO_LARGE', 'Schematic exceeds 4 MiB.');
  const bytes = await fs.readFile(file);
  const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? zlib.gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 }) : bytes;
  const nbt = require('prismarine-nbt');
  let tree = nbt.simplify(nbt.parseUncompressed(raw));
  if (tree.Schematic) tree = tree.Schematic;
  if ([tree.Entities, tree.entities, tree.TileEntities, tree.BlockEntities, tree.Blocks?.BlockEntities].some((entries) => entries?.length)) throw fault(400, 'UNSUPPORTED_NBT', 'Entity and block-entity data are not supported in team imports.');
  // The existing standalone legacy/multi-region parser is permissive. Team
  // imports must never silently omit regions, missing palette cells, or NBT.
  if (tree.Regions) {
    const regions = Object.values(tree.Regions);
    const r = regions[0];
    if (regions.length !== 1 || !['x', 'y', 'z'].every((axis) => Number.isInteger(r.Size?.[axis]) && r.Size[axis] > 0 && !r.Position?.[axis])) throw fault(400, 'UNSUPPORTED_SOURCE', 'Only a single positive, origin-aligned Litematica region is supported.');
    const volume = r.Size.x * r.Size.y * r.Size.z;
    const bits = Math.max(2, Math.ceil(Math.log2(Math.max(2, r.BlockStatePalette?.length || 0))));
    if (!r.BlockStatePalette?.length || (r.BlockStates?.length || 0) * 64 < volume * bits) throw fault(400, 'INVALID_SOURCE', 'Litematica block data is truncated.');
    const indices = require('../builder/schematic-library').decodeLitematicaBlockStates(r.BlockStates, volume, r.BlockStatePalette.length);
    if (indices.some((index) => !r.BlockStatePalette[index])) throw fault(400, 'INVALID_SOURCE', 'Litematica references a missing palette entry.');
  }
  if (Array.isArray(tree.blocks)) for (const block of tree.blocks) {
    if (!tree.palette?.[block.state]) throw fault(400, 'INVALID_SOURCE', 'Structure references a missing palette entry.');
  }
  const blueprint = await parseSchematicBuffer(source.filename, bytes, version);
  if (blueprint.compatibility?.hasEntitiesOrNbt || blueprint.unsupported?.some((value) => /entity data/.test(value))) throw fault(400, 'UNSUPPORTED_NBT', 'Entity and block-entity contents need an explicit adapter; import was stopped.');
  return { blueprint, sourceDigest: digest(bytes), source: { kind: 'schematic', filename: source.filename } };
}

async function compileDesign(input, world, loader = sourceBlueprint) {
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(input?.projectId || '') || !input.origin || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(input.origin[axis]) && Math.abs(input.origin[axis]) < 29999900)) throw fault(400, 'INVALID_DESIGN', 'Specify a project ID and exact integer origin.');
  const rotation = input.rotation ?? 0;
  const mirror = input.mirror || 'none';
  if (![0, 90, 180, 270].includes(rotation) || !['none', 'x'].includes(mirror)) throw fault(400, 'INVALID_TRANSFORM', 'Rotation must be 0/90/180/270 and mirror none/x.');
  if (!world.version) throw fault(400, 'VERSION_REQUIRED', 'Set MC_VERSION explicitly before importing a team design.');
  if (input.gameMode && input.gameMode !== 'creative') throw fault(400, 'UNSUPPORTED_MODE', 'Team construction currently supports creative mode; survival supply planning is stage 6.');
  const registry = require('minecraft-data')(world.version);
  if (!registry) throw fault(400, 'UNSUPPORTED_VERSION', 'Minecraft registry is unavailable.');
  let loaded;
  try { loaded = await loader(input.source || {}, world.version); }
  catch (error) { if (error.status) throw error; throw fault(400, 'SOURCE_IMPORT_FAILED', error.message); }
  const { blueprint, sourceDigest, source } = loaded;
  if (blueprint?.lint?.errors) throw fault(400, 'INVALID_GENERATOR_DESIGN', 'Generator reported unresolved design errors.');
  const d = blueprint?.dimensions;
  if (!d || !['width', 'height', 'length'].every((axis) => Number.isSafeInteger(d[axis]) && d[axis] > 0 && d[axis] <= 128) || d.width * d.height * d.length > 32768) throw fault(400, 'DESIGN_TOO_LARGE', 'Design exceeds 128-axis / 32768-volume limits.');
  const targets = new Map();
  const parseProperties = require('../builder/schematic-library').parseProperties;
  for (const entry of [...(blueprint.blocks || []), ...(blueprint.air || [])]) {
    if (!['dx', 'dy', 'dz'].every((axis, index) => Number.isSafeInteger(entry[axis]) && entry[axis] >= 0 && entry[axis] < [d.width, d.height, d.length][index])) throw fault(400, 'INVALID_DESIGN', 'Source cell is outside its dimensions.');
    const name = String(entry.block || '').replace(/^minecraft:/, '');
    const properties = { ...defaults(registry, name), ...Object.fromEntries(Object.entries(entry.properties || parseProperties(entry.rawBlockState)).map(([key, value]) => [key, String(value)])) };
    const item = policy(registry, name, properties);
    const moved = transform(entry.dx, entry.dz, properties, d.width, d.length, rotation, mirror);
    const target = { x: input.origin.x + moved.x, y: input.origin.y + entry.dy, z: input.origin.z + moved.z, block: name, properties: moved.properties,
      item: item.item || null, skipPlacement: item.skipPlacement };
    if (targets.has(cellKey(target))) throw fault(400, 'DUPLICATE_DESIGN_CELL', 'Design has duplicate cells.');
    targets.set(cellKey(target), target);
  }
  const width = rotation % 180 ? d.length : d.width;
  const length = rotation % 180 ? d.width : d.length;
  for (let y = 0; y < d.height; y++) for (let z = 0; z < length; z++) for (let x = 0; x < width; x++) {
    const target = { x: input.origin.x + x, y: input.origin.y + y, z: input.origin.z + z, block: 'air', properties: {} };
    if (!targets.has(cellKey(target))) targets.set(cellKey(target), target);
  }
  for (const target of targets.values()) {
    const paired = pairPosition(target);
    if (!paired) continue;
    const other = targets.get(cellKey(paired));
    if (!other || other.block !== target.block || other.skipPlacement === target.skipPlacement || other.properties.facing !== target.properties.facing || target.block.endsWith('_door') && other.properties.hinge !== target.properties.hinge) throw fault(400, 'INVALID_PAIR', 'Door/bed halves must be an exact atomic pair.');
  }
  if (!Array.isArray(input.clearCells || []) || (input.clearCells || []).length > 128) throw fault(400, 'INVALID_CLEARING', 'Approve at most 128 exact clear cells per design.');
  const clearCells = (input.clearCells || []).map((c) => {
    if (!targets.has(cellKey(c)) || !['x', 'y', 'z'].every((key) => Number.isSafeInteger(c[key]))) throw fault(400, 'INVALID_CLEARING', 'Approved clear cells must be inside the selected design.');
    return { x: c.x, y: c.y, z: c.z };
  });
  if (input.allowTemporarySupports != null && typeof input.allowTemporarySupports !== 'boolean') throw fault(400, 'INVALID_SUPPORT_POLICY', 'allowTemporarySupports must be a boolean.');
  const plan = { projectId: input.projectId, origin: input.origin, dimensions: { width, height: d.height, length }, rotation, mirror, world,
    gameMode: 'creative', source, sourceDigest, targets: [...targets.values()].sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z), clearCells,
    allowTemporarySupports: input.allowTemporarySupports !== false };
  return { ...plan, designHash: digest(canonical(plan)) };
}

module.exports = { compileDesign, sourceBlueprint, transform };
