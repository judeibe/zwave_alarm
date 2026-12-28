// Minimal bundled dashboard (T030). No build step: plain browser JS served
// as a static asset alongside index.html/styles.css by src/api/app.ts.
// Talks to the REST API (contracts/rest-api.md, T027) for commands and the
// WebSocket push channel (contracts/websocket-events.md, T029) for live
// panel/zone/sensor state.

// Mirrors src/zwave/sensor-mapper.ts's DEFAULT_LOW_BATTERY_THRESHOLD_PERCENT
// so the dashboard's own "low battery" badge (independent of the server's
// sensor.fault event, which only fires on a state *edge*) agrees with it.
const LOW_BATTERY_THRESHOLD_PERCENT = 20;

const state = {
  user: null,
  panel: { mode: 'disarmed', pendingDelayEndsAt: null, disarmedZoneIds: [] },
  zones: [],
};

let socket = null;
let countdownTimer = null;

const el = {
  connectionStatus: document.getElementById('connection-status'),
  loginSection: document.getElementById('login-section'),
  loginForm: document.getElementById('login-form'),
  loginError: document.getElementById('login-error'),
  dashboardSection: document.getElementById('dashboard-section'),
  currentUserName: document.getElementById('current-user-name'),
  currentUserRole: document.getElementById('current-user-role'),
  logoutButton: document.getElementById('logout-button'),
  panelMode: document.getElementById('panel-mode'),
  panelCountdown: document.getElementById('panel-countdown'),
  panelError: document.getElementById('panel-error'),
  armAwayButton: document.getElementById('arm-away-button'),
  armHomeButton: document.getElementById('arm-home-button'),
  disarmForm: document.getElementById('disarm-form'),
  zoneList: document.getElementById('zone-list'),
  setupForm: document.getElementById('setup-form'),
  setupDetails: document.getElementById('setup-details'),
  setupError: document.getElementById('setup-error'),
  haLinksSection: document.getElementById('ha-links-section'),
  haLinkForm: document.getElementById('ha-link-form'),
  haLinkError: document.getElementById('ha-link-error'),
  haLinkToken: document.getElementById('ha-link-token'),
  haLinkTokenValue: document.getElementById('ha-link-token-value'),
  haLinkCopy: document.getElementById('ha-link-copy'),
  haLinkList: document.getElementById('ha-link-list'),
};

// Every URL below is relative to the page. Behind Home Assistant ingress the page is served under
// /api/hassio_ingress/<token>/, so an absolute path such as /api/v1 would leave that prefix and miss the app.
const API_BASE = 'api/v1';

/** The push channel's URL: the API base resolved against the page, with the scheme switched to ws/wss. */
function streamUrl() {
  const url = new URL(`${API_BASE}/stream`, location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

async function api(path, options) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options?.headers },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const message = body?.error?.message ?? `Request failed with status ${res.status}`;
    throw new Error(message);
  }
  return body;
}

function showDashboard(user) {
  state.user = user;
  el.currentUserName.textContent = user.name;
  el.currentUserRole.textContent = user.role;
  el.loginSection.hidden = true;
  el.dashboardSection.hidden = false;
  connectSocket();
}

function showLogin() {
  state.user = null;
  el.dashboardSection.hidden = true;
  el.loginSection.hidden = false;
  disconnectSocket();
}

function setConnectionState(connected) {
  el.connectionStatus.dataset.state = connected ? 'connected' : 'disconnected';
  el.connectionStatus.textContent = connected ? 'connected' : 'disconnected';
}

function renderPanel() {
  el.panelMode.textContent = state.panel.mode;

  if (countdownTimer !== null) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }

  const updateCountdown = () => {
    const endsAt = state.panel.pendingDelayEndsAt;
    if (endsAt === null) {
      el.panelCountdown.textContent = '';
      return;
    }
    const remainingMs = endsAt - Date.now();
    el.panelCountdown.textContent = remainingMs > 0 ? ` (${Math.ceil(remainingMs / 1000)}s)` : '';
  };

  updateCountdown();
  if (state.panel.pendingDelayEndsAt !== null) {
    countdownTimer = setInterval(updateCountdown, 1000);
  }

  const disarmable = state.panel.mode !== 'disarmed';
  const armable = state.panel.mode === 'disarmed';
  el.armAwayButton.disabled = !armable;
  el.armHomeButton.disabled = !armable;
  el.disarmForm.querySelector('button[type="submit"]').disabled = !disarmable;
}

