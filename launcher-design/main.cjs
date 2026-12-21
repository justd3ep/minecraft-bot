'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const settings = require('./launcher-settings.cjs');
const { createCrew, probe, teamIdFor } = require('./crew.cjs');

const page = path.join(__dirname, 'index.html');
const pageUrl = pathToFileURL(page).href;
let win;
let prefs;
let crew;
let closing = false;
let queue = Promise.resolve();
let link = { status: 'missing', detail: '' };
let checkNumber = 0;

function preferencesFile() {
  return path.join(app.getPath('userData'), 'profiles.json');
}

function save(next) {
  settings.save(preferencesFile(), next);
  prefs = next;
}

function emit(channel, value) {
  if (win && !win.isDestroyed()) win.webContents.send('launcher:' + channel, value);
}

function publicSettings() {
  return {
    botFolder: prefs.botFolder,
    selected: prefs.selected,
    servers: prefs.servers,
    agents: prefs.agents.map(agent => {
      const server = prefs.servers.find(server => server.id === agent.serverId);
      const reserved = server && agent.reservation?.teamId === teamIdFor(server);
      return { ...agent, reservedUsername: reserved ? agent.reservation.username : '' };
    }),
    defaults: settings.botDefaults(prefs.botFolder),
  };
}

function serverFor(id) {
  const server = prefs.servers.find(item => item.id === id);
  if (!server) throw new Error('Choose a saved server.');
  return server;
}

function agentFor(id) {
  const agent = prefs.agents.find(item => item.id === id);
  if (!agent) throw new Error('Choose a saved agent.');
  return agent;
}

async function checkLink() {
  const attempt = ++checkNumber;
  const folder = prefs.botFolder;
  if (!folder) {
    link = { status: 'missing', detail: '' };
    emit('link', link);
    return link;
  }
  link = { status: 'checking', detail: '' };
  emit('link', link);
  let next;
  try {
    if (!settings.isBotFolder(folder)) throw new Error('Choose a folder containing the MineAgent repository.');
    const info = await probe(folder);
    if (!Number.isInteger(info.protocol) || info.stage < 4) throw new Error('Update this bot installation to the cooperative team runtime.');
    next = { status: 'ready', ...info, detail: '' };
  } catch (error) {
    next = { status: 'error', detail: error.message };
  }
  if (attempt === checkNumber) {
    link = next;
    emit('link', link);
  }
  return link;
}

function handle(name, action, serialize = true) {
  ipcMain.handle('launcher:' + name, async (event, data) => {
    if (event.sender !== win?.webContents || event.senderFrame?.url !== pageUrl) {
      return { error: 'Invalid launcher window.' };
    }
    const run = async () => {
      try {
        if (closing) throw new Error('The launcher is shutting down.');
        return { value: await action(data) };
      } catch (error) {
        return { error: error.message };
      }
    };
    if (!serialize) return run();
    const result = queue.then(run);
    queue = result.then(() => {});
    return result;
  });
}

handle('load', () => ({ settings: publicSettings(), link, ...crew.read() }), false);
handle('check', checkLink);
handle('folder', async () => {
  if (crew.any()) throw new Error('Stop running agents before changing the bot folder.');
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Choose your minecraft-bot folder',
    defaultPath: prefs.botFolder || undefined,
    properties: ['openDirectory'],
  });
  if (canceled) return publicSettings();
  if (!settings.isBotFolder(filePaths[0])) throw new Error('This folder does not contain the MineAgent bot.');
  save({ ...prefs, botFolder: filePaths[0] });
  void checkLink();
  return publicSettings();
});

handle('save-server', input => {
  const server = settings.readServer(input);
  const existing = input.id ? serverFor(input.id) : null;
  if (existing && crew.forServer(existing.id)) throw new Error('Stop this server’s agents before editing its connection.');
  const entry = { ...existing, ...server, id: existing?.id || randomUUID() };
  const servers = existing
    ? prefs.servers.map(item => item.id === entry.id ? entry : item)
    : [...prefs.servers, entry];
  save({ ...prefs, servers, selected: entry.id });
  if (existing && teamIdFor(existing) !== teamIdFor(entry)) {
    for (const agent of prefs.agents.filter(agent => agent.serverId === entry.id)) crew.forget(agent.id);
  }
  return publicSettings();
});

handle('select-server', id => {
  serverFor(id);
  save({ ...prefs, selected: id });
  return publicSettings();
});

