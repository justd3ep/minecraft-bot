'use strict';

/**
 * Adapter bridging the ESM wzhaoMS/minecraft-builder-skill generators,
 * Structure model, rotation transforms, and lint validation into our
 * CommonJS autonomous Minecraft bot.
 */

let _cachedModules = null;

async function loadSkillModules() {
  if (_cachedModules) return _cachedModules;
  const [generators, lint, blockstate, blockinfo, structure] = await Promise.all([
    import('./vendor/generators/index.js'),
    import('./vendor/core/lint.js'),
    import('./vendor/core/blockstate.js'),
    import('./vendor/core/blockinfo.js'),
    import('./vendor/core/structure.js'),
  ]);
  _cachedModules = { generators, lint, blockstate, blockinfo, structure };
  return _cachedModules;
}

const SKILL_GENERATOR_NAMES = [
  'arch',
  'bench',
  'box',
  'bridge',
  'castle',
  'city',
  'cone',
  'cylinder',
  'dome',
  'fountain',
  'house',
  'lamppost',
  'lighthouse',
  'obelisk',
  'pyramid',
  'road',
  'skyscraper',
  'sphere',
  'text',
  'tower',
  'tree',
  'wall',
  'windmill',
];

const ITEM_OVERRIDES = {
  wall_torch: 'torch',
  soul_wall_torch: 'soul_torch',
  redstone_wall_torch: 'redstone_torch',
  copper_wall_torch: 'copper_torch',
  redstone_wire: 'redstone',
  water: 'water_bucket',
  lava: 'lava_bucket',
  tripwire: 'string',
  cocoa: 'cocoa_beans',
  wheat: 'wheat_seeds',
  carrots: 'carrot',
  potatoes: 'potato',
  beetroots: 'beetroot_seeds',
  pumpkin_stem: 'pumpkin_seeds',
  melon_stem: 'melon_seeds',
  sweet_berry_bush: 'sweet_berries',
  cave_vines: 'glow_berries',
  bamboo_sapling: 'bamboo',
  kelp_plant: 'kelp',
  tall_seagrass: 'seagrass',
  water_cauldron: 'cauldron',
  lava_cauldron: 'cauldron',
  powder_snow_cauldron: 'cauldron',
};

function blockStateToSurvivalItem(blockName, props = {}) {
  // Upper door half & head half of bed are placed automatically when placing lower/foot
  if (props.half === 'upper' || props.part === 'head') {
    return { item: null, skipPlacement: true };
  }
  if (ITEM_OVERRIDES[blockName]) {
    return { item: ITEM_OVERRIDES[blockName], skipPlacement: false };
  }
  if (/_wall_sign$/.test(blockName)) {
    return { item: blockName.replace('_wall_sign', '_sign'), skipPlacement: false };
  }
  if (/_wall_hanging_sign$/.test(blockName)) {
    return { item: blockName.replace('_wall_hanging_sign', '_hanging_sign'), skipPlacement: false };
  }
  if (/_wall_banner$/.test(blockName)) {
    return { item: blockName.replace('_wall_banner', '_banner'), skipPlacement: false };
  }
  if (/_wall_head$|_wall_skull$/.test(blockName)) {
    return { item: blockName.replace('_wall_', '_'), skipPlacement: false };
  }
  if (/_wall_fan$/.test(blockName)) {
    return { item: blockName.replace('_wall_fan', '_fan'), skipPlacement: false };
  }
  if (/^potted_/.test(blockName)) {
    return { item: 'flower_pot', skipPlacement: false };
  }
  return { item: blockName, skipPlacement: false };
}

/**
 * Map generic building arguments (e.g. length, wallMaterial, roofMaterial)
 * into the exact parameter schema expected by each builder-skill generator.
 */