/**
 * The zone list is built from DOM nodes with `textContent`, never from HTML strings: zone and sensor names are
 * typed by administrators and, since the installer role, by installers, so they must never be parsed as markup.
 */
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function sensorBadges(sensor) {
  const badges = [
    element('span', `badge ${sensor.currentState === 'breached' ? 'badge-breached' : 'badge-normal'}`, sensor.currentState),
  ];
  if (sensor.connectivityStatus === 'offline') {
    badges.push(element('span', 'badge badge-fault', 'offline'));
  }
  if (sensor.batteryLevel !== null && sensor.batteryLevel <= LOW_BATTERY_THRESHOLD_PERCENT) {
    badges.push(element('span', 'badge badge-fault', `low battery (${sensor.batteryLevel}%)`));
  }
  return badges;
}

function sensorRow(sensor) {
  const row = element('li', 'sensor-row');
  const name = element('span', 'sensor-name', `${sensor.name} `);
  name.append(element('em', '', `(${sensor.category})`));
  row.append(name);
  for (const badge of sensorBadges(sensor)) {
    row.append(' ', badge);
  }
  return row;
}

function zoneCard(zone) {
  const sensorList = element('ul');
  if (zone.sensors.length === 0) {
    const empty = element('li', 'sensor-row');
    empty.append(element('span', 'sensor-name', 'No sensors assigned.'));
    sensorList.append(empty);
  } else {
    sensorList.append(...zone.sensors.map(sensorRow));
  }
  const title = element('h3', '', zone.name);
  // A zone-restricted guest can disarm just their zone while the panel stays armed (FR-010a).
  if ((state.panel.disarmedZoneIds ?? []).includes(zone.id)) {
    title.append(' ', element('span', 'badge badge-fault', 'zone disarmed'));
  }
  const card = element('li', 'zone-card');
  card.append(title, sensorList);
  return card;
}

function renderZones() {
  el.zoneList.replaceChildren(...state.zones.map(zoneCard));
}

function applySensorPatch(sensorId, changes) {
  for (const zone of state.zones) {
    const sensor = zone.sensors.find((candidate) => candidate.id === sensorId);
    if (sensor) {
      Object.assign(sensor, changes);
      break;
    }
  }
  renderZones();
}

function connectSocket() {
  disconnectSocket();
  socket = new WebSocket(streamUrl());

  socket.addEventListener('open', () => setConnectionState(true));
  socket.addEventListener('close', () => setConnectionState(false));
  socket.addEventListener('error', () => setConnectionState(false));

  socket.addEventListener('message', (messageEvent) => {
    let message;
    try {
      message = JSON.parse(messageEvent.data);
    } catch {
      return;
    }

    switch (message.type) {
      case 'snapshot':
        state.panel = message.panel;
        state.zones = message.zones;
        renderPanel();
        renderZones();
        break;
      case 'panel.changed':
        state.panel = {
          mode: message.mode,
          pendingDelayEndsAt: message.pendingDelayEndsAt,
          disarmedZoneIds: message.disarmedZoneIds ?? [],
        };
        renderPanel();
        renderZones(); // the zone cards show which zones are disarmed
        break;
      case 'sensor.changed':
        applySensorPatch(message.sensorId, { currentState: message.currentState });
        break;
      case 'sensor.fault':
        applySensorPatch(message.sensorId, {
          connectivityStatus: message.connectivityStatus,
          batteryLevel: message.batteryLevel,
        });
        break;
      default:
        break;
    }
  });
}

function disconnectSocket() {
  if (socket !== null) {
    socket.close();
    socket = null;
  }
  setConnectionState(false);
}

async function refreshZones() {
  state.zones = await api('/zones');
  renderZones();
}

/**
 * The Home Assistant link card is for administrators. There is no "who am I" endpoint, so it asks for the list and
 * shows itself only when the server allows it (a 403 for anyone else, a 401 before login).
 */