handle('remove-server', id => {
  serverFor(id);
  if (crew.forServer(id)) throw new Error('Stop this server’s agents before removing it.');
  const servers = prefs.servers.filter(server => server.id !== id);
  const deleted = prefs.agents.filter(agent => agent.serverId === id);
  save({ ...prefs, servers, agents: prefs.agents.filter(agent => agent.serverId !== id), selected: servers[0]?.id || null });
  for (const agent of deleted) crew.forget(agent.id);
  return publicSettings();
});

handle('save-agent', input => {
  const agent = settings.readAgent(input);
  const server = serverFor(input.serverId);
  const existing = input.id ? agentFor(input.id) : null;
  if (existing && (crew.isRunning(existing.id) || existing.serverId !== server.id)) {
    throw new Error('Stop the agent before editing it.');
  }
  const peers = prefs.agents.filter(item => item.serverId === server.id && item.id !== existing?.id);
  if (agent.role === 'boss' && peers.some(item => item.role === 'boss')) throw new Error('This server already has a Boss profile.');
  if (agent.role === 'worker') {
    const reserved = existing?.reservation?.teamId === teamIdFor(server);
    const chosen = agent.username.toLowerCase();
    if (reserved && chosen !== existing.username.toLowerCase()) {
      throw new Error('This employee already has a username reserved by the Boss.');
    }
    if (chosen && peers.some(item => item.role === 'worker' &&
      (item.username.toLowerCase() === chosen ||
        (item.reservation?.teamId === teamIdFor(server) && item.reservation.username.toLowerCase() === chosen)))) {
      throw new Error('Another employee on this server already uses that username.');
    }
  }
  const entry = { ...existing, ...agent, id: existing?.id || randomUUID(), serverId: server.id };
  const agents = existing
    ? prefs.agents.map(item => item.id === entry.id ? entry : item)
    : [...prefs.agents, entry];
  save({ ...prefs, agents });
  if (existing && existing.role !== entry.role) crew.forget(entry.id);
  return publicSettings();
});

handle('remove-agent', id => {
  agentFor(id);
  if (crew.isRunning(id)) throw new Error('Stop the agent before removing it.');
  save({ ...prefs, agents: prefs.agents.filter(agent => agent.id !== id) });
  crew.forget(id);
  return publicSettings();
});

handle('start', async id => {
  if (link.status !== 'ready') throw new Error('Connect a working bot installation first.');
  const agent = agentFor(id);
  await crew.start({ folder: prefs.botFolder, agent, server: serverFor(agent.serverId) });
});
handle('stop', id => { void crew.stop(agentFor(id).id); });
handle('goal', data => crew.goal(data.id, data.text), false);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });
  app.whenReady().then(async () => {
    prefs = settings.load(preferencesFile());
    const candidates = [
      process.env.MINEAGENT_BOT_DIR,
      path.resolve(__dirname, '../minecraft-bot'),
      path.resolve(__dirname, '../../minecraft-bot'),
      'D:\\minecraft-bot',
    ];
    if (!prefs.botFolder) prefs.botFolder = candidates.find(settings.isBotFolder) || '';
    const profileRoot = path.join(app.getPath('userData'), 'team-identities');
    fs.mkdirSync(profileRoot, { recursive: true });
    save(prefs);
    crew = createCrew({
      emit,
      profileRoot,
      async portFor(serverId, allocate) {
        const server = serverFor(serverId);
        if (server.coordinatorPort) return server.coordinatorPort;
        const coordinatorPort = await allocate();
        save({ ...prefs, servers: prefs.servers.map(item => item.id === serverId ? { ...item, coordinatorPort } : item) });
        return coordinatorPort;
      },
      reserveUsername(id, username, teamId) {
        const previous = agentFor(id);
        if (previous.reservation?.teamId === teamId && previous.reservation.username === username) return;
        save({ ...prefs, agents: prefs.agents.map(item => item.id === id ? { ...item, reservation: { teamId, username } } : item) });
        emit('settings', publicSettings());
      },
    });

    Menu.setApplicationMenu(null);
    win = new BrowserWindow({
      title: 'MineAgent Launcher',
      width: 1320,
      height: 900,
      minWidth: 780,
      minHeight: 650,
      backgroundColor: '#171c18',
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        height: 35,
        color: '#171c18',
        symbolColor: '#d9e3d8',
      },
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    await win.loadFile(page);
    void checkLink();
  }).catch(error => {
    dialog.showErrorBox('MineAgent Launcher', error.message);
    app.quit();
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (!crew?.any()) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    void crew.stopAll().finally(() => app.quit());
  });
}

