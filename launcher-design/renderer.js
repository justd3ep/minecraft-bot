'use strict';

const api = window.mineagent;
const byId = id => document.getElementById(id);
const serverForm = byId('server-form');
const agentForm = byId('agent-form');
const logs = byId('logs');
const recipient = byId('goal-target');
const rows = new Map();
const states = new Map();
const roles = { boss: 'Boss', worker: 'Employee', standalone: 'Solo' };
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
let settings;
let link;
let entries = [];
let busy = false;
let editingServer;
let editingAgent;

const currentServer = () => settings?.servers.find(server => server.id === settings.selected);
const currentAgents = () => settings?.agents.filter(agent => agent.serverId === settings.selected) || [];
const value = (form, name) => form.elements.namedItem(name);
const el = (tag, text = '', className = '') => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
};

function showNotice(id, text = '') {
  const box = byId(id);
  box.textContent = text;
  box.hidden = !text;
}

function memory(bytes) {
  if (typeof bytes !== 'number') return '—';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / 1024 ** 2).toFixed(1) + ' MiB';
}

function statusText(status) {
  return ({
    starting: 'Starting', idle: 'Idle', listening: 'Coordinator online', offline: 'Connection lost',
    error: 'Startup failed', waiting_for_boss: 'Waiting for Boss', waiting_for_creative: 'Waiting for Creative mode',
    waiting_for_retirement: 'Waiting for previous connection to close', registered: 'Enrolled', active: 'Active',
  })[status] || (status ? status.charAt(0).toUpperCase() + status.slice(1).replaceAll('_', ' ') : 'Stopped');
}

async function perform(name, data, apply = () => {}, errorId = 'action-error') {
  if (busy) return;
  busy = true;
  showNotice(errorId);
  refreshControls();
  try {
    const result = await api[name](data);
    if (result.error) throw new Error(result.error);
    apply(result.value);
  } catch (error) {
    showNotice(errorId, error.message);
  } finally {
    busy = false;
    refreshControls();
  }
}

function applySettings(next) {
  const previous = settings;
  if (previous) {
    for (const agent of previous.agents) {
      const oldServer = previous.servers.find(server => server.id === agent.serverId);
      const newServer = next.servers.find(server => server.id === agent.serverId);
      const updated = next.agents.find(update => update.id === agent.id);
      if (!updated || updated.role !== agent.role ||
          ['host', 'port', 'version'].some(key => oldServer?.[key] !== newServer?.[key])) states.delete(agent.id);
    }
  }
  settings = next;
  const server = currentServer();
  const rail = byId('servers');
  rail.replaceChildren();
  if (!next.servers.length) rail.append(el('p', 'No saved servers', 'profile-empty'));
  for (const entry of next.servers) {
    const button = el('button', '', 'profile');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(entry.id === next.selected));
    const icon = el('span', '', 'node');
    icon.setAttribute('aria-hidden', 'true');
    const details = el('span');
    details.append(el('b', entry.name), el('small', entry.host + ' · ' + entry.port));
    button.append(icon, details);
    button.addEventListener('click', () => perform('select-server', entry.id, applySettings));
    rail.append(button);
  }
  const folder = byId('folder-path');
  folder.textContent = settings.botFolder || 'No folder selected';
  folder.title = settings.botFolder || '';
  byId('page-title').textContent = server?.name || 'Servers';
  byId('server-summary').textContent = server
    ? server.host + ' · ' + server.port + '  /  ' + (server.version || 'Auto detect')
    : 'Add a server to get started.';
  byId('session-target').textContent = server?.name || 'No server selected';
  byId('edit-server').hidden = !server;
  buildRoster();
  refresh();
  if (previous?.selected !== next.selected) renderLogs();
}

