'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { Server: SocketIOServer } = require('socket.io');
const { getPublicConfig } = require('../utils/config');
const { getRecentLogs, logEvents } = require('../utils/logger');
const { buildTelemetrySnapshot } = require('../bot/events');
const { buildWorldModel } = require('../brain/world-model');

/**
 * Local Express + Socket.IO backend for the real-time React web dashboard.
 */
class DashboardServer {
  constructor({
    config,
    logger,
    connectionManager,
    taskManager,
    openrouter,
    memoryManager,
    chatHandler,
    registry = null,
  } = {}) {
    this.config = config;
    this.logger = logger;
    this.connectionManager = connectionManager;
    this.taskManager = taskManager;
    this.openrouter = openrouter;
    this.memoryManager = memoryManager;
    this.chatHandler = chatHandler;
    this.registry = registry;

    this.app = express();
    this.server = http.createServer(this.app);
    this.io = new SocketIOServer(this.server, {
      cors: { origin: '*' },
    });

    this._latestTelemetry = null;
    this._setupRoutes();
    this._setupSockets();
  }

  _buildStatePayload() {
    const bot = this.connectionManager?.getBot();
    const liveTelemetry =
      bot && bot.entity ? buildTelemetrySnapshot(bot, this.config) : this._latestTelemetry;
    const activeTask = this.taskManager?.activeTask || null;
    const usageStats = this.openrouter ? this.openrouter.getUsageStats() : null;
    const memoryContext = this.memoryManager?.getRelevantContext?.({
      query: activeTask?.instruction || '',
      position: liveTelemetry?.position || null,
      dimension: liveTelemetry?.dimension || bot?.game?.dimension || 'overworld',
      stateSnapshot: liveTelemetry,
    }) || null;

    return {
      connection: this.connectionManager ? this.connectionManager.getStatus() : null,
      telemetry: liveTelemetry || {
        connected: false,
        health: 0,
        food: 0,
        position: null,
        inventory: [],
        inventoryCount: 0,
        inventorySlotsFree: 36,
      },
      tasks: this.taskManager ? this.taskManager.getStatusSnapshot() : null,
      usage: usageStats,
      worldModel: buildWorldModel({ stateSnapshot: liveTelemetry, memoryContext, task: activeTask, usage: usageStats }),
      config: getPublicConfig(this.config),
      recentChat: this.chatHandler ? this.chatHandler.getRecentMessages(40) : [],
      recentLogs: getRecentLogs(80),
      memory: this.memoryManager
        ? {
            baseLocation: this.memoryManager.getBaseLocation(),
            locations: this.memoryManager.listLocations(15),
            chests: this.memoryManager.listChests(10),
            deposits: this.memoryManager.findDeposits(null, 15),
            typed: this.memoryManager.getTypedMemorySnapshot?.(liveTelemetry?.dimension || bot?.game?.dimension || 'overworld') || null,
          }
        : null,
    };
  }

  _setupRoutes() {
    this.app.use(express.json());
    this.app.use((req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Dashboard-Token');
      if (req.method === 'OPTIONS') return res.sendStatus(204);
      const token = String(this.config?.dashboard?.authToken || '').trim();
      if (token && req.path.startsWith('/api/') && req.path !== '/api/health') {
        const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
        const headerToken = String(req.headers['x-dashboard-token'] || '').trim();
        const queryToken = String(req.query?.token || '').trim();
        if (bearer !== token && headerToken !== token && queryToken !== token) {
          return res.status(401).json({ ok: false, error: 'Unauthorized: invalid or missing dashboard token.' });
        }
      }
      next();
    });

    this.app.get('/api/health', (_req, res) => {
      res.json({
        ok: true,
        connected: this.connectionManager?.isConnected() || false,
        timestamp: new Date().toISOString(),
      });
    });

    this.app.get('/api/state', (_req, res) => {
      res.json({ ok: true, data: this._buildStatePayload() });
    });
    this.app.get('/api/brain', (_req, res) => {
      const brain = this.memoryManager?.experienceBrain;
      res.json({ ok: true, data: brain?.enabled ? {
        mode: 'observational tabular Q-learning (CPU)', stats: brain.getStats(), curve: brain.getLearningCurve(), skills: brain.listSkills(),
      } : null });
    });

    this.app.get('/api/memory', (_req, res) => {
      if (!this.memoryManager) return res.json({ ok: true, data: null });
      const dim = this.connectionManager?.getBot?.()?.game?.dimension || 'overworld';
      res.json({
        ok: true,
        data: {
          baseLocation: this.memoryManager.getBaseLocation(),
          locations: this.memoryManager.listLocations(50),
          chests: this.memoryManager.listChests(30),
          deposits: this.memoryManager.findDeposits(null, 30),
          typed: this.memoryManager.getTypedMemorySnapshot?.(dim) || null,
        },
      });
    });

    this.app.get('/api/models', async (_req, res) => {
      try {
        const models = await this.openrouter.fetchAvailableModels();
        res.json({ ok: true, models });
      } catch (err) {
        res.status(502).json({ ok: false, error: err.message });
      }
    });

    this.app.post('/api/config/model', (req, res) => {
      try {
        const { model } = req.body || {};
        const updated = this.openrouter.setModel(model);
        this.io.emit('state:update', this._buildStatePayload());
        res.json({ ok: true, model: updated });
      } catch (err) {
        res.status(400).json({ ok: false, error: err.message });
      }
    });

    this.app.post('/api/chat', async (req, res) => {
      try {
        const { message, mode } = req.body || {};
        if (!message || typeof message !== 'string') {
          return res.status(400).json({ ok: false, error: 'message is required.' });
        }
        const safeMode = ['auto', 'chat', 'task'].includes(mode) ? mode : 'auto';
        this.chatHandler._recordMessage({
          sender: 'DashboardUser',
          message,
          channel: 'dashboard',
          direction: 'incoming',
        });
        const result = await this.chatHandler.executeCommand({
          instruction: message,
          requestedBy: 'dashboard',
          channel: 'dashboard',
          mode: safeMode,
        });
        res.json({ ok: true, result });
      } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
      }
    });

