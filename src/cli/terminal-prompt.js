'use strict';

const readline = require('readline');
const { summarizeInventory, getEquippedSlots } = require('../tools/inventory');
const { logEvents } = require('../utils/logger');

/**
 * Interactive terminal command/prompt REPL so the user can operate the bot
 * completely from the terminal without running or opening the web UI.
 */
class TerminalPrompt {
  constructor({
    config,
    connectionManager,
    taskManager,
    chatHandler,
    openrouter,
    memoryManager,
    autoLearner,
    experienceBrain,
    skillLoader,
    onExit,
    input = process.stdin,
    output = process.stdout,
  } = {}) {
    this.config = config;
    this.connectionManager = connectionManager;
    this.taskManager = taskManager;
    this.chatHandler = chatHandler;
    this.openrouter = openrouter;
    this.memoryManager = memoryManager;
    this.autoLearner = autoLearner;
    this.experienceBrain = experienceBrain || memoryManager?.experienceBrain || null;
    this.skillLoader = skillLoader;
    this.onExit = onExit;
    this.input = input;
    this.output = output;

    this.rl = null;
    this.started = false;
    this._handlingLine = false;
    this._boundListeners = [];
  }

  start() {
    if (this.started) return;
    this.started = true;

    const botName = this.config?.minecraft?.username || 'AI_Bot';
    this.rl = readline.createInterface({
      input: this.input,
      output: this.output,
      prompt: `${botName}> `,
      terminal: Boolean(this.input.isTTY),
    });

    this._writeBanner();
    this._bindEvents();

    this.rl.on('line', async (rawLine) => {
      const line = String(rawLine || '').trim();
      if (!line) {
        if (this.started) this.rl.prompt();
        return;
      }

      this._handlingLine = true;
      try {
        await this.handleLine(line);
      } catch (err) {
        this.printLine(`[terminal] Error: ${err.message}`);
      } finally {
        this._handlingLine = false;
      }

      if (this.started && this.rl) {
        this.rl.prompt();
      }
    });

    this.rl.on('SIGINT', async () => {
      this.printLine('\nShutting down...');
      if (typeof this.onExit === 'function') {
        await this.onExit();
      } else {
        this.stop();
      }
    });

    this.rl.prompt();
  }

  stop() {
    if (!this.started) return;
    this.started = false;

    for (const { emitter, event, fn } of this._boundListeners) {
      emitter.removeListener(event, fn);
    }
    this._boundListeners = [];

    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
  }

  printLine(text) {
    if (!this.output) return;
    if (this.rl && this.input.isTTY) {
      readline.clearLine(this.output, 0);
      readline.cursorTo(this.output, 0);
      this.output.write(`${text}\n`);
      if (!this._handlingLine) {
        this.rl.prompt(true);
      }
    } else {
      this.output.write(`${text}\n`);
    }
  }

  _writeBanner() {
    this.printLine('');
    this.printLine('=== Minecraft AI Terminal Prompt ===');
    this.printLine('Type any natural-language instruction (e.g. "collect 16 oak logs and return to base")');
    this.printLine('Commands: /help  /status  /inv  /stop  /pause  /resume  /rerun  /thoughts  /skills  /learnings  /brain  /learn <rule>  /provider  /model  /usage  /say <msg>  /reconnect  /quit');
    this.printLine('====================================');
  }