function buildRoster() {
  const container = byId('agents');
  const agents = currentAgents();
  container.replaceChildren();
  rows.clear();
  const summary = byId('roster-summary');
  summary.hidden = agents.length === 0;
  summary.textContent = agents.length === 1 ? '1 agent' : agents.length + ' agents';
  if (!agents.length) {
    container.append(el('p', currentServer() ? 'Add a Boss, Employee, or Solo agent.' : 'Select a server to manage its agents.', 'muted'));
  }
  for (const agent of agents) {
    const row = el('article', '', 'agent-item');
    const identity = el('div');
    identity.append(el('strong', agent.name), el('small', roles[agent.role], 'agent-role role-' + agent.role));
    const user = el('small');
    identity.append(user);

    const activity = el('div');
    const state = el('strong');
    const detail = el('small', '', 'agent-detail');
    activity.append(state, detail);

    const usage = el('div', '', 'memory-readout');
    const ram = el('strong');
    const disk = el('small');
    usage.append(ram, disk);

    const actions = el('div', '', 'agent-actions');
    const edit = el('button', 'Edit', 'quiet');
    edit.addEventListener('click', () => showAgentForm(agent));
    const toggle = el('button');
    toggle.addEventListener('click', () => perform(states.get(agent.id)?.running ? 'stop' : 'start', agent.id));
    actions.append(edit, toggle);

    row.append(identity, activity, usage, actions);
    container.append(row);
    rows.set(agent.id, { user, state, detail, ram, disk, edit, toggle });
  }
}

function refreshControls() {
  const anyRunning = [...states.values()].some(state => state.running);
  const serverRunning = currentAgents().some(agent => states.get(agent.id)?.running);
  byId('new-server').disabled = busy || !settings;
  byId('new-agent').disabled = busy || !currentServer();
  byId('edit-server').disabled = busy || serverRunning;
  byId('choose-folder').disabled = busy || anyRunning || !settings;
  byId('check-link').disabled = busy || anyRunning || !settings?.botFolder || link?.status === 'checking';
  for (const button of byId('servers').querySelectorAll('button')) button.disabled = busy;
  const bossOnline = currentAgents().some(agent => agent.role === 'boss' && states.get(agent.id)?.status === 'listening');
  for (const agent of currentAgents()) {
    const row = rows.get(agent.id);
    const state = states.get(agent.id);
    if (!row) continue;
    const needsBoss = agent.role === 'worker' && !bossOnline && !state?.running;
    row.toggle.disabled = busy || state?.status === 'stopping' ||
      (!state?.running && (link?.status !== 'ready' || needsBoss));
    row.toggle.title = (needsBoss ? 'Start the Boss first' : '') ||
      (!state?.running && link?.status !== 'ready' ? 'Connect the bot installation first' : '');
    row.edit.disabled = busy || Boolean(state?.running);
  }
  for (const form of [serverForm, agentForm]) {
    for (const control of form.querySelectorAll('button')) control.disabled = busy;
  }
  syncRecipient();
}

function refresh() {
  const agents = currentAgents();
  for (const agent of agents) {
    const row = rows.get(agent.id);
    const state = states.get(agent.id) || {};
    row.user.textContent = agent.role === 'boss'
      ? 'Team coordinator'
      : state.username || agent.reservedUsername || agent.username || 'Username assigned by Boss';
    row.state.textContent = state.status === 'idle' && !state.running ? 'Stopped' : statusText(state.status);
    row.detail.textContent = state.detail || (state.minecraftConnected ? 'In Minecraft' : '');
    row.ram.textContent = state.rss != null ? memory(state.rss) + ' RAM' : '— RAM';
    row.ram.title = state.heap != null ? memory(state.heap) + ' JavaScript heap in use' : '';
    const label = agent.role === 'boss' ? 'shared database' : agent.role === 'worker' ? 'private journal' : 'bot database';
    row.disk.textContent = state.disk != null ? memory(state.disk) + ' ' + label : '';
    row.toggle.textContent = state.running ? 'Stop' : 'Start';
    row.toggle.className = state.running ? 'disconnect' : 'primary';
  }
  const running = agents.map(agent => states.get(agent.id)).filter(state => state?.running);
  const measured = running.filter(state => typeof state.rss === 'number');
  byId('total-ram').textContent = measured.length
    ? memory(measured.reduce((sum, item) => sum + item.rss, 0))
    : running.length ? 'Measuring' : '—';
  byId('total-ram').title = 'Sum of process resident memory. Some pages can be shared by Windows.';
  const boss = agents.find(agent => agent.role === 'boss');
  const owner = states.get(boss?.id);
  const live = owner?.status === 'listening';
  const team = owner?.team;
  byId('team-disk').textContent = memory(owner?.team ? owner.disk : null);
  byId('team-caption').textContent = live ? 'Live coordinator state' : team ? 'Last reading before the Boss stopped' : 'The Boss owns the shared team database.';
  byId('team-summary').textContent = team
    ? team.workers.length + ' enrolled · ' + team.designs.length + ' saved designs · ' +
      (team.execution ? 'Creative building enabled' : 'Enrollment only')
    : 'Start a Boss to see enrollment and design state.';
  renderTeam(team, agents);
  refreshControls();
}

