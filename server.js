const express = require('express');
const { createServer } = require('http');
const { WebSocketServer } = require('ws');
const mineflayer = require('mineflayer');
const { mineflayer: mineflayerViewer } = require('prismarine-viewer');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const server = createServer(app);
const wss = new WebSocketServer({ server });

let bot = null;
let botConfig = null;
let autoReconnect = true;
let reconnectTimer = null;
let viewerStarted = false;
const VIEWER_PORT = 3007;

// Broadcast to all connected WebSocket clients
function broadcast(type, data) {
  const msg = JSON.stringify({ type, data, timestamp: Date.now() });
  wss.clients.forEach(client => {
    if (client.readyState === 1) client.send(msg);
  });
}

function log(level, message) {
  console.log(`[${level.toUpperCase()}] ${message}`);
  broadcast('log', { level, message });
}

function createBot(config) {
  if (bot) {
    try { bot.quit(); } catch (e) {}
    bot = null;
  }

  botConfig = config;
  log('info', `Connecting to ${config.host}:${config.port} as ${config.username}...`);

  try {
    bot = mineflayer.createBot({
      host: config.host,
      port: parseInt(config.port) || 25565,
      username: config.username,
      password: config.password || undefined,
      version: config.version || false,
      auth: config.auth || 'offline',
      checkTimeoutInterval: 60000,
      keepAlive: true,
    });

    setupBotEvents(bot);

    // Start prismarine viewer (bot POV) once
    if (!viewerStarted) {
      bot.once('spawn', () => {
        try {
          mineflayerViewer(bot, { port: VIEWER_PORT, firstPerson: true });
          viewerStarted = true;
          log('success', `Bot POV viewer started on port ${VIEWER_PORT}`);
          broadcast('viewer_ready', { port: VIEWER_PORT });
        } catch (e) {
          log('warn', `Viewer could not start: ${e.message}`);
        }
      });
    }

  } catch (err) {
    log('error', `Failed to create bot: ${err.message}`);
    scheduleReconnect();
  }
}

function setupBotEvents(b) {
  b.on('login', () => {
    log('success', `Bot logged in as ${b.username}`);
    broadcast('status', { connected: true, username: b.username });
  });

  b.on('spawn', () => {
    log('success', 'Bot spawned in world');
    broadcast('status', {
      connected: true,
      username: b.username,
      health: b.health,
      food: b.food,
      position: b.entity?.position,
      dimension: b.game?.dimension,
    });
  });

  b.on('chat', (username, message) => {
    if (username === b.username) return;
    log('chat', `<${username}> ${message}`);
    broadcast('chat', { username, message, type: 'player' });
  });

  b.on('whisper', (username, message) => {
    log('whisper', `[${username} → you] ${message}`);
    broadcast('chat', { username, message, type: 'whisper' });
  });

  b.on('message', (jsonMsg) => {
    const text = jsonMsg.toString();
    broadcast('chat', { username: 'SERVER', message: text, type: 'server' });
  });

  b.on('health', () => {
    broadcast('stats', {
      health: b.health,
      food: b.food,
      saturation: b.foodSaturation,
      experience: b.experience?.level,
    });
  });

  b.on('move', () => {
    if (b.entity) {
      broadcast('position', {
        x: b.entity.position.x.toFixed(2),
        y: b.entity.position.y.toFixed(2),
        z: b.entity.position.z.toFixed(2),
        yaw: b.entity.yaw?.toFixed(2),
        pitch: b.entity.pitch?.toFixed(2),
      });
    }
  });

  b.on('playerJoined', (player) => {
    broadcast('player_event', { type: 'join', username: player.username });
    broadcast('playerlist', getPlayerList());
    log('info', `${player.username} joined the server`);
  });

  b.on('playerLeft', (player) => {
    broadcast('player_event', { type: 'leave', username: player.username });
    broadcast('playerlist', getPlayerList());
    log('info', `${player.username} left the server`);
  });

  b.on('kicked', (reason) => {
    log('error', `Bot was kicked: ${reason}`);
    broadcast('status', { connected: false, reason: `Kicked: ${reason}` });
    scheduleReconnect();
  });

  b.on('end', (reason) => {
    log('warn', `Connection ended: ${reason}`);
    broadcast('status', { connected: false, reason });
    scheduleReconnect();
  });

  b.on('error', (err) => {
    log('error', `Bot error: ${err.message}`);
    broadcast('status', { connected: false, reason: err.message });
    scheduleReconnect();
  });

  b.on('death', () => {
    log('warn', 'Bot died! Respawning...');
    broadcast('event', { type: 'death' });
    setTimeout(() => { try { b.respawn(); } catch (e) {} }, 1000);
  });
}

