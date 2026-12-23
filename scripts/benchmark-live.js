'use strict';

const { performance } = require('node:perf_hooks');
const { defaultConfig, validateConfig } = require('../src/utils/config');
const { createLogger } = require('../src/utils/logger');
const { BotConnectionManager } = require('../src/bot/connection');

async function main() {
  const check = validateConfig(defaultConfig);
  if (!check.valid) throw new Error(check.errors.join(', '));
  const logger = createLogger({ logDir: defaultConfig.logging.dir, level: 'error' });
  const config = { ...defaultConfig, minecraft: { ...defaultConfig.minecraft, reconnectMaxAttempts: 0 } };
  const manager = new BotConnectionManager({ config, logger });
  try {
    const start = performance.now();
    const bot = await manager.connect();
    const connectMs = Math.round(performance.now() - start);
    const origin = bot.entity.position.floored();
    const waitStart = performance.now();
    while (!bot.blockAt(origin) && performance.now() - waitStart < 5000) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const chunksReadyMs = Math.round(performance.now() - waitStart);
    const sampleStart = performance.now();
    let loaded = 0;
    let solid = 0;
    for (let y = -2; y <= 2; y++) {
      for (let z = -2; z <= 2; z++) {
        for (let x = -2; x <= 2; x++) {
          const block = bot.blockAt(origin.offset(x, y, z));
          if (block) loaded++;
          if (block && block.boundingBox === 'block') solid++;
        }
      }
    }
    const sampleMs = Number((performance.now() - sampleStart).toFixed(2));
    const report = {
      benchmark: process.argv.includes('--verify-build') ? 'live_build_preflight' : 'read_only_live_observation',
      serverVersion: bot.version,
      gameMode: bot.game?.gameMode || 'survival',
      connectMs,
      chunksReadyMs,
      sampleCells: 125,
      loadedCells: loaded,
      solidCells: solid,
      sampleMs,
    };

    if (process.argv.includes('--verify-build')) {
      const { loadSchematic } = require('../src/builder/schematic-library');
      const { validateArchitecture } = require('../src/builder/architecture-validator');
      const { BlueprintEngine } = require('../src/planning/blueprint-engine');
      const cabin = await loadSchematic('starter-cabin.schem', bot.version);
      const area = BlueprintEngine.inspectBuildArea(bot, origin.offset(2, 0, 2), cabin);
      report.buildPreflight = {
        schematic: cabin.name,
        compatibility: cabin.compatibility || null,
        architecture: validateArchitecture(cabin),
        suitable: area.suitable,
        airBelowCount: area.airBelowCount,
      };
    }

    if (process.argv.includes('--scoreboard')) {
      const fs = require('node:fs');
      const path = require('node:path');
      const Database = require('better-sqlite3');
      const dbFile = path.resolve(defaultConfig.storage.sqliteDbPath);
      if (fs.existsSync(dbFile)) {
        const db = new Database(dbFile, { readonly: true });
        try {
          const row = db.prepare("SELECT content FROM facts WHERE key='survival_scores_v1'").get();
          const history = row?.content ? JSON.parse(row.content) : [];
          const hasMapTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='explored_chunks'").get());
          const exploration = hasMapTable
            ? db.prepare('SELECT COUNT(*) AS chunks, COALESCE(SUM(has_village), 0) AS villages FROM explored_chunks').get()
            : { chunks: 0, villages: 0 };
          report.scoreboard = {
            latestRun: history[0] || null,
            recentRuns: history.slice(0, 5),
            exploration,
          };
        } finally {
          db.close();
        }
      } else {
        report.scoreboard = { latestRun: null, recentRuns: [] };
      }
    }

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    manager.disconnect();
  }
}

main().then(() => process.exit(0)).catch(err => {
  process.stderr.write(`Live benchmark failed: ${err.message}\n`);
  process.exit(1);
});