function renderTeam(team, agents) {
  const target = byId('team-details');
  const teams = team ? [
    ['Employees', team.workers.map(worker => {
      const agent = agents.find(agent => states.get(agent.id)?.workerId === worker.workerId);
      return [agent ? agent.name + ' · ' + worker.username : worker.username, statusText(worker.state)];
    })],
    ['Designs', team.designs.map(design => [design.projectId, statusText(design.state)])],
  ] : [];
  const key = JSON.stringify(teams);
  if (target.dataset.rendered === key) return;
  target.dataset.rendered = key;
  target.replaceChildren();
  for (const [title, items] of teams) {
    if (!items.length) continue;
    const list = el('ul');
    for (const [name, state] of items) {
      const item = el('li');
      item.append(el('span', name), el('span', state));
      list.append(item);
    }
    target.append(el('h3', title), list);
  }
}

function renderLink(next) {
  link = next;
  const labels = { ready: 'Bot linked · protocol ' + next.protocol, checking: 'Checking bot installation', error: 'Bot link failed', missing: 'Bot folder needed' };
  byId('connection-badge').dataset.status = next.status;
  byId('status').textContent = labels[next.status];
  byId('connection-badge').title = next.status === 'ready' ? 'Node ' + next.node + ' · Team stage ' + next.stage : '';
  showNotice('link-error', next.detail);
  refreshControls();
}

function appendLog(entry) {
  if (entry.serverId !== settings?.selected) return;
  const follow = logs.scrollHeight - logs.scrollTop - logs.clientHeight < 24;
  const row = el('p', '', entry.level === 'error' ? 'error' : '');
  const time = el('time', clock.format(entry.time));
  time.dateTime = new Date(entry.time).toISOString();
  row.append(time, document.createTextNode(entry.agentName + ' · ' + entry.text));
  logs.append(row);
  if (logs.childElementCount > 300) logs.firstElementChild.remove();
  if (follow) logs.scrollTop = logs.scrollHeight;
}

function renderLogs() {
  logs.replaceChildren();
  entries.forEach(appendLog);
}

function syncRecipient() {
  const available = currentAgents().filter(agent => {
    const status = states.get(agent.id)?.status;
    return (agent.role === 'boss' && status === 'listening') ||
      (agent.role === 'standalone' && status === 'connected');
  });
  const key = JSON.stringify(available.map(({ id, name }) => [id, name]));
  if (recipient.dataset.options !== key) {
    const previous = recipient.value;
    recipient.dataset.options = key;
    recipient.replaceChildren(...available.map(({ id, name }) => {
      const option = el('option', name);
      option.value = id;
      return option;
    }));
    if (available.some(agent => agent.id === previous)) recipient.value = previous;
  }
  const disabled = !available.length;
  recipient.disabled = disabled || busy;
  byId('goal').disabled = disabled;
  byId('send-goal').disabled = disabled || busy;
  const note = byId('goal-note');
  const isBoss = available.find(agent => agent.id === recipient.value)?.role === 'boss';
  note.hidden = !isBoss;
  note.textContent = isBoss ? 'Boss goals are creative construction plans. They need a connected Creative employee and an LLM provider.' : '';
}

function showServerForm(server) {
  editingServer = server;
  const draft = server || settings.defaults;
  serverForm.reset();
  for (const key of ['name', 'host', 'port', 'version']) value(serverForm, key).value = draft[key] || '';
  value(serverForm, 'execution').checked = Boolean(draft.execution);
  byId('server-dialog-title').textContent = server ? 'Server settings' : 'Add server';
  byId('remove-server').hidden = !server;
  showNotice('server-form-error');
  byId('server-dialog').showModal();
}