async function refreshHaLinks() {
  try {
    const links = await api('/ha-links');
    el.haLinksSection.hidden = false;
    el.haLinkList.replaceChildren(
      ...links.map((link) => {
        const row = element('li', 'sensor-row');
        row.append(element('span', 'sensor-name', link.label));
        const revoke = element('button', '', 'Revoke');
        revoke.type = 'button';
        revoke.addEventListener('click', async () => {
          el.haLinkError.textContent = '';
          try {
            await api(`/ha-links/${encodeURIComponent(link.id)}`, { method: 'DELETE' });
            await refreshHaLinks();
          } catch (err) {
            el.haLinkError.textContent = err.message;
          }
        });
        row.append(' ', revoke);
        return row;
      }),
    );
  } catch {
    el.haLinksSection.hidden = true;
  }
}

el.haLinkForm.addEventListener('submit', async (submitEvent) => {
  submitEvent.preventDefault();
  el.haLinkError.textContent = '';
  el.haLinkToken.hidden = true;
  const label = new FormData(el.haLinkForm).get('label');
  try {
    const created = await api('/ha-links', { method: 'POST', body: JSON.stringify({ label }) });
    el.haLinkTokenValue.textContent = created.token;
    el.haLinkToken.hidden = false;
    await refreshHaLinks();
  } catch (err) {
    el.haLinkError.textContent = err.message;
  }
});

el.haLinkCopy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(el.haLinkTokenValue.textContent);
    el.haLinkCopy.textContent = 'Copied';
  } catch {
    // Clipboard access can be blocked inside Home Assistant's frame; the token is selectable text.
    el.haLinkError.textContent = 'Could not copy automatically. Select the token and copy it.';
  }
});

el.loginForm.addEventListener('submit', async (submitEvent) => {
  submitEvent.preventDefault();
  el.loginError.textContent = '';
  const code = new FormData(el.loginForm).get('code');
  try {
    const user = await api('/auth/login', { method: 'POST', body: JSON.stringify({ code }) });
    el.loginForm.reset();
    showDashboard(user);
    state.panel = await api('/panel');
    renderPanel();
    await refreshZones();
    await refreshHaLinks();
  } catch (err) {
    el.loginError.textContent = err.message;
  }
});

/**
 * First run only: while no account exists the server accepts `POST /users` for an administrator without a login.
 * Afterwards it answers 401, which is what this shows. The new administrator is then signed in with the same code.
 */
el.setupForm.addEventListener('submit', async (submitEvent) => {
  submitEvent.preventDefault();
  el.setupError.textContent = '';
  const { name, code, confirmCode } = Object.fromEntries(new FormData(el.setupForm));
  try {
    await api('/users', { method: 'POST', body: JSON.stringify({ name, role: 'administrator', code, confirmCode }) });
    const user = await api('/auth/login', { method: 'POST', body: JSON.stringify({ code }) });
    el.setupForm.reset();
    el.setupDetails.open = false;
    showDashboard(user);
    state.panel = await api('/panel');
    renderPanel();
    await refreshZones();
    await refreshHaLinks();
  } catch (err) {
    el.setupError.textContent = err.message;
  }
});

el.logoutButton.addEventListener('click', async () => {
  try {
    await api('/auth/logout', { method: 'POST' });
  } finally {
    showLogin();
  }
});

async function arm(mode) {
  el.panelError.textContent = '';
  try {
    state.panel = await api('/panel/arm', { method: 'POST', body: JSON.stringify({ mode }) });
    renderPanel();
  } catch (err) {
    el.panelError.textContent = err.message;
  }
}

el.armAwayButton.addEventListener('click', () => arm('armed_away'));
el.armHomeButton.addEventListener('click', () => arm('armed_home'));

el.disarmForm.addEventListener('submit', async (submitEvent) => {
  submitEvent.preventDefault();
  el.panelError.textContent = '';
  const code = new FormData(el.disarmForm).get('code');
  try {
    state.panel = await api('/panel/disarm', { method: 'POST', body: JSON.stringify({ code }) });
    el.disarmForm.reset();
    renderPanel();
  } catch (err) {
    el.panelError.textContent = err.message;
  }
});

// On load, GET /panel doubles as a session check: 401 means "not logged in
// yet" (there is no dedicated "who am I" endpoint in contracts/rest-api.md),
// so the login form is the fallback rather than a dashboard error state.
(async function init() {
  try {
    state.panel = await api('/panel');
    renderPanel();
    await refreshZones();
    el.loginSection.hidden = true;
    el.dashboardSection.hidden = false;
    el.currentUserName.textContent = '';
    el.currentUserRole.textContent = '';
    connectSocket();
    await refreshHaLinks();
  } catch {
    showLogin();
  }
})();