  _bindEvents() {
    const bind = (emitter, event, fn) => {
      if (!emitter) return;
      emitter.on(event, fn);
      this._boundListeners.push({ emitter, event, fn });
    };

    bind(this.taskManager, 'task_started', (task) => {
      this.printLine(`[TASK STARTED] "${task.instruction}" (${task.id})`);
    });

    bind(this.taskManager, 'task_completed', (task) => {
      this.printLine(`[TASK COMPLETED] "${task.instruction}" -> ${task.resultSummary || 'Done'}`);
    });

    bind(this.taskManager, 'task_failed', (task) => {
      this.printLine(`[TASK FAILED] "${task.instruction}" -> ${task.errorMessage || 'Unknown error'}`);
    });

    bind(this.taskManager, 'task_paused', (task) => {
      this.printLine(`[TASK PAUSED] "${task.instruction}" -> ${task.errorMessage || 'Paused'}`);
    });

    bind(this.taskManager, 'task_rerunning', (info) => {
      this.printLine(
        `[AUTO-RERUN ${info.attempt}/${info.maxAttempts}] Rerunning "${info.instruction}" in ${Math.round(
          info.delayMs / 1000
        )}s...`
      );
    });

    bind(this.taskManager, 'task_cancelled', (task) => {
      this.printLine(`[TASK CANCELLED] "${task.instruction}"`);
    });

    bind(this.taskManager, 'bot_thought', (entry) => {
      if (entry.kind === 'playbook') return;
      const tag =
        entry.kind === 'skill'
          ? 'SKILL'
          : entry.kind === 'decision'
              ? 'PLAN'
              : 'THOUGHT';
      this.printLine(`[${tag}] ${entry.thought}`);
    });

    bind(this.autoLearner, 'learned', (entry) => {
      const suffix = entry.reinforced ? ' (reinforced)' : '';
      this.printLine(`[LEARNED][${entry.category}]${suffix} ${entry.text}`);
    });
    bind(this.experienceBrain, 'experience', (entry) => {
      if (entry.kind === 'workflow' || entry.kind === 'observation') return;
      this.printLine(`[BRAIN] ${entry.tool}: reward ${entry.reward >= 0 ? '+' : ''}${entry.reward}` +
        `${entry.diamonds ? ` | earned diamonds +${entry.diamonds}` : ''}${entry.healthLost ? ` | HP lost ${entry.healthLost}` : ''}${entry.deaths ? ' | DEATH' : ''}`);
    });
    bind(this.experienceBrain?.voyager, 'voyager_skill_learned', (ev) => {
      this.printLine(`[VOYAGER] ${ev.upgraded ? 'Upgraded' : 'Learned'} verified skill "${ev.skillName}" v${ev.version} (successes: ${ev.successCount})`);
    });

    bind(this.autoLearner, 'task_reviewed', (review) => {
      if (review.source === 'ai') {
        this.printLine(`[AI REVIEW] ${review.summary} | Check: ${review.checkNote}`);
      } else {
        this.printLine(`[SUMMARY] ${review.summary}`);
        this.printLine(`[CHECK] ${review.checkNote}`);
      }
    });

    bind(this.connectionManager, 'bot_ready', ({ bot, isReconnect }) => {
      const pos = bot?.entity?.position;
      const coords = pos ? `(${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)})` : '';
      this.printLine(`[CONNECTED] ${isReconnect ? 'Reconnected' : 'Spawned'} as "${bot.username}" at ${coords}`);
    });

    bind(this.connectionManager, 'disconnected', ({ reason }) => {
      this.printLine(`[DISCONNECTED] ${reason}`);
    });

    // Keep prompt clean whenever background winston logs write to stdout
    bind(logEvents, 'log', () => {
      if (this.rl && this.input.isTTY) {
        setImmediate(() => {
          if (this.started && this.rl) {
            this.rl.prompt(true);
          }
        });
      }
    });
  }