function refreshRole() {
  const role = value(agentForm, 'role').value;
  const username = value(agentForm, 'username');
  const reserved = role === 'worker' ? editingAgent?.reservedUsername : '';
  byId('username-field').hidden = role === 'boss';
  username.required = role === 'standalone';
  username.readOnly = Boolean(reserved);
  username.placeholder = role === 'worker' ? 'Assigned by Boss if blank' : 'AI_Bot';
  byId('role-help').textContent = role === 'boss' ? 'Runs the coordinator and owns the shared memory. It does not log into Minecraft.'
    : role === 'worker' ? (reserved ? 'Reserved Minecraft name: ' + reserved : 'Joins the Boss on this server. A blank username lets the Boss assign one.')
    : 'Connects directly and uses the bot installation’s existing database.';
}

function showAgentForm(agent) {
  editingAgent = agent;
  agentForm.reset();
  value(agentForm, 'name').value = agent?.name || '';
  value(agentForm, 'role').value = agent?.role || (currentAgents().some(item => item.role === 'boss') ? 'worker' : 'boss');
  value(agentForm, 'username').value = agent?.username || '';
  byId('agent-dialog-title').textContent = agent ? 'Edit agent' : 'Add agent';
  byId('remove-agent').hidden = !agent;
  showNotice('agent-form-error');
  refreshRole();
  byId('agent-dialog').showModal();
}

function saveForm(event, command, data, dialogId, errorId) {
  event.preventDefault();
  perform(command, data, next => {
    applySettings(next);
    byId(dialogId).close();
  }, errorId);
}

byId('new-server').addEventListener('click', () => showServerForm(null));
byId('edit-server').addEventListener('click', () => showServerForm(currentServer()));
byId('new-agent').addEventListener('click', () => showAgentForm(null));
byId('choose-folder').addEventListener('click', () => perform('folder', null, applySettings, 'link-error'));
byId('check-link').addEventListener('click', () => perform('check', null, renderLink, 'link-error'));
value(agentForm, 'role').addEventListener('change', refreshRole);
for (const button of document.querySelectorAll('dialog .cancel')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}
serverForm.addEventListener('submit', event => saveForm(event, 'save-server', {
  ...Object.fromEntries(new FormData(serverForm)), id: editingServer?.id, execution: value(serverForm, 'execution').checked,
}, 'server-dialog', 'server-form-error'));
agentForm.addEventListener('submit', event => saveForm(event, 'save-agent', {
  ...Object.fromEntries(new FormData(agentForm)), id: editingAgent?.id, serverId: settings.selected,
}, 'agent-dialog', 'agent-form-error'));
byId('remove-server').addEventListener('click', () => {
  if (window.confirm('Remove this server and its agent profiles from the launcher?')) {
    perform('remove-server', editingServer.id, next => {
      applySettings(next);
      byId('server-dialog').close();
    }, 'server-form-error');
  }
});
byId('remove-agent').addEventListener('click', () => {
  if (window.confirm('Remove this agent profile from the launcher?')) {
    perform('remove-agent', editingAgent.id, next => {
      applySettings(next);
      byId('agent-dialog').close();
    }, 'agent-form-error');
  }
});
byId('clear-log').addEventListener('click', () => {
  entries = entries.filter(entry => entry.serverId !== settings?.selected);
  renderLogs();
});
recipient.addEventListener('change', syncRecipient);
byId('goal-form').addEventListener('submit', event => {
  event.preventDefault();
  const input = byId('goal');
  const text = input.value;
  perform('goal', { id: recipient.value, text }, () => { if (input.value === text) input.value = ''; });
});

api['on-agent'](state => { states.set(state.id, state); if (settings) refresh(); });
api['on-log'](entry => {
  entries.push(entry);
  if (entries.length > 600) entries.shift();
  appendLog(entry);
});
api['on-link'](renderLink);
api['on-settings'](applySettings);
perform('load', null, initial => {
  for (const state of initial.agents) states.set(state.id, state);
  entries = initial.logs;
  applySettings(initial.settings);
  renderLink(initial.link);
});