function mapArgsToGeneratorParams(gen, rawSpec = {}) {
  const paramSpecs = gen.params || {};
  const merged = { ...(rawSpec.params || {}), ...rawSpec };
  const resolved = {};

  const assignIfSupported = (key, value) => {
    if (value === undefined || value === null || value === '') return;
    if (key in paramSpecs && resolved[key] === undefined) {
      resolved[key] = value;
    }
  };

  // Direct matching params first
  for (const key of Object.keys(paramSpecs)) {
    if (merged[key] !== undefined && merged[key] !== '') {
      resolved[key] = merged[key];
    }
  }

  // Friendly aliases from our existing blueprint tool schema
  assignIfSupported('depth', merged.length);
  assignIfSupported('width', merged.length);
  assignIfSupported('wall', merged.wallMaterial || merged.material);
  assignIfSupported('material', merged.wallMaterial || merged.floorMaterial);
  assignIfSupported('floor', merged.floorMaterial);
  assignIfSupported('floorMaterial', merged.floorMaterial);
  assignIfSupported('roof', merged.roofMaterial);
  assignIfSupported('roofMaterial', merged.roofMaterial);
  assignIfSupported('glass', merged.windowMaterial);
  assignIfSupported('door', merged.doorMaterial);
  assignIfSupported('windows', merged.includeWindows);
  assignIfSupported('lights', merged.includeTorch);
  assignIfSupported('body', merged.wallMaterial || merged.material);
  assignIfSupported('block', merged.material || merged.wallMaterial);

  return resolved;
}

async function listSkillGenerators() {
  const { generators } = await loadSkillModules();
  return generators.listGenerators().map((g) => ({
    name: g.name,
    description: g.description || '',
    params: Object.entries(g.params || {}).map(([key, spec]) => ({
      name: key,
      type: spec.type,
      default: spec.default,
      values: spec.values || undefined,
      min: spec.min,
      max: spec.max,
      description: spec.description || '',
    })),
  }));
}

async function generateSkillBlueprint(generatorName, spec = {}, version = '1.21.11') {
  const { generators, lint, blockstate, blockinfo, structure } = await loadSkillModules();
  const cleanName = String(generatorName || '').trim().toLowerCase();
  const gen = generators.getGenerator(cleanName);
  if (!gen) {
    throw new Error(
      `Unknown builder generator "${generatorName}". Available: ${SKILL_GENERATOR_NAMES.join(', ')}`
    );
  }

  const mappedParams = mapArgsToGeneratorParams(gen, spec);
  const ctxOpts = {};
  if (spec.seed !== undefined) ctxOpts.seed = Number(spec.seed) || 1;
  if (version) ctxOpts.version = version;

  let struct = generators.runGenerator(cleanName, mappedParams, ctxOpts);

  // Rotate if facing is requested (unless the generator already handled facing internally like text)
  if (spec.facing && !('facing' in (gen.params || {}))) {
    const rotated = new structure.Structure({ name: struct.name, description: struct.description });
    rotated.place(struct, 0, 0, 0, { facing: String(spec.facing).toLowerCase() });
    struct = rotated;
  }

  struct = struct.normalized();
  const lintReport = lint.lintStructure(struct, { fix: true, version });
  const bounds = struct.bounds();
  const blocks = [];
  const air = [];

  struct.forEach((x, y, z, rawState) => {
    if (blockstate.isAir(rawState)) { air.push({ dx: x, dy: y, dz: z, block: 'air' }); return; }
    const parsed = blockstate.parseBlock(rawState);
    const { item, skipPlacement } = blockStateToSurvivalItem(parsed.name, parsed.props);
    const phase = blockinfo.placementPhase(rawState);
    blocks.push({
      dx: x,
      dy: y,
      dz: z,
      block: parsed.name,
      rawBlockState: rawState,
      item,
      skipPlacement,
      phase,
    });
  });

  const dims = bounds
    ? { width: bounds.size[0], height: bounds.size[1], length: bounds.size[2] }
    : { width: 1, height: 1, length: 1 };

  return {
    name: spec.name || `${cleanName}_${dims.width}x${dims.length}`,
    template: cleanName,
    source: 'minecraft-builder-skill',
    dimensions: dims,
    lint: {
      ok: lintReport.ok,
      fixes: lintReport.fixes?.length || 0,
      warnings: lintReport.warnings?.length || 0,
      errors: lintReport.errors?.length || 0,
    },
    blocks,
    air,
  };
}

module.exports = {
  SKILL_GENERATOR_NAMES,
  loadSkillModules,
  listSkillGenerators,
  generateSkillBlueprint,
  blockStateToSurvivalItem,
};