function scheduleReconnect() {
  if (!autoReconnect || !botConfig) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  log('info', 'Reconnecting in 10 seconds...');
  reconnectTimer = setTimeout(() => {
    if (botConfig) createBot(botConfig);
  }, 10000);
}

function getPlayerList() {
  if (!bot) return [];
  return Object.values(bot.players || {}).map(p => ({
    username: p.username,
    ping: p.ping,
    gamemode: p.gamemode,
  }));
}

// REST API
app.get('/status', (req, res) => {
  res.json({
    connected: bot && bot.entity ? true : false,
    username: bot?.username,
    health: bot?.health,
    food: bot?.food,
    position: bot?.entity?.position,
    players: getPlayerList(),
  });
});

app.post('/connect', (req, res) => {
  const { host, port, username, password, auth, version } = req.body;
  if (!host || !username) return res.status(400).json({ error: 'host and username required' });
  autoReconnect = true;
  createBot({ host, port: port || 25565, username, password, auth: auth || 'offline', version });
  res.json({ ok: true });
});

app.post('/disconnect', (req, res) => {
  autoReconnect = false;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (bot) {
    try { bot.quit('Disconnected by user'); } catch (e) {}
    bot = null;
  }
  broadcast('status', { connected: false, reason: 'Disconnected by user' });
  res.json({ ok: true });
});

app.post('/chat', (req, res) => {
  const { message } = req.body;
  if (!bot || !bot.entity) return res.status(400).json({ error: 'Bot not connected' });
  if (!message) return res.status(400).json({ error: 'message required' });
  bot.chat(message);
  broadcast('chat', { username: bot.username, message, type: 'self' });
  res.json({ ok: true });
});

app.post('/command', (req, res) => {
  const { command } = req.body;
  if (!bot || !bot.entity) return res.status(400).json({ error: 'Bot not connected' });
  bot.chat(command.startsWith('/') ? command : `/${command}`);
  log('cmd', `Executed command: ${command}`);
  res.json({ ok: true });
});

app.post('/action', (req, res) => {
  const { action } = req.body;
  if (!bot || !bot.entity) return res.status(400).json({ error: 'Bot not connected' });

  try {
    switch (action) {
      case 'jump': bot.setControlState('jump', true); setTimeout(() => bot.setControlState('jump', false), 300); break;
      case 'sneak': bot.setControlState('sneak', !bot.getControlState('sneak')); break;
      case 'forward': bot.setControlState('forward', true); setTimeout(() => bot.setControlState('forward', false), 1000); break;
      case 'attack': bot.swingArm(); break;
      case 'respawn': bot.respawn(); break;
      case 'look_up': bot.look(bot.entity.yaw, -Math.PI / 2, true); break;
      case 'look_down': bot.look(bot.entity.yaw, Math.PI / 2, true); break;
      case 'spin': bot.look(bot.entity.yaw + Math.PI, 0, true); break;
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/players', (req, res) => {
  res.json(getPlayerList());
});

// WebSocket
wss.on('connection', (ws) => {
  log('info', 'Dashboard connected');
  ws.send(JSON.stringify({
    type: 'status',
    data: {
      connected: bot && bot.entity ? true : false,
      username: bot?.username,
      health: bot?.health,
      food: bot?.food,
    },
    timestamp: Date.now(),
  }));
  ws.send(JSON.stringify({ type: 'playerlist', data: getPlayerList(), timestamp: Date.now() }));

  ws.on('close', () => log('info', 'Dashboard disconnected'));
});

const PORT = process.env.PORT || 3006;
server.listen(PORT, () => {
  console.log(`🟢 Minecraft Bot Server running on port ${PORT}`);
  console.log(`📡 WebSocket available on ws://localhost:${PORT}`);
  console.log(`🎮 Bot POV Viewer will start on port ${VIEWER_PORT} after bot spawns`);
});