    this.app.post('/api/control/stop', (_req, res) => {
      this.taskManager.cancelAllTasks('Stopped from dashboard');
      res.json({ ok: true, action: 'stopped' });
    });

    this.app.post('/api/control/pause', (_req, res) => {
      const paused = this.taskManager.pauseCurrentTask('Paused from dashboard');
      res.json({ ok: true, paused });
    });

    this.app.post('/api/control/resume', (_req, res) => {
      const resumed = this.taskManager.resumePersistedTasks();
      res.json({ ok: true, resumedCount: resumed.length });
    });

    this.app.post('/api/control/undo', async (_req, res) => {
      try {
        const bot = this.connectionManager?.getBot();
        if (!bot || !bot.entity || !this.registry) {
          return res.status(400).json({ ok: false, error: 'Bot is not spawned or tool registry is unavailable.' });
        }
        const result = await this.registry.executeTool('rollback_structure_edits', {}, {
          bot,
          config: this.config,
          memoryManager: this.memoryManager,
        });
        this.io.emit('state:update', this._buildStatePayload());
        res.json({ ok: Boolean(result.ok), result });
      } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
      }
    });

    this.app.post('/api/control/reconnect', async (_req, res) => {
      try {
        this.connectionManager.connect().catch(() => {});
        res.json({ ok: true, status: 'connecting' });
      } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
      }
    });

    // Serve built React dashboard if present
    const distDir = path.resolve(process.cwd(), 'dashboard', 'dist');
    if (fs.existsSync(distDir)) {
      this.app.use(express.static(distDir));
      this.app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api/')) return next();
        res.sendFile(path.join(distDir, 'index.html'));
      });
    } else {
      this.app.get('/', (_req, res) => {
        res.status(200).send(
          `<html><body style="font-family:sans-serif;padding:24px;background:#0f172a;color:#e2e8f0">
            <h2>Minecraft AI Player Backend Running</h2>
            <p>API endpoint: <code>/api/state</code></p>
            <p>To build the React UI, run: <code>npm run dashboard:build</code></p>
          </body></html>`
        );
      });
    }
  }

  _setupSockets() {
    this.io.on('connection', (socket) => {
      socket.emit('state:update', this._buildStatePayload());
    });

    if (this.connectionManager) {
      this.connectionManager.on('status_change', (status) => {
        this.io.emit('connection:update', status);
        this.io.emit('state:update', this._buildStatePayload());
      });

      this.connectionManager.on('telemetry', (snapshot) => {
        this._latestTelemetry = snapshot;
        this.io.emit('telemetry:update', snapshot);
      });
    }

    if (this.taskManager) {
      this.taskManager.on('status_change', (taskSnapshot) => {
        this.io.emit('tasks:update', taskSnapshot);
        this.io.emit('usage:update', this.openrouter?.getUsageStats());
      });
    }

    if (this.chatHandler) {
      this.chatHandler.on('chat_message', (msg) => {
        this.io.emit('chat:message', msg);
      });
    }

    this._onLogEntry = (entry) => {
      this.io.emit('log:entry', entry);
    };
    logEvents.on('log', this._onLogEntry);
  }

  async start() {
    const port = this.config.dashboard.port || 3001;
    const host = this.config.dashboard.host || '127.0.0.1';
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        if (this.logger) {
          this.logger.info(`Dashboard server listening at http://${host}:${port}`);
        }
        resolve({ host, port });
      });
    });
  }

  async stop() {
    logEvents.removeListener('log', this._onLogEntry);
    await new Promise((resolve) => this.io.close(() => resolve()));
    if (this.server.listening) {
      await new Promise((resolve) => this.server.close(() => resolve()));
    }
  }
}

module.exports = {
  DashboardServer,
};
