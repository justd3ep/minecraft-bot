'use strict';

// Original full-block cabin shell; no third-party build artwork is bundled.
const fs = require('fs/promises');
const path = require('path');
const { Vec3 } = require('vec3');
const { Schematic } = require('prismarine-schematic');

async function main() {
  const version = '1.21.11';
  const mc = require('minecraft-data')(version);
  const size = new Vec3(7, 7, 9);
  const palette = ['air', 'cobblestone', 'oak_planks', 'spruce_planks', 'glass'];
  const blocks = Array(size.x * size.y * size.z).fill(0);
  const set = (x, y, z, name) => { blocks[(y * size.z + z) * size.x + x] = palette.indexOf(name); };
  for (let x = 1; x <= 5; x++) for (let z = 1; z <= 7; z++) {
    set(x, 0, z, 'cobblestone');
    for (let y = 1; y <= 3; y++) {
      if (x === 1 || x === 5 || z === 1 || z === 7) {
        const doorway = x === 3 && z === 1 && y <= 2;
        const window = y === 2 && ((z === 4 && (x === 1 || x === 5)) || (x === 3 && z === 7));
        if (!doorway) set(x, y, z, window ? 'glass' : 'oak_planks');
      }
    }
  }
  for (let x = 0; x < 7; x++) {
    const roofY = 3 + Math.min(x, 6 - x);
    for (let z = 0; z < 9; z++) set(x, roofY, z, 'spruce_planks');
    if (x >= 1 && x <= 5) for (let y = 4; y < roofY; y++) {
      set(x, y, 1, 'oak_planks'); set(x, y, 7, 'oak_planks');
    }
  }
  const schematic = new Schematic(version, size, new Vec3(0, 0, 0), palette.map(n => mc.blocksByName[n].defaultState), blocks);
  const folder = path.resolve(__dirname, '../schematics');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'starter-cabin.schem'), await schematic.write());
  console.log('Created starter-cabin.schem: 7x9 footprint, 7 high, stepped roof, open doorway.');
}

main().catch(err => { console.error(err.message); process.exitCode = 1; });