  async handleLine(rawLine) {
    const line = String(rawLine || '').trim();
    if (!line) return { handled: false };

    const lower = line.toLowerCase();

    if (lower === '/help' || lower === 'help' || lower === '?') {
      this.printLine(
        [
          'Terminal Commands:',
          '  <any instruction>   Give the AI an autonomous task (companion chat stays in Minecraft chat)',
          '  /chat <message>     Chat conversationally with the AI without stopping the active task',
          '  /status             Show connection, position, health, hunger, and active task',
          '  /inv                Show bot inventory & equipped items',
          '  /stop               Cancel all tasks and halt movement/combat',
          '  /pause              Pause current task (resumable later)',
          '  /resume             Resume paused or unfinished tasks',
          '  /rerun              Rerun the last failed or completed command',
          '  /thoughts           Show recent LLM reasoning and action decisions',
          '  /skills [name]      List loaded Markdown skills (or /skills reload, /skills <name>)',
          '  /learnings          Show saved survival & shortcut lessons from learnings.md',
          '  /brain [curve|skills|voyager|survival|creative] Show experience stats, learning curve, Q-skills, or Voyager skills',
          '  /survival           Show the current job, camp, and recent Survival runs',
          '  /map                Show the persistent explored ASCII chunk map',
          '  /villages           List all remembered village coordinates',
          '  /goto village       Walk to the closest remembered village (zero LLM)',
          '  /death              Show the last saved death coordinates',
          '  /goto death         Walk to the last saved death site for loot recovery',
          '  /curriculum         Show Voyager progression milestones and next suggested task',
          '  /journal [date]     Show daily work journal (optional YYYY-MM-DD date)',
          '  /learn <rule>       Save a permanent rule/shortcut to learnings.md',
          '  /provider [name]    Show or switch active API provider (openrouter | nous)',
          '  /model [id]         Show or switch the exact active model ID',
          '  /usage              Show OpenRouter token & request usage',
          '  /say <text>         Send a chat message to the Minecraft server',
          '  /reconnect          Reconnect to the Minecraft server',
          '  /quit | /exit       Gracefully disconnect and exit',
        ].join('\n')
      );
      return { handled: true, command: 'help' };
    }

    if (/^\/journal(?:\s|$)/i.test(line)) {
      const brain = this.experienceBrain;
      if (!brain?.enabled || !brain.journal?.enabled) this.printLine('Daily journal is disabled.');
      else {
        try {
          const requestedDay = line.replace(/^\/journal\s*/i, '').trim();
          const journal = brain.journal.getDay(brain.scope, requestedDay || undefined);
          this.printLine(`Daily journal ${journal.day}: ${journal.entries.length} task(s).`);
          for (const entry of journal.entries.slice(-5)) this.printLine(`  - [${entry.outcome}] ${entry.instruction} | skill: ${entry.skillUpdate.status}`);
          if (journal.filePath) this.printLine(`Journal file: ${journal.filePath}`);
          if (!journal.entries.length) this.printLine('No work recorded for this date yet.');
        } catch (error) { this.printLine(error.message); }
      }
      return { handled: true, command: 'journal' };
    }

    if (/^\/brain(?:\s|$)/i.test(line)) {
      const brain = this.experienceBrain;
      const arg = lower.replace(/^\/brain\s*/, '').trim();
      if (!brain?.enabled) {
        this.printLine('Experience brain is disabled.');
      } else if (arg === 'curve' || arg === 'curve survival' || arg === 'curve creative') {
        const modeFilter = arg.split(' ')[1] || null;
        const curve = brain.getLearningCurve(12, modeFilter ? { gameMode: modeFilter } : {});
        this.printLine(`Learning curve${modeFilter ? ` (${modeFilter})` : ''} (50-experience batches): batch | actions | reward | diamonds | HP lost | deaths`);
        for (const p of curve) this.printLine(`${p.batch} | ${p.actions} | ${p.reward.toFixed(1)} | ${p.diamonds} | ${p.health_lost} | ${p.deaths}`);
        if (!curve.length) this.printLine('No experiences yet.');
      } else if (arg === 'skills') {
        const skills = brain.listSkills();
        for (const s of skills) this.printLine(`${s.tool_name} ${s.target}: Q=${s.q_value.toFixed(2)}, observations=${s.visits}, HP lost=${s.health_lost}, deaths=${s.deaths} | ${s.skill_path}`);
        if (!skills.length) this.printLine('No rewarded/harmful skills recorded yet.');
      } else if (arg === 'voyager') {
        const vSkills = brain.voyager?.listSkills(15) || [];
        const vStats = brain.voyager?.getStats() || { skills: 0, upgradedVersions: 0, curriculumCompleted: 0, curriculumFailed: 0 };
        this.printLine(
          `Voyager Skill Library: ${vStats.skills} skill(s), ${vStats.upgradedVersions} upgrade(s) | Curriculum: ${vStats.curriculumCompleted} completed, ${vStats.curriculumFailed} failed`
        );
        for (const vs of vSkills) {
          this.printLine(`  - ${vs.name} v${vs.version} [critic=${vs.criticScore}, ok=${vs.successCount}, fail=${vs.failCount}]: ${vs.steps.map((st) => st.tool).join(' -> ')}`);
        }
        if (!vSkills.length) this.printLine('No verified Voyager skills recorded yet.');
        this.printLine(`Candidates awaiting a second verified episode: ${vStats.pendingCandidates || 0}`);
      } else {
        const modeArg = ['survival', 'creative', 'adventure', 'spectator'].includes(arg) ? arg : null;
        const s = brain.getStats(modeArg);
        this.printLine(`Experience brain${modeArg ? ` (${modeArg})` : ''}: SQLite + observational Q-learning (CPU) | events ${s.events} | actions ${s.actions} | verified safe progress ${s.safe_actions}`);
        if (s.feedback) this.printLine(`Learning feedback: zero-model verified replays=${s.feedback.zeroModelReplays} | shared replays=${s.feedback.sharedReplays} | repeated failures blocked=${s.feedback.retryBlocks} | false output claims rejected=${s.feedback.rejectedOutputClaims} | historical claims audited=${s.feedback.auditedClaims}`);
        this.printLine(`Reward ${s.total_reward.toFixed(1)} | diamonds earned ${s.diamonds} | HP lost ${s.health_lost} | deaths ${s.deaths}`);
        if (!modeArg) {
          const surv = brain.getStats('survival');
          const crea = brain.getStats('creative');
          this.printLine(`By mode -> survival: ${surv.actions} actions (reward ${surv.total_reward.toFixed(1)}) | creative: ${crea.actions} actions (reward ${crea.total_reward.toFixed(1)})`);
        }
        if (s.voyager) {
          this.printLine(
            `Voyager Learning: verifiedSkills=${s.voyager.skills} (upgrades=${s.voyager.upgradedVersions}) | ` +
              `curriculum=${s.voyager.curriculumCompleted} completed / ${s.voyager.curriculumFailed} failed`
          );
        }
        if (s.smartBrain) {
          this.printLine(
            `SmartBrainLib: activity=${s.smartBrain.activity} | running=[${(s.smartBrain.runningBehaviours || []).join(', ') || 'none'}] | ` +
              `hostiles=${s.smartBrain.nearbyHostiles?.length || 0} | projectiles=${s.smartBrain.incomingProjectiles || 0} | ` +
              `stations=${s.smartBrain.nearbyStations?.length || 0} | unreachable=${s.smartBrain.unreachableTargets || 0}`
          );
        }
        this.printLine(`Generated skill files: ${brain.skillsDir}`);
      }
      return { handled: true, command: 'brain' };
    }

    if (lower === '/curriculum' || lower === 'curriculum') {
      const voyager = this.experienceBrain?.voyager;
      if (!voyager?.enabled) {
        this.printLine('Voyager curriculum is disabled.');
        return { handled: true, command: 'curriculum' };
      }
      const prog = voyager.getCurriculumProgress();
      const next = voyager.proposeNextTask();
      this.printLine(`Voyager Curriculum (${prog.completed.length}/${prog.totalMilestones} milestones completed, ${prog.failed.length} failed):`);
      if (next) {
        this.printLine(`  Next suggested task (tier ${next.tier}): "${next.task}"`);
        this.printLine(`  Context: ${next.context}`);
      } else {
        this.printLine('  All curriculum milestones satisfied!');
      }
      return { handled: true, command: 'curriculum' };
    }

    if (lower === '/quit' || lower === '/exit' || lower === 'exit' || lower === 'quit') {
      this.printLine('Disconnecting and exiting...');
      if (typeof this.onExit === 'function') {
        await this.onExit();
      } else {
        this.stop();
      }
      return { handled: true, command: 'quit' };
    }

    if (lower === '/survival') {
      const routine = this.taskManager?.survivalRoutine;
      const camp = routine?.camp?.camp;
      const village = routine?.village?.state?.center;
      const biome = routine?.biome?.name;
      const location = p => `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
      this.printLine(`Survival job — ${routine?.job || 'waiting'}${biome ? ` | Biome ${biome}` : ''}${camp ? ` | Camp ${location(camp.inside)}` : ''}${village ? ` | Village ${location(village)}` : ''}`);
      const rows = routine?.scoreboard?.rows() || [];
      if (!rows.length) this.printLine('No Survival runs recorded yet.');
      for (const row of rows) {
        const meal = row.firstMealMs === null ? 'pending' : `${Math.round(row.firstMealMs / 1000)}s`;
        this.printLine(`${new Date(row.startedAt).toISOString()} | ${row.status} | first night ${row.firstNight} | first cooked meal ${meal} | deaths ${row.deaths} | AI requests ${row.modelRequests}`);
      }
      return { handled: true, command: 'survival' };
    }

    if (lower === '/map') {
      const bot = this.connectionManager?.getBot();
      const map = this.taskManager?.survivalRoutine?.worldMap;
      if (!map) {
        this.printLine('Exploration map is not initialized yet.');
        return { handled: true, command: 'map' };
      }
      const dim = bot?.game?.dimension || 'overworld';
      const stats = map.getStats(dim);
      this.printLine(`World Map (${dim}) | Explored chunks: ${stats.chunks || 0} | Villages: ${stats.villages || 0}`);
      this.printLine('Legend: @=bot V=village W=water T=forest .=explored (blank=unexplored)');
      this.printLine(map.renderAsciiMap(bot, { radiusChunks: 8 }));
      return { handled: true, command: 'map' };
    }

    if (lower === '/goto village' || lower === '/village') {
      const bot = this.connectionManager?.getBot();
      const map = this.taskManager?.survivalRoutine?.worldMap;
      if (!bot?.entity || !map) {
        this.printLine('Bot is offline or exploration map is not initialized.');
        return { handled: true, command: 'goto_village' };
      }
      const target = map.findNearestVillage(bot);
      if (!target) {
        this.printLine(`No remembered villages in ${bot.game?.dimension || 'overworld'} yet.`);
        return { handled: true, command: 'goto_village' };
      }
      this.printLine(`Walking to remembered village at (${target.x}, ${target.y}, ${target.z})...`);
      const res = await this.taskManager.registry?.executeTool?.('move_to', { x: target.x, y: target.y, z: target.z, range: 6 }, { bot, config: this.config });
      this.printLine(res?.ok ? `Arrived at village (${target.x}, ${target.y}, ${target.z}).` : (res?.error || 'Could not reach village.'));
      return { handled: true, command: 'goto_village', target: { x: target.x, y: target.y, z: target.z } };
    }

    if (lower === '/death' || lower === '/goto death') {
      const bot = this.connectionManager?.getBot();
      const loc = this.taskManager?.survivalRoutine?.lastDeath || this.memoryManager?.getLocation?.('last_death') || null;
      if (!loc) {
        this.printLine('No death location recorded yet.');
        return { handled: true, command: 'death' };
      }
      if (lower === '/death') {
        this.printLine(`Last death: (${loc.x}, ${loc.y}, ${loc.z}) in ${loc.dimension || 'overworld'}${loc.at ? ` at ${loc.at}` : ''}`);
        return { handled: true, command: 'death', target: { x: loc.x, y: loc.y, z: loc.z } };
      }
      if (!bot?.entity) {
        this.printLine('Bot is offline.');
        return { handled: true, command: 'goto_death' };
      }
      this.printLine(`Walking to last death site at (${loc.x}, ${loc.y}, ${loc.z})...`);
      const res = await this.taskManager.registry?.executeTool?.('move_to', { x: loc.x, y: loc.y, z: loc.z, range: 4 }, { bot, config: this.config });
      this.printLine(res?.ok ? `Arrived at last death site (${loc.x}, ${loc.y}, ${loc.z}).` : (res?.error || 'Could not reach death site.'));
      return { handled: true, command: 'goto_death', target: { x: loc.x, y: loc.y, z: loc.z } };
    }

    if (lower === '/villages') {
      const bot = this.connectionManager?.getBot();
      const map = this.taskManager?.survivalRoutine?.worldMap;
      if (!map) {
        this.printLine('Exploration map is not initialized yet.');
        return { handled: true, command: 'villages' };
      }
      const dim = bot?.game?.dimension || 'overworld';
      const villages = map.listVillages(dim);
      if (!villages.length) {
        this.printLine(`No villages discovered yet in ${dim}.`);
      } else {
        this.printLine(`Remembered villages (${villages.length}):`);
        for (const v of villages) {
          this.printLine(`  - (${v.chunk_x * 16 + 8}, ${v.surface_y ?? '?'}, ${v.chunk_z * 16 + 8}) biome=${v.biome} seen=${v.last_seen_at}`);
        }
      }
      return { handled: true, command: 'villages' };
    }

    if (lower === '/status' || lower === 'status') {
      const conn = this.connectionManager?.getStatus();
      const bot = this.connectionManager?.getBot();
      const snap = this.taskManager?.getStatusSnapshot();
      const pos = bot?.entity?.position;
      const posStr = pos ? `(${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)})` : 'not spawned';
      const hpStr = bot?.entity ? `HP ${Math.round(bot.health ?? 20)}/20 | Food ${Math.round(bot.food ?? 20)}/20` : 'offline';

      this.printLine(`Connection: ${conn?.status || 'unknown'} (${conn?.host}:${conn?.port} as ${conn?.username})`);
      const map = this.taskManager?.survivalRoutine?.worldMap;
      const mapStats = map && bot?.game ? map.getStats(bot.game.dimension || 'overworld') : null;
      const mapStr = mapStats ? ` | Map: ${mapStats.chunks || 0} chunks, ${mapStats.villages || 0} villages` : '';
      this.printLine(`State: ${hpStr} | Pos: ${posStr} | Model: ${this.openrouter?.getModel()}${mapStr}`);
      if (snap?.activeTask) {
        this.printLine(
          `Active Task: [${snap.activeTask.status}] "${snap.activeTask.instruction}" (cycle ${snap.activeTask.progress?.cycleCount || 0})`
        );
        for (const step of snap.activeTask.plan || []) {
          this.printLine(`  - [${step.status}] ${step.title}`);
        }
      } else {
        this.printLine(`Active Task: Idle (queued: ${snap?.queuedCount || 0})`);
      }
      return { handled: true, command: 'status' };
    }

    if (lower === '/inv' || lower === '/inventory' || lower === 'inventory' || lower === 'inv') {
      const bot = this.connectionManager?.getBot();
      if (!bot || !bot.entity) {
        this.printLine('Bot is not connected/spawned.');
        return { handled: true, command: 'inventory' };
      }
      const inv = summarizeInventory(bot);
      const eq = getEquippedSlots(bot);
      this.printLine(`Slots used: ${inv.totalStacks}/36 (free: ${inv.emptySlots})`);
      this.printLine(`Equipped -> hand: ${eq.hand?.name || 'none'}, off-hand: ${eq.offHand?.name || 'none'}, armor: ${[eq.head?.name, eq.torso?.name, eq.legs?.name, eq.feet?.name].filter(Boolean).join(', ') || 'none'}`);
      const entries = Object.entries(inv.counts).sort((a, b) => b[1] - a[1]);
      if (entries.length === 0) {
        this.printLine('Items: (empty)');
      } else {
        this.printLine(`Items: ${entries.map(([k, v]) => `${k} x${v}`).join(', ')}`);
      }
      return { handled: true, command: 'inventory' };
    }

    if (lower === '/stop' || lower === 'stop') {
      this.taskManager?.cancelAllTasks('Stopped from terminal');
      this.printLine('Stopped all tasks and movement.');
      return { handled: true, command: 'stop' };
    }

    if (lower === '/pause' || lower === 'pause') {
      const paused = this.taskManager?.pauseCurrentTask('Paused from terminal');
      this.printLine(paused ? 'Paused active task.' : 'No active task to pause.');
      return { handled: true, command: 'pause' };
    }

    if (lower === '/resume' || lower === 'resume') {
      const resumed = this.taskManager?.resumePersistedTasks() || [];
      this.printLine(resumed.length > 0 ? `Resumed ${resumed.length} task(s).` : 'No paused or unfinished tasks found.');
      return { handled: true, command: 'resume' };
    }

    if (lower === '/rerun' || lower === 'rerun' || lower === '/retry' || lower === 'retry') {
      const rerunTask = this.taskManager?.rerunLastTask({ requestedBy: 'terminal' });
      if (!rerunTask) {
        this.printLine('No previous command found to rerun.');
      } else {
        this.printLine(`Rerunning command (${rerunTask.id}): "${rerunTask.instruction}"`);
      }
      return { handled: true, command: 'rerun', task: rerunTask || null };
    }

    if (lower === '/thoughts' || lower === '/thought' || lower === '/thinking' || lower === 'thoughts') {
      const thoughts =
        typeof this.taskManager?.getRecentThoughts === 'function'
          ? this.taskManager.getRecentThoughts(15).filter(entry => entry.kind !== 'playbook')
          : [];
      if (thoughts.length === 0) {
        this.printLine('No thoughts recorded yet. Give the bot an instruction to see live thoughts.');
      } else {
        this.printLine(`Recent Bot Thoughts (${thoughts.length}):`);
        for (const t of thoughts) {
          const timeStr = t.timestamp ? t.timestamp.slice(11, 19) : '';
          const tag =
            t.kind === 'skill'
              ? 'SKILL'
              : t.kind === 'decision'
                  ? 'PLAN'
                  : 'THOUGHT';
          this.printLine(`  [${timeStr}][${tag}] ${t.thought}`);
        }
      }
      return { handled: true, command: 'thoughts' };
    }

    if (lower === '/skills' || lower === 'skills' || lower.startsWith('/skills ')) {
      if (!this.skillLoader) {
        this.printLine('SkillLoader is not enabled.');
        return { handled: true, command: 'skills' };
      }
      const arg = line.replace(/^\/?skills\s*/i, '').trim();
      if (arg.toLowerCase() === 'reload') {
        const reloaded = this.skillLoader.reloadIfChanged(true);
        this.printLine(`Reloaded ${reloaded.length} skill(s) from ${this.skillLoader.skillsDir}`);
        return { handled: true, command: 'skills' };
      }
      if (arg) {
        const skill = this.skillLoader.getSkill(arg);
        if (!skill) {
          this.printLine(`Skill "${arg}" not found. Run /skills to see loaded skills.`);
        } else {
          this.printLine(`Skill "${skill.name}" (${skill.relativePath}):`);
          this.printLine(`  Triggers: ${skill.triggers.join(', ') || '(none)'}`);
          this.printLine(skill.body);
        }
        return { handled: true, command: 'skills' };
      }
      const skills = this.skillLoader.listSkills();
      this.printLine(`Skills directory: ${this.skillLoader.skillsDir} (${skills.length} loaded)`);
      for (const s of skills) {
        const state = s.enabled ? (s.always ? 'always' : 'auto') : 'disabled';
        this.printLine(`  - ${s.name} [${state}] -> ${s.description || s.relativePath}`);
      }
      return { handled: true, command: 'skills' };
    }

    if (lower === '/learnings' || lower === 'learnings') {
      if (!this.autoLearner) {
        this.printLine('AutoLearner is not enabled.');
        return { handled: true, command: 'learnings' };
      }
      const data = this.autoLearner.getAllSections();
      this.printLine(`Playbook file: ${data.path}`);
      for (const [cat, entries] of Object.entries(data.sections)) {
        this.printLine(`  [${cat}] (${entries.length})`);
        for (const item of entries.slice(0, 10)) {
          this.printLine(`    - [${item.date}] ${item.text}${item.count > 1 ? ` (seen ${item.count}x)` : ''}`);
        }
      }
      return { handled: true, command: 'learnings' };
    }

    if (lower === '/learn' || lower.startsWith('/learn ')) {
      const note = line.slice('/learn'.length).trim();
      if (!note) {
        this.printLine('Usage: /learn <permanent survival tip or shortcut>');
      } else if (!this.autoLearner) {
        this.printLine('AutoLearner is not enabled.');
      } else {
        this.autoLearner.recordLesson({ category: 'notes', text: note, origin: 'user' });
        this.printLine(`Saved to playbook (${this.autoLearner.mdPath}): "${note}"`);
      }
      return { handled: true, command: 'learn' };
    }

    if (lower === '/usage') {
      const usage = this.openrouter?.getUsageStats();
      this.printLine(
        `Session: ${usage?.session?.requests || 0} requests, ${usage?.session?.totalTokens || 0} tokens | Total (SQLite): ${usage?.persistent?.totalRequests || 0} requests, ${usage?.persistent?.totalTokens || 0} tokens`
      );
      return { handled: true, command: 'usage' };
    }

    if (lower === '/provider' || lower.startsWith('/provider ') || lower === '/api' || lower.startsWith('/api ')) {
      const arg = line.replace(/^\/(provider|api)\b/i, '').trim().toLowerCase();
      if (!arg) {
        const cur = this.openrouter?.getProviderConfig();
        const altName = cur?.name === 'nous' ? 'openrouter' : 'nous';
        const alt = this.openrouter?.getProviderConfig(altName);
        this.printLine(
          `Active API: ${cur?.name} (${cur?.baseUrl}, model=${cur?.model}) | 2nd API: ${alt?.name} (${alt?.apiKey ? 'configured' : 'no key'}, model=${alt?.model || 'none'})`
        );
      } else {
        const updated = this.openrouter?.setProvider(arg);
        this.printLine(`Switched active API to ${updated.label} (${updated.baseUrl}, model=${updated.model})`);
      }
      return { handled: true, command: 'provider' };
    }

    if (lower === '/model' || lower.startsWith('/model ')) {
      const nextModel = line.slice('/model'.length).trim();
      const provider = this.openrouter?.getProvider?.() || 'openrouter';
      const providerLabel = provider === 'nous' ? 'Nous' : 'OpenRouter';
      if (!nextModel) {
        this.printLine(`Current ${providerLabel} model: ${this.openrouter?.getModel()}`);
      } else {
        const updated = this.openrouter?.setModel(nextModel);
        this.printLine(`Switched active ${providerLabel} model to: ${updated}`);
      }
      return { handled: true, command: 'model' };
    }

    if (/^\/(chat|talk|ask)(?:\s|$)/i.test(line)) {
      const msg = line.replace(/^\/(chat|talk|ask)\b/i, '').trim();
      if (!msg) {
        this.printLine('Usage: /chat <message to talk with AI companion>');
      } else {
        const res = await this.chatHandler.executeCommand({
          instruction: msg,
          requestedBy: 'terminal',
          channel: 'terminal',
          mode: 'chat',
        });
        const botName = this.connectionManager?.getBot?.()?.username || this.config?.minecraft?.username || 'AI_Bot';
        if (res?.reply) {
          this.printLine(`[CHAT] ${botName}: ${res.reply}`);
        } else {
          this.printLine(`[CHAT] (${res?.reason || 'no reply available'})`);
        }
      }
      return { handled: true, command: 'chat' };
    }

    if (lower.startsWith('/say ')) {
      const msg = line.slice(5).trim();
      if (!msg) {
        this.printLine('Usage: /say <message>');
      } else if (!this.connectionManager?.isConnected()) {
        this.printLine('Cannot send chat: bot is not connected.');
      } else {
        this.chatHandler.sendChat(msg);
        this.printLine(`Sent chat: ${msg}`);
      }
      return { handled: true, command: 'say' };
    }

    if (lower === '/reconnect') {
      this.printLine('Reconnecting to Minecraft server...');
      this.connectionManager?.connect().catch((err) => {
        this.printLine(`Reconnect attempt failed: ${err.message}`);
      });
      return { handled: true, command: 'reconnect' };
    }

    // Any unknown slash command warns user instead of sending to LLM
    if (line.startsWith('/')) {
      this.printLine(`Unknown terminal command "${line}". Type /help for available commands.`);
      return { handled: false, command: 'unknown' };
    }

    // Terminal bare lines always run as autonomous objectives (companion chat is restricted to Minecraft chat unless /chat is explicit).
    const res = await this.chatHandler.executeCommand({
      instruction: line,
      requestedBy: 'terminal',
      mode: 'task',
    });

    if (res?.mode === 'chat_reply') {
      const botName = this.connectionManager?.getBot?.()?.username || this.config?.minecraft?.username || 'AI_Bot';
      if (res.reply) {
        this.printLine(`[CHAT] ${botName}: ${res.reply}`);
      }
      return { handled: true, command: 'chat', result: res };
    }

    if (!this.connectionManager?.isConnected()) {
      this.printLine('Note: Bot is not currently spawned; command will start as soon as connected.');
    }

    return { handled: true, command: 'objective', result: res };
  }
}

module.exports = {
  TerminalPrompt,
};
