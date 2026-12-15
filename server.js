const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_GUESTS = Math.max(1, Number(process.env.SSIRO_MAX_GUESTS || 6));
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';

function resolveFfmpegPath() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) return process.env.FFMPEG_PATH;
  try {
    let staticPath = require('ffmpeg-static');
    if (staticPath) {
      staticPath = staticPath.replace('app.asar', 'app.asar.unpacked');
      if (fs.existsSync(staticPath)) return staticPath;
    }
  } catch (e) {}
  return 'ffmpeg';
}

const FFMPEG_BIN = resolveFfmpegPath();
let detectedVideoEncoder = 'libx264';
let ffmpegReady = false;

function detectHardwareEncoder() {
  try {
    const verProbe = spawn(FFMPEG_BIN, ['-version']);
    verProbe.on('close', code => {
      if (code === 0) ffmpegReady = true;
    });
    verProbe.on('error', () => { ffmpegReady = false; });
  } catch (e) {}

  const candidates = ['h264_nvenc', 'h264_qsv', 'h264_amf'];
  const tryNext = idx => {
    if (idx >= candidates.length) {
      detectedVideoEncoder = 'libx264';
      return;
    }
    const enc = candidates[idx];
    try {
      const probe = spawn(FFMPEG_BIN, [
        '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=0.1',
        '-c:v', enc, '-f', 'null', '-'
      ]);
      probe.on('close', code => {
        if (code === 0) {
          detectedVideoEncoder = enc;
        } else {
          tryNext(idx + 1);
        }
      });
      probe.on('error', () => tryNext(idx + 1));
    } catch (e) {
      tryNext(idx + 1);
    }
  };
  tryNext(0);
}
detectHardwareEncoder();

const app = express();
app.set('trust proxy', true);
app.use(cors());
app.use(express.json({ limit: '40mb' }));
// SECURITY: never serve the project folder. Only the guest page is public.
// (Earlier code served __dirname, which exposed server.js, the PIN file and the encrypted vault via the tunnel.)
app.get(['/index.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Public branding files (logo/icons only - a fixed whitelist, never the folder).
const BRANDING_FILES = new Set(['logo.png','logo-1024.png','icon.png','icon-192.png','favicon.png','apple-touch-icon.png','og.png']);
app.get('/branding/:file', (req, res) => {
  const f = String(req.params.file || '');
  if (!BRANDING_FILES.has(f)) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'branding', f));
});
// Locally bundled UI libraries (Tailwind CSS, Font Awesome, fonts, pdf.js) so the studio works fully offline.
const VENDOR_DIR = path.join(__dirname, 'vendor');
app.get(/^\/vendor\/(.+)$/, (req, res) => {
  const rel = decodeURIComponent(req.params[0] || '');
  const full = path.resolve(VENDOR_DIR, rel);
  if (!full.startsWith(VENDOR_DIR + path.sep) || !/\.(css|js|woff2|woff|ttf|wasm|tflite|binarypb|data)$/i.test(full) || !fs.existsSync(full)) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=604800');
  res.sendFile(full);
});

app.get('/favicon.ico', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'branding', 'favicon.png'));
});

// Create HTTP server instance early so both app and Socket.io bind cleanly
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 2e7 // 20 MB: enough for live / recording chunks, limits memory abuse
});

// Safe fetch resolver supporting both Node 18+ native fetch and fallback
async function getFetchInstance() {
  if (typeof globalThis.fetch === 'function') {
    return globalThis.fetch;
  }
  try {
    const mod = await import('node-fetch');
    return mod.default || mod;
  } catch (err) {
    throw new Error('Native fetch unavailable and node-fetch package not found.');
  }
}

// In-memory room registry (flagged GPS emails & active participants)
const rooms = new Map();
const ipGeoCache = new Map();
const reverseGeoCache = new Map();
const callerVisitCounter = new Map();
let localWanGeoCache = { expires: 0, data: null };
const activeFfmpegProcesses = new Map();
const activeYoutubeChatPollers = new Map();
const activeRecordingStreams = new Map();

// Recordings go to a folder YOU choose (default: D:\SSIRO-Studio\Recordings if a D: drive exists,
// else Videos\SSIRO-Studio) so the C: drive never fills up. Nothing else big is stored.
const STORAGE_CFG = path.join(process.env.SSIRO_DATA_DIR || __dirname, 'assets', 'storage.json');
function defaultRecordingsDir() {
  if (process.env.SSIRO_RECORDINGS_DIR) return process.env.SSIRO_RECORDINGS_DIR;
  if (process.platform === 'win32' && fs.existsSync('D:\\')) return 'D:\\SSIRO-Studio\\Recordings';
  return path.join(os.homedir(), 'Videos', 'SSIRO-Studio');
}
function loadRecordingsDir() {
  try {
    const c = JSON.parse(fs.readFileSync(STORAGE_CFG, 'utf8'));
    if (c && c.recordingsDir) return String(c.recordingsDir);
  } catch (e) {}
  return defaultRecordingsDir();
}
let RECORDINGS_DIR = loadRecordingsDir();
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024; // stop recording below 2 GB free
function ensureRecordingsDir() {
  try {
    if (!fs.existsSync(RECORDINGS_DIR)) fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
  } catch (e) {}
}

const MEMES_DIR = path.join(process.env.SSIRO_DATA_DIR || __dirname, 'memes');
function ensureMemesDir() {
  try {
    if (!fs.existsSync(MEMES_DIR)) fs.mkdirSync(MEMES_DIR, { recursive: true });
  } catch (e) {}
}

const ASSETS_DIR = path.join(process.env.SSIRO_DATA_DIR || __dirname, 'assets');
function ensureAssetsDir() {
  try {
    if (!fs.existsSync(ASSETS_DIR)) fs.mkdirSync(ASSETS_DIR, { recursive: true });
  } catch (e) {}
}

const PIN_CONFIG_FILE = path.join(ASSETS_DIR, 'host_security.json');
const validHostTokens = new Set();

function readHostPin() {
  if (process.env.HOST_ACCESS_PIN) return String(process.env.HOST_ACCESS_PIN).trim();
  try {
    if (fs.existsSync(PIN_CONFIG_FILE)) {
      const d = JSON.parse(fs.readFileSync(PIN_CONFIG_FILE, 'utf8'));
      return String(d.pin || '').trim();
    }
  } catch (e) {}
  return '';
}
function saveHostPin(pin) {
  ensureAssetsDir();
  validHostTokens.clear();
  try {
    fs.writeFileSync(PIN_CONFIG_FILE, JSON.stringify({ pin: String(pin || '').trim() }));
  } catch (e) {}
}
function issueHostSessionToken() {
  const token = crypto.randomBytes(24).toString('hex');
  if (validHostTokens.size > 100) {
    validHostTokens.delete(validHostTokens.values().next().value);
  }
  validHostTokens.add(token);
  return token;
}
function parseCookieToken(cookieHeader) {
  const raw = String(cookieHeader || '');
  const m = raw.match(/(?:^|;\s*)ssiro_host_token=([a-f0-9]+)/i);
  return m ? m[1] : '';
}

const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
// True only when the request comes straight from this PC (not through a Cloudflare tunnel / proxy / LAN).
function isDirectLocalReq(reqLike) {
  const req = (reqLike && reqLike.request) || reqLike || {};
  const h = req.headers || {};
  if (h['cf-connecting-ip'] || h['cf-ray'] || h['x-forwarded-for'] || h['x-real-ip'] || h['forwarded']) return false;
  // A web page open in the host's own browser (another site, or a DNS-rebinding trick) must not count as the host:
  // the Host header and, when sent, the Origin must both be this PC.
  if (h.host && !LOCAL_HOST_RE.test(String(h.host))) return false;
  if (h.origin) {
    let oh = '';
    try { oh = new URL(String(h.origin)).host; } catch (e) { return false; }
    if (!LOCAL_HOST_RE.test(oh)) return false;
  }
  const raw = (reqLike && reqLike.handshake && reqLike.handshake.address) || (req.socket && req.socket.remoteAddress) || '';
  const ip = String(raw).replace('::ffff:', '');
  return ip === '127.0.0.1' || ip === '::1';
}
function isTokenValidForReq(req) {
  const pin = readHostPin();
  if (!pin) return isDirectLocalReq(req);
  const token = String((req.headers && req.headers['x-host-token']) || parseCookieToken(req.headers && req.headers.cookie) || '');
  return Boolean(token && validHostTokens.has(token));
}
function requireHostAuth(req, res, next) {
  if (isTokenValidForReq(req)) return next();
  return res.status(401).json({ ok: false, error: 'Host authentication required' });
}
function isHostSocketAuthorized(socket) {
  const pin = readHostPin();
  if (!pin) return isDirectLocalReq(socket);
  const authTok = socket.handshake && socket.handshake.auth && socket.handshake.auth.hostToken;
  const cookieTok = parseCookieToken(socket.handshake && socket.handshake.headers && socket.handshake.headers.cookie);
  const tok = String(authTok || cookieTok || '');
  return Boolean(tok && validHostTokens.has(tok));
}
function isBlockedRemoteUrl(urlStr) {
  let parsed;
  try { parsed = new URL(String(urlStr || '').trim()); } catch (e) { return { blocked: true, reason: 'Invalid URL' }; }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { blocked: true, reason: 'Only http/https URLs allowed' };
  }
  const hostLow = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    hostLow === 'localhost' ||
    hostLow === '::1' ||
    hostLow === '0.0.0.0' ||
    hostLow.endsWith('.local') ||
    hostLow.startsWith('127.') ||
    hostLow.startsWith('10.') ||
    hostLow.startsWith('192.168.') ||
    hostLow.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostLow) ||
    /^(fc|fd|fe80:)/i.test(hostLow)
  ) {
    return { blocked: true, reason: 'Local or private network URLs are not allowed' };
  }
  return { blocked: false, parsed };
}
function stopFfmpegRoom(rid) {
  const rec = rid && activeFfmpegProcesses.get(rid);
  if (!rec) return;
  activeFfmpegProcesses.delete(rid);
  const proc = rec.proc || rec;
  try {
    if (proc.stdin && !proc.stdin.destroyed) proc.stdin.end();
  } catch (e) {}
  const killTimer = setTimeout(() => {
    try {
      if (!proc.killed) proc.kill('SIGKILL');
    } catch (e) {}
  }, 2500);
  if (typeof killTimer.unref === 'function') killTimer.unref();
  proc.once('close', () => clearTimeout(killTimer));
}

// Finishes the YouTube broadcasts that "Go Live" created, so the video ends right away instead of waiting for auto-stop.
async function endYoutubeBroadcasts(rid) {
  const room = rid && rooms.get(rid);
  if (room) { room.liveChatId = ''; }
  const entries = [...preparedOauthTargets.entries()].filter(([, v]) => v && v.broadcastId);
  if (!entries.length) return;
  const fetchFn = await getFetchInstance();
  for (const [key, v] of entries) {
    preparedOauthTargets.delete(key);
    try {
      const token = await refreshYouTubeChannelToken(v.channelId || String(key).replace(/#v$/, ''));
      await fetchFn(`https://www.googleapis.com/youtube/v3/liveBroadcasts/transition?broadcastStatus=complete&id=${encodeURIComponent(v.broadcastId)}&part=status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      });
    } catch (e) {}
  }
}

// ---------------- Facebook Pages (official Graph API, free) ----------------
const FB_GRAPH = 'https://graph.facebook.com/v21.0';
const preparedFbTargets = new Map(); // pageId -> { pageId, liveVideoId, rtmpUrl, token, needsPublish }

async function fbGraph(method, pathAndQuery, params) {
  const fetchFn = await getFetchInstance();
  const url = pathAndQuery.startsWith('http') ? pathAndQuery : FB_GRAPH + pathAndQuery;
  const opts = { method };
  if (params && method !== 'GET') {
    opts.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    opts.body = new URLSearchParams(params).toString();
  }
  const r = await fetchFn(url, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) {
    const m = (d.error && (d.error.error_user_msg || d.error.message)) || `Facebook HTTP ${r.status}`;
    throw new Error(m);
  }
  return d;
}

function getFbPage(vault, pageId) {
  const fb = vault.facebook || {};
  return (fb.pages || []).find(p => p.id === String(pageId));
}

async function publishFacebookLive(prep) {
  if (!prep || !prep.needsPublish || !prep.liveVideoId) return;
  prep.needsPublish = false;
  await fbGraph('POST', `/${encodeURIComponent(prep.liveVideoId)}`, { status: 'LIVE_NOW', access_token: prep.token });
}

async function endFacebookLives() {
  const entries = [...preparedFbTargets.values()];
  preparedFbTargets.clear();
  for (const p of entries) {
    try { await fbGraph('POST', `/${encodeURIComponent(p.liveVideoId)}`, { end_live_video: 'true', access_token: p.token }); } catch (e) {}
  }
}

const VAULT_DIR = ASSETS_DIR; // user-data folder (packaged EXE is read-only inside app.asar)
const VAULT_KEY_PATH = path.join(VAULT_DIR, '.vault.key');
const VAULT_ENC_PATH = path.join(VAULT_DIR, 'oauth_vault.enc');
const pendingOauthStates = new Map();
const preparedOauthTargets = new Map();

function ensureVaultDir() {
  try {
    if (!fs.existsSync(VAULT_DIR)) fs.mkdirSync(VAULT_DIR, { recursive: true });
  } catch (e) {}
}

function getOrCreateVaultKey() {
  ensureVaultDir();
  try {
    if (fs.existsSync(VAULT_KEY_PATH)) {
      const hex = fs.readFileSync(VAULT_KEY_PATH, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
    }
  } catch (e) {}
  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(VAULT_KEY_PATH, key.toString('hex'), { mode: 0o600 });
  } catch (e) {}
  return key;
}

function readEncryptedVault() {
  const defaults = {
    googleClientId: GOOGLE_CLIENT_ID || '',
    googleClientSecret: '',
    youtubeChannels: [],
    facebook: { pages: [] },
    destinations: null
  };
  try {
    if (!fs.existsSync(VAULT_ENC_PATH)) return defaults;
    const payload = JSON.parse(fs.readFileSync(VAULT_ENC_PATH, 'utf8'));
    if (!payload || !payload.iv || !payload.tag || !payload.data) return defaults;
    const key = getOrCreateVaultKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'hex'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(payload.data, 'hex')),
      decipher.final()
    ]).toString('utf8');
    const parsed = JSON.parse(plain);
    return Object.assign(defaults, parsed, {
      youtubeChannels: Array.isArray(parsed.youtubeChannels) ? parsed.youtubeChannels : [],
      facebook: parsed.facebook && typeof parsed.facebook === 'object' ? parsed.facebook : { pages: [] },
      destinations: Array.isArray(parsed.destinations) ? parsed.destinations : null
    });
  } catch (e) {
    return defaults;
  }
}

function writeEncryptedVault(vaultObj) {
  ensureVaultDir();
  const key = getOrCreateVaultKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(vaultObj), 'utf8'),
    cipher.final()
  ]);
  const tag = cipher.getAuthTag();
  const payload = {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    data: encrypted.toString('hex'),
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(VAULT_ENC_PATH, JSON.stringify(payload), { mode: 0o600 });
}

function signVerifiedGoogleToken(email, name, sub) {
  const key = getOrCreateVaultKey();
  const exp = Date.now() + 12 * 3600 * 1000;
  const body = Buffer.from(JSON.stringify({ email, name, sub, exp }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyGoogleProofToken(token, expectedEmail) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    const key = getOrCreateVaultKey();
    const expectedSig = crypto.createHmac('sha256', key).update(body).digest('base64url');
    if (sig !== expectedSig) return null;
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed || !parsed.email || Date.now() > Number(parsed.exp || 0)) return null;
    if (expectedEmail && String(parsed.email).toLowerCase() !== String(expectedEmail).trim().toLowerCase()) return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

async function refreshYouTubeChannelToken(channelId) {
  const vault = readEncryptedVault();
  const ch = vault.youtubeChannels.find(c => c.channelId === channelId);
  if (!ch) throw new Error('YouTube channel not found in encrypted vault');
  if (ch.accessToken && ch.expiresAt && Date.now() < Number(ch.expiresAt) - 60000) {
    return ch.accessToken;
  }
  if (!ch.refreshToken) {
    if (ch.accessToken) return ch.accessToken;
    throw new Error('Refresh token missing — please reconnect this YouTube channel');
  }
  if (!vault.googleClientId || !vault.googleClientSecret) {
    throw new Error('Google OAuth Client ID & Secret not configured');
  }
  const fetchFn = await getFetchInstance();
  const body = new URLSearchParams({
    client_id: vault.googleClientId,
    client_secret: vault.googleClientSecret,
    refresh_token: ch.refreshToken,
    grant_type: 'refresh_token'
  });
  const r = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || 'Failed to refresh YouTube token');
  }
  ch.accessToken = data.access_token;
  ch.expiresAt = Date.now() + (Number(data.expires_in || 3600) * 1000);
  writeEncryptedVault(vault);
  return ch.accessToken;
}

function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      hostSocketId: null,
      flaggedGpsEmails: [],
      requireAllGps: false,
      requireGoogleAuth: false,
      guests: new Map(),
      liveChatId: null,
      nextPageToken: null,
      youtubeAccessToken: '',
      youtubeChannelId: '',
      poll: {
        visible: false,
        question: 'Is Rakhigarhi the largest Harappan site?',
        optA: 'Yes, Proven',
        optB: 'Needs Research',
        votesA: 0,
        votesB: 0,
        chatVotes: 0,
        webVotes: 0,
        voters: new Map(),
        lastVoterText: ''
      }
    });
  }
  return rooms.get(roomId);
}

function serializeRoomPoll(room) {
  const p = room.poll;
  return {
    visible: Boolean(p.visible),
    question: p.question,
    optA: p.optA,
    optB: p.optB,
    votesA: p.votesA,
    votesB: p.votesB,
    chatVotes: p.chatVotes,
    webVotes: p.webVotes,
    total: p.votesA + p.votesB,
    lastVoterText: p.lastVoterText || ''
  };
}

function castRoomVote(room, voterKey, side, source, voterName) {
  if (!room || !room.poll) return { changed: false };
  const cleanSide = String(side || '').toUpperCase();
  if (cleanSide !== 'A' && cleanSide !== 'B') return { changed: false };
  const p = room.poll;
  const key = String(voterKey || ('anon_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)));
  const existing = p.voters.get(key);
  if (existing && existing.side === cleanSide) {
    return { changed: false, state: serializeRoomPoll(room) };
  }
  const cleanName = String(voterName || 'Viewer').trim().slice(0, 28) || 'Viewer';
  const cleanSource = source === 'yt' ? 'yt' : (source === 'guest' ? 'guest' : 'web');
  p.voters.set(key, { side: cleanSide, source: cleanSource, name: cleanName });

  let a = 0, b = 0, chatV = 0, webV = 0;
  for (const v of p.voters.values()) {
    if (v.side === 'A') a++;
    else if (v.side === 'B') b++;
    if (v.source === 'yt') chatV++;
    else webV++;
  }
  p.votesA = a;
  p.votesB = b;
  p.chatVotes = chatV;
  p.webVotes = webV;
  const srcTag = cleanSource === 'yt' ? 'YouTube Chat' : (cleanSource === 'guest' ? 'Guest' : 'Web Link');
  p.lastVoterText = `${cleanName} (${srcTag}) → ${cleanSide === 'A' ? p.optA : p.optB}`;
  return { changed: true, state: serializeRoomPoll(room) };
}

function extractClientIp(socketOrReq) {
  const req = socketOrReq.request || socketOrReq;
  const headers = req.headers || {};
  const forwarded = headers['cf-connecting-ip'] || headers['x-forwarded-for'] || headers['x-real-ip'];
  if (forwarded) {
    const list = Array.isArray(forwarded) ? forwarded[0] : String(forwarded).split(',')[0];
    return normalizeIp(list.trim());
  }
  const raw = (socketOrReq.handshake && socketOrReq.handshake.address) ||
              (req.socket && req.socket.remoteAddress) ||
              '127.0.0.1';
  return normalizeIp(raw);
}

function normalizeIp(raw) {
  let ip = String(raw || '').trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip || '127.0.0.1';
}

function isLocalOrPrivateIp(ip) {
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  return false;
}

const CALLER_HISTORY_FILE = path.join(ASSETS_DIR, 'caller_history.json');

function loadCallerHistoryStore() {
  try {
    if (fs.existsSync(CALLER_HISTORY_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CALLER_HISTORY_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (e) {}
  return { byKey: {} };
}

function saveCallerHistoryStore(store) {
  ensureAssetsDir();
  try {
    const keys = Object.keys(store.byKey || {});
    if (keys.length > 500) {
      keys.sort((a, b) => (store.byKey[a].lastSeenMs || 0) - (store.byKey[b].lastSeenMs || 0));
      keys.slice(0, keys.length - 500).forEach(k => delete store.byKey[k]);
    }
    fs.writeFileSync(CALLER_HISTORY_FILE, JSON.stringify(store));
  } catch (e) {}
}

function recordCallerIdentityHistory({ uid, email, ip, wanIp, name }) {
  const cleanName = String(name || '').trim().slice(0, 60);
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanUid = String(uid || '').trim();
  const keys = [];
  if (cleanUid) keys.push('uid:' + cleanUid);
  if (cleanEmail && !cleanEmail.endsWith('@thessiro.com')) keys.push('email:' + cleanEmail);
  const effectiveIp = wanIp || (!isLocalOrPrivateIp(ip) ? ip : '');
  if (!keys.length && effectiveIp) keys.push('ip:' + effectiveIp);
  if (!keys.length) {
    return { firstUsedName: cleanName, knownNames: cleanName ? [cleanName] : [], knownEmails: cleanEmail ? [cleanEmail] : [], totalVisits: 1, aliasChanged: false };
  }

  const store = loadCallerHistoryStore();
  if (!store.byKey) store.byKey = {};
  const mergedNames = [];
  const mergedEmails = [];
  let firstUsedName = cleanName;
  let earliestMs = Date.now();
  let maxVisits = 0;

  keys.forEach(k => {
    const entry = store.byKey[k];
    if (!entry) return;
    if (entry.firstSeenMs && entry.firstSeenMs <= earliestMs && entry.firstUsedName) {
      earliestMs = entry.firstSeenMs;
      firstUsedName = entry.firstUsedName;
    }
    if (entry.visits && entry.visits > maxVisits) maxVisits = entry.visits;
    if (Array.isArray(entry.names)) entry.names.forEach(n => { if (n && !mergedNames.includes(n)) mergedNames.push(n); });
    if (Array.isArray(entry.emails)) entry.emails.forEach(em => { if (em && !mergedEmails.includes(em)) mergedEmails.push(em); });
  });

  if (!firstUsedName && mergedNames.length) firstUsedName = mergedNames[0];
  if (cleanName && !mergedNames.includes(cleanName)) mergedNames.push(cleanName);
  if (cleanEmail && !mergedEmails.includes(cleanEmail)) mergedEmails.push(cleanEmail);
  const nowMs = Date.now();
  const totalVisits = maxVisits + 1;

  keys.forEach(k => {
    store.byKey[k] = {
      firstUsedName: firstUsedName || cleanName,
      names: mergedNames.slice(-10),
      emails: mergedEmails.slice(-6),
      firstSeenMs: earliestMs,
      lastSeenMs: nowMs,
      visits: totalVisits
    };
  });
  saveCallerHistoryStore(store);

  const aliasChanged = Boolean(
    cleanName && (mergedNames.length > 1 || (firstUsedName && firstUsedName.toLowerCase() !== cleanName.toLowerCase()))
  );
  return {
    firstUsedName: firstUsedName || cleanName,
    knownNames: mergedNames.slice(-10),
    knownEmails: mergedEmails.slice(-6),
    firstSeenAt: new Date(earliestMs).toISOString(),
    totalVisits,
    aliasChanged
  };
}

async function fetchIpApiRecord(targetIp) {
  const fields = 'status,query,country,countryCode,region,regionName,city,district,zip,lat,lon,timezone,isp,org,as,mobile,proxy,hosting';
  const endpoint = targetIp
    ? `http://ip-api.com/json/${encodeURIComponent(targetIp)}?fields=${fields}`
    : `http://ip-api.com/json/?fields=${fields}`;
  const fetchFn = await getFetchInstance();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2200);
  try {
    const resp = await fetchFn(endpoint, { signal: controller.signal });
    if (resp.ok) {
      const d = await resp.json();
      if (d && d.status === 'success') return d;
    }
  } catch (e) {}
  finally { clearTimeout(timer); }
  return null;
}

async function lookupIpGeo(rawIp) {
  const ip = normalizeIp(rawIp);
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';

  if (isLocalOrPrivateIp(ip)) {
    let wan = (localWanGeoCache.data && Date.now() < localWanGeoCache.expires) ? localWanGeoCache.data : null;
    if (!wan) {
      const d = await fetchIpApiRecord('');
      if (d) {
        wan = {
          wanIp: d.query || '',
          isp: d.org || d.isp || 'Local Studio Network (LAN)',
          asn: d.as ? String(d.as).split(' ')[0] : '',
          country: d.country || '',
          countryCode: d.countryCode || '',
          region: d.regionName || '',
          district: d.district || '',
          city: [d.city, d.regionName, d.countryCode].filter(Boolean).join(', ') || 'Local Studio (LAN)',
          postal: d.zip || '',
          timezone: d.timezone || localTz,
          isMobile: Boolean(d.mobile),
          vpnFlag: Boolean(d.proxy || d.hosting)
        };
        localWanGeoCache = { expires: Date.now() + 300000, data: wan };
      }
    }
    return Object.assign({
      ip,
      wanIp: '',
      isp: 'Local Studio Network (LAN)',
      asn: 'LOCAL',
      country: '',
      countryCode: '',
      region: '',
      district: '',
      city: 'Local Studio (LAN)',
      postal: '',
      timezone: localTz,
      isMobile: false,
      vpnFlag: false,
      isLocal: true
    }, wan || {});
  }

  if (ipGeoCache.has(ip)) {
    return ipGeoCache.get(ip);
  }

  let info = {
    ip,
    wanIp: ip,
    isp: 'Direct Broadband',
    asn: '',
    country: '',
    countryCode: '',
    region: '',
    district: '',
    city: 'Unknown',
    postal: '',
    timezone: 'Unknown',
    isMobile: false,
    vpnFlag: false,
    isLocal: false
  };

  const d = await fetchIpApiRecord(ip);
  if (d) {
    info = {
      ip,
      wanIp: d.query || ip,
      isp: d.org || d.isp || 'Direct Broadband',
      asn: d.as ? String(d.as).split(' ')[0] : '',
      country: d.country || '',
      countryCode: d.countryCode || '',
      region: d.regionName || '',
      district: d.district || '',
      city: [d.city, d.regionName, d.countryCode].filter(Boolean).join(', ') || 'Unknown',
      postal: d.zip || '',
      timezone: d.timezone || 'Unknown',
      isMobile: Boolean(d.mobile),
      vpnFlag: Boolean(d.proxy || d.hosting),
      isLocal: false
    };
  }

  if (ipGeoCache.size > 500) {
    const firstKey = ipGeoCache.keys().next().value;
    ipGeoCache.delete(firstKey);
  }
  ipGeoCache.set(ip, info);
  return info;
}

// -------------------- ROUTES --------------------
app.get('/api/health', (req, res) => {
  res.json({ ok: true, rooms: rooms.size, uptime: Math.round(process.uptime()) });
});

// Pick a safe default for THIS PC (6 guests + canvas mixing + encoding all run here).
function recommendQuality() {
  const cores = os.cpus().length;
  const memGB = os.totalmem() / 1073741824;
  const hw = ['h264_nvenc', 'h264_qsv', 'h264_amf'].includes(detectedVideoEncoder);
  let preset = '720p30', why = 'Safe default for 6 guests';
  if (hw && cores >= 8 && memGB >= 12) { preset = '1080p30'; why = 'Strong PC with GPU encoder'; }
  else if (!hw && cores >= 12 && memGB >= 16) { preset = '1080p30'; why = 'Many CPU cores'; }
  else if (cores <= 4 || memGB < 8) { why = 'Low-spec PC: keep 720p and fewer effects'; }
  return { preset, why, hwEncoder: hw };
}
app.get('/api/system-status', requireHostAuth, (req, res) => {
  res.json({
    ok: true,
    port: PORT,
    nodeVersion: process.version,
    ffmpegPath: FFMPEG_BIN,
    ffmpegAvailable: Boolean(ffmpegReady),
    encoder: detectedVideoEncoder,
    recordingsDir: RECORDINGS_DIR,
    cpuCores: os.cpus().length,
    totalMemGB: Math.round(os.totalmem() / 1073741824),
    recommended: recommendQuality()
  });
});

function dirSizeBytes(dir) {
  let t = 0;
  try { for (const n of fs.readdirSync(dir)) { try { t += fs.statSync(path.join(dir, n)).size; } catch (e) {} } } catch (e) {}
  return t;
}
function freeBytesFor(dir) {
  try {
    let d = dir;
    while (d && !fs.existsSync(d)) { const up = path.dirname(d); if (up === d) break; d = up; }
    const st = fs.statfsSync(d);
    return Number(st.bavail) * Number(st.bsize);
  } catch (e) { return -1; }
}
app.get('/api/storage', requireHostAuth, (req, res) => {
  res.json({ ok: true, recordingsDir: RECORDINGS_DIR, freeBytes: freeBytesFor(RECORDINGS_DIR), usedBytes: dirSizeBytes(RECORDINGS_DIR), minFreeBytes: MIN_FREE_BYTES });
});
app.post('/api/storage', requireHostAuth, (req, res) => {
  const dir = String((req.body && req.body.recordingsDir) || '').trim();
  if (!dir || dir.length > 300 || !path.isAbsolute(dir)) return res.status(400).json({ ok: false, error: 'Enter a full folder path, e.g. D:\\SSIRO-Studio\\Recordings' });
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write_test');
    fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe);
  } catch (e) { return res.status(400).json({ ok: false, error: 'Cannot write to that folder: ' + e.message }); }
  try {
    fs.mkdirSync(path.dirname(STORAGE_CFG), { recursive: true });
    fs.writeFileSync(STORAGE_CFG, JSON.stringify({ recordingsDir: dir }));
  } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  RECORDINGS_DIR = dir;
  res.json({ ok: true, recordingsDir: RECORDINGS_DIR, freeBytes: freeBytesFor(dir) });
});
app.post('/api/storage/open', requireHostAuth, (req, res) => {
  if (!isDirectLocalReq(req)) return res.status(403).json({ ok: false, error: 'Only on the studio PC' });
  ensureRecordingsDir();
  try {
    const opener = process.platform === 'win32' ? 'explorer.exe' : (process.platform === 'darwin' ? 'open' : 'xdg-open');
    const c = spawn(opener, [RECORDINGS_DIR], { detached: true, stdio: 'ignore' });
    c.on('error', () => {}); c.unref();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/recordings', requireHostAuth, (req, res) => {
  ensureRecordingsDir();
  try {
    const files = fs.readdirSync(RECORDINGS_DIR)
      .filter(f => /\.(webm|mp4|png)$/i.test(f))
      .map(name => {
        const full = path.join(RECORDINGS_DIR, name);
        const st = fs.statSync(full);
        return {
          name,
          sizeBytes: st.size,
          size: st.size >= 1024 * 1024
            ? (st.size / (1024 * 1024)).toFixed(2) + ' MB'
            : Math.max(1, Math.round(st.size / 1024)) + ' KB',
          time: st.mtime.toLocaleTimeString(),
          mtimeMs: st.mtimeMs,
          url: '/recordings/' + encodeURIComponent(name),
          isDisk: true
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    res.json({ ok: true, files });
  } catch (e) {
    res.json({ ok: true, files: [] });
  }
});

app.get('/recordings/:name', requireHostAuth, (req, res) => {
  const safeName = path.basename(String(req.params.name || ''));
  if (!safeName || !/\.(webm|mp4|png)$/i.test(safeName)) {
    return res.status(400).send('Invalid file name');
  }
  const full = path.join(RECORDINGS_DIR, safeName);
  if (!fs.existsSync(full)) return res.status(404).send('Recording not found');
  res.sendFile(full);
});

app.delete('/api/recordings/:name', requireHostAuth, (req, res) => {
  const safeName = path.basename(String(req.params.name || ''));
  if (!safeName || !/\.(webm|mp4|png)$/i.test(safeName)) {
    return res.status(400).json({ ok: false, error: 'Invalid file name' });
  }
  const full = path.join(RECORDINGS_DIR, safeName);
  if (fs.existsSync(full)) {
    try { fs.unlinkSync(full); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }
  res.json({ ok: true });
});

// -------------------- MEME & SOUND VAULT APIs --------------------
function classifyMemeKind(filename) {
  const low = String(filename || '').toLowerCase();
  if (/\.(mp3|wav|ogg|m4a|aac)$/i.test(low)) return 'audio';
  if (/\.(mp4|webm|mov)$/i.test(low)) return 'video';
  if (/\.(gif|webp|png|jpg|jpeg)$/i.test(low)) return 'gif';
  return 'other';
}

const MEME_EXT_RE = /\.(mp3|wav|ogg|m4a|aac|mp4|webm|gif|webp|png|jpg|jpeg)$/i;

app.get('/api/memes', requireHostAuth, (req, res) => {
  ensureMemesDir();
  try {
    const items = fs.readdirSync(MEMES_DIR)
      .filter(f => MEME_EXT_RE.test(f))
      .map(name => {
        const full = path.join(MEMES_DIR, name);
        const st = fs.statSync(full);
        return {
          name,
          title: name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '),
          kind: classifyMemeKind(name),
          size: st.size >= 1024 * 1024 ? (st.size / (1024 * 1024)).toFixed(2) + ' MB' : Math.max(1, Math.round(st.size / 1024)) + ' KB',
          mtimeMs: st.mtimeMs,
          url: '/memes/' + encodeURIComponent(name)
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    res.json({ ok: true, items });
  } catch (e) {
    res.json({ ok: true, items: [] });
  }
});

app.get('/memes/:name', (req, res) => {
  const safeName = path.basename(String(req.params.name || ''));
  if (!safeName || !MEME_EXT_RE.test(safeName)) {
    return res.status(400).send('Invalid meme file');
  }
  const full = path.join(MEMES_DIR, safeName);
  if (!fs.existsSync(full)) return res.status(404).send('Meme not found');
  if (req.query.download === '1') return res.download(full, safeName);
  res.sendFile(full);
});

app.post('/api/memes/upload', requireHostAuth, (req, res) => {
  ensureMemesDir();
  try {
    const { filename, dataUrl } = req.body || {};
    if (!filename || !dataUrl) return res.status(400).json({ ok: false, error: 'filename and dataUrl required' });
    const base = path.basename(String(filename)).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!MEME_EXT_RE.test(base)) {
      return res.status(400).json({ ok: false, error: 'Unsupported format. Use MP3, WAV, OGG, MP4, WebM, GIF, WebP, PNG, or JPG.' });
    }
    const commaIdx = String(dataUrl).indexOf(',');
    const b64 = commaIdx >= 0 ? String(dataUrl).slice(commaIdx + 1) : String(dataUrl);
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length || buf.length > 30 * 1024 * 1024) {
      return res.status(400).json({ ok: false, error: 'File empty or exceeds 30MB limit' });
    }
    const finalName = `${Date.now().toString().slice(-4)}_${base}`;
    fs.writeFileSync(path.join(MEMES_DIR, finalName), buf);
    return res.json({
      ok: true,
      item: {
        name: finalName,
        title: base.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '),
        kind: classifyMemeKind(finalName),
        url: '/memes/' + encodeURIComponent(finalName)
      }
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/memes/import-url', requireHostAuth, async (req, res) => {
  ensureMemesDir();
  try {
    const { url, title } = req.body || {};
    if (!url) return res.status(400).json({ ok: false, error: 'URL is required' });
    const chk = isBlockedRemoteUrl(url);
    if (chk.blocked) {
      return res.status(400).json({ ok: false, error: chk.reason });
    }
    const parsed = chk.parsed;

    const fetchFn = await getFetchInstance();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const resp = await fetchFn(parsed.toString(), {
      signal: controller.signal,
      headers: { 'User-Agent': 'SSIRO-Studio/1.0' }
    });
    clearTimeout(timer);
    if (!resp.ok) return res.status(resp.status).json({ ok: false, error: `Remote server returned HTTP ${resp.status}` });

    const cType = String(resp.headers.get('content-type') || '').toLowerCase();
    const urlPath = parsed.pathname.toLowerCase();
    let ext = '';
    const extMatch = urlPath.match(MEME_EXT_RE);
    if (extMatch) ext = '.' + extMatch[1].toLowerCase();
    else if (cType.includes('audio/mpeg')) ext = '.mp3';
    else if (cType.includes('audio/wav')) ext = '.wav';
    else if (cType.includes('audio/ogg')) ext = '.ogg';
    else if (cType.includes('video/mp4')) ext = '.mp4';
    else if (cType.includes('video/webm')) ext = '.webm';
    else if (cType.includes('image/gif')) ext = '.gif';
    else if (cType.includes('image/webp')) ext = '.webp';
    else if (cType.includes('image/png')) ext = '.png';
    else if (cType.includes('image/jpeg')) ext = '.jpg';

    if (!ext) {
      return res.status(400).json({ ok: false, error: 'URL did not return a direct audio/video/GIF/image meme file.' });
    }

    const ab = await resp.arrayBuffer();
    const buf = Buffer.from(ab);
    if (!buf.length || buf.length > 25 * 1024 * 1024) {
      return res.status(400).json({ ok: false, error: 'Downloaded file empty or > 25MB' });
    }

    const cleanTitle = String(title || path.basename(parsed.pathname, ext) || 'meme').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'meme';
    const finalName = `${Date.now().toString().slice(-5)}_${cleanTitle}${ext}`;
    fs.writeFileSync(path.join(MEMES_DIR, finalName), buf);
    return res.json({
      ok: true,
      item: {
        name: finalName,
        title: cleanTitle.replace(/[_-]+/g, ' '),
        kind: classifyMemeKind(finalName),
        url: '/memes/' + encodeURIComponent(finalName)
      }
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Import failed' });
  }
});

app.delete('/api/memes/:name', requireHostAuth, (req, res) => {
  const safeName = path.basename(String(req.params.name || ''));
  if (!safeName) return res.status(400).json({ ok: false });
  const full = path.join(MEMES_DIR, safeName);
  if (fs.existsSync(full)) {
    try { fs.unlinkSync(full); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }
  res.json({ ok: true });
});

app.post('/api/memes/fetch-online', requireHostAuth, async (req, res) => {
  try {
    const { query, provider, apiKey, feedUrl } = req.body || {};
    const q = String(query || '').trim();
    const fetchFn = await getFetchInstance();
    const results = [];

    // 1. Custom JSON Feed URL (User-managed or community curated meme feed)
    if (provider === 'custom' && feedUrl) {
      const chk = isBlockedRemoteUrl(feedUrl);
      if (chk.blocked) return res.status(400).json({ ok: false, error: chk.reason });
      const r = await fetchFn(chk.parsed.toString(), { headers: { 'User-Agent': 'SSIRO-Studio/1.0' } });
      if (!r.ok) return res.status(r.status).json({ ok: false, error: `Feed HTTP ${r.status}` });
      const data = await r.json();
      const arr = Array.isArray(data) ? data : (Array.isArray(data.items) ? data.items : []);
      arr.slice(0, 30).forEach(x => {
        if (x && x.url) {
          results.push({
            title: x.title || 'Meme',
            mediaUrl: x.url,
            previewUrl: x.previewUrl || x.url,
            kind: x.kind || classifyMemeKind(x.url),
            source: 'Custom Feed'
          });
        }
      });
      return res.json({ ok: true, results });
    }

    // 2. GIPHY Official API (BYOK free key)
    if (provider === 'giphy' && apiKey) {
      const endpoint = q
        ? `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(q)}&limit=16&rating=pg-13`
        : `https://api.giphy.com/v1/gifs/trending?api_key=${encodeURIComponent(apiKey)}&limit=16&rating=pg-13`;
      const r = await fetchFn(endpoint);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ ok: false, error: (d.meta && d.meta.msg) || 'GIPHY API error' });
      (d.data || []).forEach(g => {
        const gifUrl = g.images && g.images.fixed_height && g.images.fixed_height.url;
        if (gifUrl) {
          results.push({
            title: g.title || 'GIPHY Reaction',
            mediaUrl: gifUrl,
            previewUrl: gifUrl,
            kind: 'gif',
            source: 'GIPHY'
          });
        }
      });
      return res.json({ ok: true, results });
    }

    // 3. Tenor Official API v2 (BYOK free Google Cloud key)
    if (provider === 'tenor' && apiKey) {
      const endpoint = q
        ? `https://tenor.googleapis.com/v2/search?q=${encodeURIComponent(q)}&key=${encodeURIComponent(apiKey)}&limit=16`
        : `https://tenor.googleapis.com/v2/featured?key=${encodeURIComponent(apiKey)}&limit=16`;
      const r = await fetchFn(endpoint);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ ok: false, error: (d.error && d.error.message) || 'Tenor API error' });
      (d.results || []).forEach(t => {
        const gifUrl = t.media_formats && ((t.media_formats.gif && t.media_formats.gif.url) || (t.media_formats.tinygif && t.media_formats.tinygif.url));
        if (gifUrl) {
          results.push({
            title: t.content_description || 'Tenor Reaction',
            mediaUrl: gifUrl,
            previewUrl: gifUrl,
            kind: 'gif',
            source: 'Tenor'
          });
        }
      });
      return res.json({ ok: true, results });
    }

    // 4. Key-Free Open Public Feeds: Auto (Imgflip Trending Memes + Wikimedia Open Audio SFX)
    if (provider === 'auto' || provider === 'imgflip' || !provider) {
      const wantImgflip = (provider === 'imgflip' || provider === 'auto' || !provider);
      const wantWiki = (provider === 'auto' || !provider);
      if (wantWiki) {
        try {
          const searchTerm = (q && q !== 'reaction' ? q : 'applause bell horn laugh') + ' filetype:audio';
          const wUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(searchTerm)}&gsrlimit=8&prop=imageinfo&iiprop=url|mime&format=json`;
          const wr = await fetchFn(wUrl, { headers: { 'User-Agent': 'SSIRO-Studio/1.0' } });
          if (wr.ok) {
            const wd = await wr.json();
            const pages = (wd.query && wd.query.pages) ? Object.values(wd.query.pages) : [];
            pages.forEach(p => {
              const info = p.imageinfo && p.imageinfo[0];
              if (info && info.url && /\.(ogg|mp3|wav)$/i.test(info.url)) {
                results.push({
                  title: String(p.title || '').replace(/^File:/i, '').replace(/\.[^.]+$/, ''),
                  mediaUrl: info.url,
                  previewUrl: '',
                  kind: 'audio',
                  source: 'Wikimedia Commons Audio'
                });
              }
            });
          }
        } catch (e) {}
      }
      if (wantImgflip) {
        try {
          const ir = await fetchFn('https://api.imgflip.com/get_memes', { headers: { 'User-Agent': 'SSIRO-Studio/1.0' } });
          if (ir.ok) {
            const id = await ir.json();
            const memes = (id.data && id.data.memes) || [];
            const qLow = q && q !== 'reaction' ? q.toLowerCase() : '';
            const picked = qLow ? memes.filter(m => String(m.name || '').toLowerCase().includes(qLow)) : memes;
            (picked.length ? picked : memes).slice(0, 12).forEach(m => {
              if (m && m.url) {
                results.push({
                  title: m.name || 'Trending Meme',
                  mediaUrl: m.url,
                  previewUrl: m.url,
                  kind: 'gif',
                  source: 'Imgflip Trending'
                });
              }
            });
          }
        } catch (e) {}
      }
      if (results.length) return res.json({ ok: true, results });
    }

    if (provider === 'wikimedia-audio') {
      const searchTerm = (q || 'applause bell horn laugh') + ' filetype:audio';
      const wUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(searchTerm)}&gsrlimit=12&prop=imageinfo&iiprop=url|mime&format=json`;
      const wr = await fetchFn(wUrl, { headers: { 'User-Agent': 'SSIRO-Studio/1.0' } });
      if (!wr.ok) return res.status(wr.status).json({ ok: false, error: `Wikimedia HTTP ${wr.status}` });
      const wd = await wr.json();
      const pages = (wd.query && wd.query.pages) ? Object.values(wd.query.pages) : [];
      pages.forEach(p => {
        const info = p.imageinfo && p.imageinfo[0];
        if (info && info.url && /\.(ogg|mp3|wav)$/i.test(info.url)) {
          results.push({
            title: String(p.title || '').replace(/^File:/i, '').replace(/\.[^.]+$/, ''),
            mediaUrl: info.url,
            previewUrl: '',
            kind: 'audio',
            source: 'Wikimedia Commons'
          });
        }
      });
      return res.json({ ok: true, results });
    }

    // Reddit public reactiongifs JSON (requires desktop UA; subject to Reddit rate limits)
    const rUrl = q
      ? `https://www.reddit.com/r/reactiongifs/search.json?q=${encodeURIComponent(q)}&restrict_sr=1&sort=top&limit=18`
      : `https://www.reddit.com/r/reactiongifs/hot.json?limit=18`;
    const rr = await fetchFn(rUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' } });
    if (!rr.ok) {
      return res.status(rr.status).json({
        ok: false,
        error: `Online feed returned HTTP ${rr.status}. Try a GIPHY/Tenor API Key or Custom Feed URL.`
      });
    }
    const rd = await rr.json();
    const children = (rd.data && rd.data.children) || [];
    children.forEach(ch => {
      const post = ch && ch.data;
      if (!post || post.over_18) return;
      const directUrl = String(post.url_overridden_by_dest || post.url || '');
      const redditVid = post.secure_media && post.secure_media.reddit_video && post.secure_media.reddit_video.fallback_url;
      if (/\.(gif|webp)$/i.test(directUrl)) {
        results.push({ title: post.title || 'Reaction GIF', mediaUrl: directUrl, previewUrl: directUrl, kind: 'gif', source: 'Reddit r/reactiongifs' });
      } else if (/\.gifv$/i.test(directUrl)) {
        const mp4 = directUrl.replace(/\.gifv$/i, '.mp4');
        results.push({ title: post.title || 'Reaction Clip', mediaUrl: mp4, previewUrl: post.thumbnail || '', kind: 'video', source: 'Reddit' });
      } else if (redditVid) {
        results.push({ title: post.title || 'Reaction Clip', mediaUrl: redditVid, previewUrl: post.thumbnail || '', kind: 'video', source: 'Reddit' });
      }
    });
    return res.json({ ok: true, results });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Online fetch failed' });
  }
});

app.get('/api/telemetry/client-info', async (req, res) => {
  const clientIp = extractClientIp(req);
  const geo = await lookupIpGeo(clientIp);
  const headers = req.headers || {};
  res.json(Object.assign({ ok: true }, geo, {
    acceptLanguage: String(headers['accept-language'] || '').split(',')[0] || '',
    userAgent: String(headers['user-agent'] || '').slice(0, 180)
  }));
});

app.get('/api/telemetry/reverse-geo', async (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return res.status(400).json({ ok: false, error: 'Valid lat and lon required' });
  }
  const cacheKey = `${lat.toFixed(4)},${lon.toFixed(4)}`;
  if (reverseGeoCache.has(cacheKey)) {
    return res.json(Object.assign({ ok: true }, reverseGeoCache.get(cacheKey)));
  }
  try {
    const fetchFn = await getFetchInstance();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const resp = await fetchFn(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&addressdetails=1`,
      {
        signal: controller.signal,
        headers: { 'User-Agent': 'SSIRO-Studio/1.0' }
      }
    );
    clearTimeout(timer);
    if (!resp.ok) return res.json({ ok: false });
    const d = await resp.json().catch(() => ({}));
    const addr = d.address || {};
    const result = {
      postal: addr.postcode || '',
      suburb: addr.suburb || addr.neighbourhood || addr.village || addr.town || '',
      city: addr.city || addr.town || addr.county || addr.state_district || '',
      district: addr.state_district || addr.county || '',
      state: addr.state || '',
      country: addr.country || '',
      fullAddress: d.display_name || ''
    };
    if (reverseGeoCache.size > 200) {
      reverseGeoCache.delete(reverseGeoCache.keys().next().value);
    }
    reverseGeoCache.set(cacheKey, result);
    return res.json(Object.assign({ ok: true }, result));
  } catch (err) {
    return res.json({ ok: false });
  }
});

// Optional Cloud AI TTS Proxy (OpenAI / ElevenLabs BYOK) -> never required for free built-in voice
app.post('/api/tts/speak', requireHostAuth, async (req, res) => {
  try {
    const { provider, apiKey, text, voice } = req.body || {};
    const cleanText = String(text || '').trim().slice(0, 500);
    const cleanKey = String(apiKey || '').trim();
    if (!cleanText) return res.status(400).json({ ok: false, error: 'Text is required' });
    if (!cleanKey) return res.status(400).json({ ok: false, error: 'API key required for Cloud AI TTS' });
    if (provider !== 'openai' && provider !== 'elevenlabs') {
      return res.status(400).json({ ok: false, error: 'Unsupported TTS provider' });
    }

    const fetchFn = await getFetchInstance();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      let resp;
      if (provider === 'openai') {
        resp = await fetchFn('https://api.openai.com/v1/audio/speech', {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Authorization': 'Bearer ' + cleanKey,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: 'tts-1',
            input: cleanText,
            voice: String(voice || 'nova'),
            response_format: 'mp3'
          })
        });
      } else {
        const vid = String(voice || '21m00Tcm4TlvDq8ikWAM').replace(/[^a-zA-Z0-9_-]/g, '');
        resp = await fetchFn(`https://api.elevenlabs.io/v1/text-to-speech/${vid}`, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'xi-api-key': cleanKey,
            'Content-Type': 'application/json',
            'Accept': 'audio/mpeg'
          },
          body: JSON.stringify({
            text: cleanText,
            model_id: 'eleven_multilingual_v2'
          })
        });
      }
      if (!resp.ok) {
        return res.status(resp.status).json({ ok: false, error: `TTS API HTTP ${resp.status}` });
      }
      const ab = await resp.arrayBuffer();
      const b64 = Buffer.from(ab).toString('base64');
      return res.json({ ok: true, dataUrl: 'data:audio/mpeg;base64,' + b64 });
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'TTS request failed' });
  }
});

// -------------------- PERMANENT STUDIO ASSETS & SECURITY PIN APIs --------------------
const ASSET_EXT_RE = /\.(png|jpg|jpeg|webp|svg|gif)$/i;

app.get('/api/assets', requireHostAuth, (req, res) => {
  ensureAssetsDir();
  try {
    const items = fs.readdirSync(ASSETS_DIR)
      .filter(f => ASSET_EXT_RE.test(f))
      .map(name => {
        const st = fs.statSync(path.join(ASSETS_DIR, name));
        const catMatch = name.match(/^(bg|frame|slide|graphic)__/i);
        return {
          name,
          category: catMatch ? catMatch[1].toLowerCase() : 'graphic',
          title: name.replace(/^(bg|frame|slide|graphic)__/i, '').replace(/^\d+_/, '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '),
          size: st.size >= 1024 * 1024 ? (st.size / (1024 * 1024)).toFixed(2) + ' MB' : Math.max(1, Math.round(st.size / 1024)) + ' KB',
          mtimeMs: st.mtimeMs,
          url: '/assets/' + encodeURIComponent(name)
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    res.json({
      ok: true,
      paths: { assets: ASSETS_DIR, memes: MEMES_DIR, recordings: RECORDINGS_DIR },
      items
    });
  } catch (e) {
    res.json({ ok: true, paths: { assets: ASSETS_DIR, memes: MEMES_DIR, recordings: RECORDINGS_DIR }, items: [] });
  }
});

app.get('/assets/:name', (req, res) => {
  const safeName = path.basename(String(req.params.name || ''));
  if (!safeName || !ASSET_EXT_RE.test(safeName)) return res.status(400).send('Invalid asset');
  const full = path.join(ASSETS_DIR, safeName);
  if (!fs.existsSync(full)) return res.status(404).send('Asset not found');
  if (req.query.download === '1') return res.download(full, safeName);
  res.sendFile(full);
});

app.post('/api/assets/upload', requireHostAuth, (req, res) => {
  ensureAssetsDir();
  try {
    const { filename, dataUrl, category } = req.body || {};
    if (!filename || !dataUrl) return res.status(400).json({ ok: false, error: 'filename and dataUrl required' });
    const base = path.basename(String(filename)).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!ASSET_EXT_RE.test(base)) return res.status(400).json({ ok: false, error: 'Only PNG/JPG/WebP/SVG/GIF allowed' });
    const cat = ['bg', 'frame', 'slide', 'graphic'].includes(category) ? category : 'graphic';
    const commaIdx = String(dataUrl).indexOf(',');
    const b64 = commaIdx >= 0 ? String(dataUrl).slice(commaIdx + 1) : String(dataUrl);
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length || buf.length > 20 * 1024 * 1024) return res.status(400).json({ ok: false, error: 'File empty or > 20MB' });
    const finalName = `${cat}__${Date.now().toString().slice(-4)}_${base}`;
    fs.writeFileSync(path.join(ASSETS_DIR, finalName), buf);
    res.json({
      ok: true,
      item: {
        name: finalName,
        category: cat,
        title: base.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '),
        url: '/assets/' + encodeURIComponent(finalName)
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/assets/:name', requireHostAuth, (req, res) => {
  const safeName = path.basename(String(req.params.name || ''));
  if (!safeName) return res.status(400).json({ ok: false });
  const full = path.join(ASSETS_DIR, safeName);
  if (fs.existsSync(full)) {
    try { fs.unlinkSync(full); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }
  res.json({ ok: true });
});

app.get('/api/security/host-pin', (req, res) => {
  const pin = readHostPin();
  const ip = extractClientIp(req);
  const isLocal = ip === '127.0.0.1' || ip === '::1';
  res.json({ ok: true, hasPin: Boolean(pin), authenticated: isTokenValidForReq(req), isLocal });
});

app.post('/api/security/host-pin', (req, res) => {
  const { pin, currentPin } = req.body || {};
  const existing = readHostPin();
  if (!existing && !isDirectLocalReq(req)) {
    return res.status(403).json({ ok: false, error: 'Set the Host PIN from the studio PC only' });
  }
  if (existing && String(currentPin || '').trim() !== existing && !isTokenValidForReq(req)) {
    return res.status(403).json({ ok: false, error: 'Current Host PIN is incorrect' });
  }
  const cleanNew = String(pin || '').trim().slice(0, 12);
  saveHostPin(cleanNew);
  if (cleanNew) {
    const token = issueHostSessionToken();
    res.setHeader('Set-Cookie', `ssiro_host_token=${token}; HttpOnly; SameSite=Lax; Path=/`);
    return res.json({ ok: true, hasPin: true, token });
  }
  res.setHeader('Set-Cookie', 'ssiro_host_token=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true, hasPin: false });
});

const pinFailures = new Map(); // ip -> { n, until }
let globalPinFails = [];
function pinBlocked(ip) {
  const f = pinFailures.get(ip);
  return Boolean(f && f.until > Date.now());
}
function pinFail(ip) {
  const f = pinFailures.get(ip) || { n: 0, until: 0 };
  f.n += 1;
  if (f.n >= 5) { f.until = Date.now() + 10 * 60 * 1000; f.n = 0; }
  pinFailures.set(ip, f);
}
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
app.post('/api/security/verify-pin', (req, res) => {
  const existing = readHostPin();
  if (!existing) return res.json({ ok: true, valid: true });
  const ip = extractClientIp(req);
  if (pinBlocked(ip)) return res.status(429).json({ ok: false, valid: false, error: 'Too many wrong attempts. Try again in 10 minutes.' });
  // Many wrong PINs from the internet in a short time (from many addresses) = someone guessing: pause remote tries.
  const now = Date.now();
  globalPinFails = globalPinFails.filter(t => now - t < 10 * 60 * 1000);
  if (globalPinFails.length >= 30 && !isDirectLocalReq(req)) return res.status(429).json({ ok: false, valid: false, error: 'Too many wrong attempts. Try again in 10 minutes.' });
  const provided = String((req.body && req.body.pin) || '').trim();
  const valid = safeEq(provided, existing);
  if (!valid) { pinFail(ip); globalPinFails.push(now); } else pinFailures.delete(ip);
  if (valid) {
    const token = issueHostSessionToken();
    res.setHeader('Set-Cookie', `ssiro_host_token=${token}; HttpOnly; SameSite=Lax; Path=/`);
    return res.json({ ok: true, valid: true, token });
  }
  res.json({ ok: true, valid: false });
});

app.get('/api/oauth/status', requireHostAuth, (req, res) => {
  const vault = readEncryptedVault();
  res.json({
    ok: true,
    vaultEncrypted: true,
    hasGoogleClient: Boolean(vault.googleClientId && vault.googleClientSecret),
    googleClientId: vault.googleClientId || '',
    youtubeChannels: (vault.youtubeChannels || []).map(ch => ({
      channelId: ch.channelId,
      title: ch.title || 'YouTube Channel',
      handle: ch.handle || '',
      thumbnail: ch.thumbnail || '',
      enabled: ch.enabled !== false,
      connectedAt: ch.connectedAt || ''
    }))
  });
});

app.post('/api/oauth/config', requireHostAuth, (req, res) => {
  const { googleClientId, googleClientSecret } = req.body || {};
  const cid = String(googleClientId || '').trim();
  const csec = String(googleClientSecret || '').trim();
  if (!cid) return res.status(400).json({ ok: false, error: 'Google OAuth Client ID is required' });
  const vault = readEncryptedVault();
  vault.googleClientId = cid;
  if (csec) vault.googleClientSecret = csec;
  if (!vault.googleClientSecret) {
    return res.status(400).json({ ok: false, error: 'Google OAuth Client Secret is required' });
  }
  writeEncryptedVault(vault);
  res.json({ ok: true, hasGoogleClient: true, vaultEncrypted: true });
});

// JSON that is safe to put inside an inline <script> (no </script> break-out).
function scriptJson(v) {
  return JSON.stringify(v == null ? '' : v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

app.get('/api/oauth/youtube/start', (req, res) => {
  // Only the host may link a YouTube channel (without a PIN that means: only from this PC).
  const qTok = String(req.query.token || '').trim();
  const authOk = isTokenValidForReq(req) || (qTok && validHostTokens.has(qTok));
  if (!authOk) return res.status(401).send('Host authentication required');
  const vault = readEncryptedVault();
  if (!vault.googleClientId || !vault.googleClientSecret) {
    return res.status(400).send('Please save Google OAuth Client ID and Client Secret in Studio first.');
  }
  const state = crypto.randomBytes(24).toString('hex');
  const redirectUri = `${req.protocol}://${req.get('host')}/api/oauth/youtube/callback`;
  pendingOauthStates.set(state, { redirectUri, createdAt: Date.now() });
  // Prune expired OAuth states
  for (const [k, v] of pendingOauthStates.entries()) {
    if (Date.now() - v.createdAt > 10 * 60 * 1000) pendingOauthStates.delete(k);
  }
  const params = new URLSearchParams({
    client_id: vault.googleClientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/youtube.force-ssl',
    access_type: 'offline',
    prompt: 'consent select_account',
    state
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

app.get('/api/oauth/youtube/callback', async (req, res) => {
  const { code, state, error } = req.query || {};
  const renderResultPage = (ok, msg, chTitle = '') => `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>YouTube Auth</title></head><body style="background:#0a0d16;color:#f4f4f5;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center;"><div style="padding:24px;border:1px solid #27272a;border-radius:12px;max-width:400px;background:#111827;"><h2>${ok ? '✅ YouTube Connected!' : '❌ Auth Failed'}</h2><p style="font-size:13px;color:#a1a1aa;">${String(msg || '').replace(/[<>&"]/g, '')}</p><script>try{if(window.opener){window.opener.postMessage({type:'ssiro:yt-oauth-done',ok:${ok},channelTitle:${scriptJson(chTitle)},error:${scriptJson(ok ? '' : msg)}},window.location.origin);}}catch(e){} setTimeout(function(){window.close();},1200);</script></div></body></html>`;

  if (error) return res.send(renderResultPage(false, String(error)));
  const stateRec = state && pendingOauthStates.get(String(state));
  if (!stateRec) return res.status(400).send(renderResultPage(false, 'Invalid or expired OAuth state'));
  pendingOauthStates.delete(String(state));
  if (!code) return res.status(400).send(renderResultPage(false, 'Authorization code missing'));

  try {
    const vault = readEncryptedVault();
    const fetchFn = await getFetchInstance();
    const tokenResp = await fetchFn('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code),
        client_id: vault.googleClientId,
        client_secret: vault.googleClientSecret,
        redirect_uri: stateRec.redirectUri,
        grant_type: 'authorization_code'
      }).toString()
    });
    const tokenData = await tokenResp.json().catch(() => ({}));
    if (!tokenResp.ok || !tokenData.access_token) {
      return res.status(400).send(renderResultPage(false, tokenData.error_description || tokenData.error || 'Token exchange failed'));
    }

    const chResp = await fetchFn('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const chData = await chResp.json().catch(() => ({}));
    const item = chData.items && chData.items[0];
    if (!item || !item.id) {
      return res.status(400).send(renderResultPage(false, 'No YouTube channel found on this Google account'));
    }

    const snippet = item.snippet || {};
    const existingIdx = vault.youtubeChannels.findIndex(c => c.channelId === item.id);
    const chRecord = {
      channelId: item.id,
      title: snippet.title || 'YouTube Channel',
      handle: snippet.customUrl || '',
      thumbnail: (snippet.thumbnails && snippet.thumbnails.default && snippet.thumbnails.default.url) || '',
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token || (existingIdx >= 0 ? vault.youtubeChannels[existingIdx].refreshToken : ''),
      expiresAt: Date.now() + (Number(tokenData.expires_in || 3600) * 1000),
      enabled: existingIdx >= 0 ? vault.youtubeChannels[existingIdx].enabled !== false : true,
      connectedAt: new Date().toISOString()
    };
    if (existingIdx >= 0) vault.youtubeChannels[existingIdx] = chRecord;
    else vault.youtubeChannels.push(chRecord);
    writeEncryptedVault(vault);
    return res.send(renderResultPage(true, `Connected: ${chRecord.title}`, chRecord.title));
  } catch (e) {
    return res.status(500).send(renderResultPage(false, e.message || 'OAuth callback error'));
  }
});

app.post('/api/oauth/youtube/toggle', requireHostAuth, (req, res) => {
  const { channelId, enabled } = req.body || {};
  const vault = readEncryptedVault();
  const ch = vault.youtubeChannels.find(c => c.channelId === channelId);
  if (!ch) return res.status(404).json({ ok: false, error: 'Channel not found' });
  ch.enabled = Boolean(enabled);
  writeEncryptedVault(vault);
  res.json({ ok: true });
});

app.delete('/api/oauth/youtube/channel/:channelId', requireHostAuth, (req, res) => {
  const cid = String(req.params.channelId || '');
  const vault = readEncryptedVault();
  vault.youtubeChannels = vault.youtubeChannels.filter(c => c.channelId !== cid);
  preparedOauthTargets.delete(cid);
  writeEncryptedVault(vault);
  res.json({ ok: true });
});

// ---- Scheduled broadcasts (YouTube "Upcoming" with countdown page) ----
async function ytCreateScheduledBroadcast(ch, { title, description, privacyStatus, when, vertical, thumbnail }) {
  const fetchFn = await getFetchInstance();
  const accessToken = await refreshYouTubeChannelToken(ch.channelId);
  const authHeaders = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
  let bTitle = String(title || 'SSIRO Studio Live');
  if (vertical && !/#shorts/i.test(bTitle)) bTitle = bTitle.slice(0, 91) + ' #Shorts';
  const r = await fetchFn('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,contentDetails,status', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      snippet: {
        title: bTitle.slice(0, 100),
        description: String(description || '').slice(0, 4500),
        scheduledStartTime: when.toISOString()
      },
      status: {
        privacyStatus: ['public', 'unlisted', 'private'].includes(privacyStatus) ? privacyStatus : 'public',
        selfDeclaredMadeForKids: false
      },
      contentDetails: { enableAutoStart: true, enableAutoStop: true, enableDvr: true }
    })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.id) throw new Error((d.error && d.error.message) || 'YouTube refused to schedule the broadcast');
  let thumbNote = '';
  const m = typeof thumbnail === 'string' && thumbnail.match(/^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/);
  if (m) {
    try {
      const img = Buffer.from(m[2], 'base64');
      if (img.length <= 2 * 1024 * 1024) {
        const tr = await fetchFn(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(d.id)}&uploadType=media`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': m[1] },
          body: img
        });
        if (!tr.ok) {
          const td = await tr.json().catch(() => ({}));
          thumbNote = (td.error && td.error.message) || 'Thumbnail not accepted';
        }
      } else thumbNote = 'Thumbnail must be under 2 MB';
    } catch (e) { thumbNote = e.message; }
  }
  return { channelId: ch.channelId, channel: ch.title, orient: vertical ? 'v' : 'h', id: d.id, url: `https://www.youtube.com/watch?v=${d.id}`, start: when.toISOString(), thumbNote };
}

app.post('/api/oauth/youtube/schedule', requireHostAuth, async (req, res) => {
  try {
    const { title, description, privacyStatus, startTime, channelIds, orientation, thumbnail } = req.body || {};
    const when = new Date(startTime);
    if (isNaN(when.getTime()) || when.getTime() < Date.now() + 60 * 1000) {
      return res.status(400).json({ ok: false, error: 'Pick a start time at least 1 minute in the future.' });
    }
    const vault = readEncryptedVault();
    const chosen = (vault.youtubeChannels || []).filter(c =>
      Array.isArray(channelIds) && channelIds.length ? channelIds.includes(c.channelId) : c.enabled !== false
    );
    if (!chosen.length) return res.status(400).json({ ok: false, error: 'Connect a YouTube channel first.' });
    const shapes = orientation === 'both' ? [false, true] : [orientation === 'v'];
    const created = [];
    for (const ch of chosen) {
      for (const vertical of shapes) {
        try {
          created.push(await ytCreateScheduledBroadcast(ch, { title, description, privacyStatus, when, vertical, thumbnail }));
        } catch (e) {
          created.push({ channelId: ch.channelId, channel: ch.title, orient: vertical ? 'v' : 'h', error: e.message });
        }
      }
    }
    res.json({ ok: created.some(c => c.id), created });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/oauth/youtube/scheduled', requireHostAuth, async (req, res) => {
  try {
    const vault = readEncryptedVault();
    const fetchFn = await getFetchInstance();
    const items = [];
    for (const ch of (vault.youtubeChannels || [])) {
      try {
        const accessToken = await refreshYouTubeChannelToken(ch.channelId);
        const r = await fetchFn('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,status&broadcastStatus=upcoming&maxResults=25', { headers: { Authorization: `Bearer ${accessToken}` } });
        const d = await r.json().catch(() => ({}));
        (d.items || []).forEach(b => items.push({
          id: b.id, channelId: ch.channelId, channel: ch.title,
          title: b.snippet && b.snippet.title,
          start: b.snippet && b.snippet.scheduledStartTime,
          privacy: b.status && b.status.privacyStatus,
          url: `https://www.youtube.com/watch?v=${b.id}`
        }));
      } catch (e) {}
    }
    items.sort((x, y) => String(x.start).localeCompare(String(y.start)));
    res.json({ ok: true, items });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/oauth/youtube/scheduled/:channelId/:id', requireHostAuth, async (req, res) => {
  try {
    const accessToken = await refreshYouTubeChannelToken(String(req.params.channelId));
    const fetchFn = await getFetchInstance();
    const r = await fetchFn(`https://www.googleapis.com/youtube/v3/liveBroadcasts?id=${encodeURIComponent(String(req.params.id))}`, { method: 'DELETE', headers: { Authorization: `Bearer ${accessToken}` } });
    res.json({ ok: r.ok || r.status === 204 });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Prepares one YouTube broadcast per chosen channel and returns RTMP-ready targets.
// orientation 'v' prepares a separate vertical (Shorts) broadcast on the same channel, so 16:9 and 9:16 can run together.
// A broadcast is reused only when the host picked it (scheduled) or it is already live from this studio;
// a different upcoming broadcast (e.g. tomorrow's schedule) is never taken over by accident.
app.post('/api/oauth/youtube/prepare-live', requireHostAuth, async (req, res) => {
  const { roomId, title, description, privacyStatus, channelIds, broadcastId: wantedBroadcastId, broadcastIds, orientation } = req.body || {};
  const rid = roomId || 'room-ssiro-01';
  const isV = orientation === 'v';
  const vault = readEncryptedVault();
  const chosen = (vault.youtubeChannels || []).filter(c =>
    Array.isArray(channelIds) && channelIds.length ? channelIds.includes(c.channelId) : c.enabled !== false
  );
  if (!chosen.length) {
    return res.status(400).json({ ok: false, error: 'No enabled YouTube OAuth channels selected' });
  }

  const fetchFn = await getFetchInstance();
  const prepared = [];
  const failed = [];
  let chatConnectedChannel = '';
  const takenIds = new Set([...preparedOauthTargets.entries()]
    .filter(([k]) => isV ? !k.endsWith('#v') : k.endsWith('#v'))
    .map(([, v]) => v && v.broadcastId).filter(Boolean));

  for (const ch of chosen) {
    try {
      const accessToken = await refreshYouTubeChannelToken(ch.channelId);
      const authHeaders = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
      const pkey = ch.channelId + (isV ? '#v' : '');

      // 1. The broadcast the host chose (scheduled), or the one this studio is already live on (reconnect)
      let broadcast = null;
      const wantId = (broadcastIds && typeof broadcastIds === 'object' && broadcastIds[ch.channelId]) || wantedBroadcastId || '';
      if (wantId) {
        const wResp = await fetchFn(`https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,contentDetails,status&id=${encodeURIComponent(String(wantId))}`, { headers: { Authorization: `Bearer ${accessToken}` } });
        const wData = await wResp.json().catch(() => ({}));
        const it = wResp.ok && wData.items && wData.items[0];
        if (it && !['complete', 'revoked'].includes(it.status && it.status.lifeCycleStatus)) broadcast = it;
      }
      if (!broadcast) {
        const prev = preparedOauthTargets.get(pkey);
        if (prev && prev.broadcastId) {
          const pResp = await fetchFn(`https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,contentDetails,status&id=${encodeURIComponent(prev.broadcastId)}`, { headers: { Authorization: `Bearer ${accessToken}` } });
          const pData = await pResp.json().catch(() => ({}));
          const it = pResp.ok && pData.items && pData.items[0];
          if (it && !['complete', 'revoked'].includes(it.status && it.status.lifeCycleStatus)) broadcast = it;
        }
      }
      if (broadcast && takenIds.has(broadcast.id)) broadcast = null;

      // 2. Otherwise create a fresh Live Broadcast
      if (!broadcast) {
        const startTime = new Date(Date.now() + 5000).toISOString();
        let bTitle = String(title || 'SSIRO Studio Live');
        if (isV && !/#shorts/i.test(bTitle)) bTitle = bTitle.slice(0, 91) + ' #Shorts';
        const createB = await fetchFn('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,contentDetails,status', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            snippet: {
              title: bTitle.slice(0, 100),
              description: String(description || '').slice(0, 4500),
              scheduledStartTime: startTime
            },
            status: {
              privacyStatus: ['public', 'unlisted', 'private'].includes(privacyStatus) ? privacyStatus : 'unlisted',
              selfDeclaredMadeForKids: false
            },
            contentDetails: {
              enableAutoStart: true,
              enableAutoStop: true,
              enableDvr: true
            }
          })
        });
        const bData = await createB.json().catch(() => ({}));
        if (!createB.ok || !bData.id) {
          throw new Error((bData.error && bData.error.message) || 'Failed to create YouTube broadcast');
        }
        broadcast = bData;
      } else if (broadcast.contentDetails && broadcast.contentDetails.enableAutoStart === false) {
        // Scheduled broadcasts must start by themselves when our video arrives, and stop when we end.
        try {
          await fetchFn('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=contentDetails', {
            method: 'PUT',
            headers: authHeaders,
            body: JSON.stringify({ id: broadcast.id, contentDetails: Object.assign({}, broadcast.contentDetails, { enableAutoStart: true, enableAutoStop: true }) })
          });
        } catch (e) {}
      }

      // 3. Get bound stream or create one + bind
      let boundStreamId = broadcast.contentDetails && broadcast.contentDetails.boundStreamId;
      let streamObj = null;
      if (boundStreamId) {
        const sResp = await fetchFn(`https://www.googleapis.com/youtube/v3/liveStreams?part=cdn,status&id=${encodeURIComponent(boundStreamId)}`, {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        const sData = await sResp.json().catch(() => ({}));
        streamObj = sData.items && sData.items[0];
      }
      if (!streamObj) {
        const createS = await fetchFn('https://www.googleapis.com/youtube/v3/liveStreams?part=snippet,cdn', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            snippet: { title: `SSIRO Stream (${ch.title})${isV ? ' 9:16' : ''}` },
            // 'variable' lets the same key take 16:9 or 9:16 at any quality (YouTube shows 9:16 as a Shorts live).
            cdn: { frameRate: 'variable', ingestionType: 'rtmp', resolution: 'variable' }
          })
        });
        const sData = await createS.json().catch(() => ({}));
        if (!createS.ok || !sData.id) {
          throw new Error((sData.error && sData.error.message) || 'Failed to create YouTube RTMP stream');
        }
        streamObj = sData;
        const bindResp = await fetchFn(`https://www.googleapis.com/youtube/v3/liveBroadcasts/bind?id=${encodeURIComponent(broadcast.id)}&part=id,contentDetails&streamId=${encodeURIComponent(streamObj.id)}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        if (!bindResp.ok) {
          const bd = await bindResp.json().catch(() => ({}));
          throw new Error((bd.error && bd.error.message) || 'Failed to bind YouTube stream');
        }
      }

      const ing = streamObj.cdn && streamObj.cdn.ingestionInfo;
      if (!ing || !ing.ingestionAddress || !ing.streamName) {
        throw new Error('RTMP ingestion info unavailable for this channel');
      }
      const rtmpUrl = `${ing.ingestionAddress.replace(/\/$/, '')}/${ing.streamName}`;
      preparedOauthTargets.set(pkey, {
        channelId: ch.channelId,
        rtmpUrl,
        broadcastId: broadcast.id,
        liveChatId: (broadcast.snippet && broadcast.snippet.liveChatId) || '',
        updatedAt: Date.now()
      });
      takenIds.add(broadcast.id);

      // Auto-connect Live Chat & Super Chat poller to the first prepared channel (main output only)
      const liveChatId = broadcast.snippet && broadcast.snippet.liveChatId;
      if (!isV && !chatConnectedChannel && liveChatId) {
        const room = getOrCreateRoom(rid);
        room.liveChatId = liveChatId;
        room.youtubeChannelId = ch.channelId;
        room.youtubeAccessToken = accessToken;
        room.nextPageToken = null;
        startYtChatPoller(rid);
        chatConnectedChannel = ch.title;
      }

      prepared.push({
        channelId: ch.channelId,
        title: ch.title,
        broadcastId: broadcast.id,
        orient: isV ? 'v' : 'h',
        watchUrl: `https://www.youtube.com/watch?v=${broadcast.id}`,
        chatConnected: Boolean(liveChatId)
      });
    } catch (err) {
      failed.push({ channelId: ch.channelId, title: ch.title, error: err.message });
    }
  }
  // One channel failing (quota, token) must not stop the others from going live.
  if (!prepared.length) {
    return res.status(400).json({ ok: false, error: failed.map(f => `${f.title}: ${f.error}`).join(' • ') || 'YouTube prepare failed', failed });
  }
  res.json({ ok: true, prepared, failed, chatConnectedChannel });
});

// ---------------- Facebook Pages: connect, schedule, go live, end ----------------
app.get('/api/facebook/status', requireHostAuth, (req, res) => {
  const fb = readEncryptedVault().facebook || {};
  res.json({
    ok: true,
    appId: fb.appId || '',
    hasSecret: Boolean(fb.appSecret),
    pages: (fb.pages || []).map(p => ({ id: p.id, name: p.name, picture: p.picture || '', enabled: p.enabled !== false, orient: p.orient === 'v' ? 'v' : 'h' })),
    connectedAt: fb.connectedAt || ''
  });
});

app.post('/api/facebook/connect', requireHostAuth, async (req, res) => {
  try {
    const appId = String((req.body && req.body.appId) || '').trim();
    const appSecretIn = String((req.body && req.body.appSecret) || '').trim();
    const userToken = String((req.body && req.body.userToken) || '').trim();
    if (!userToken) return res.status(400).json({ ok: false, error: 'Paste the access token from Graph API Explorer.' });
    if (!/^[A-Za-z0-9_\-|.]+$/.test(userToken) || (appId && !/^\d+$/.test(appId))) {
      return res.status(400).json({ ok: false, error: 'Token or App ID looks wrong. Copy it again.' });
    }
    const vault = readEncryptedVault();
    const fb = vault.facebook || { pages: [] };
    const appSecret = appSecretIn || fb.appSecret || '';
    let token = userToken;
    let longLived = false;
    if (appId && appSecret) {
      try {
        const ex = await fbGraph('GET', `/oauth/access_token?grant_type=fb_exchange_token&client_id=${encodeURIComponent(appId)}&client_secret=${encodeURIComponent(appSecret)}&fb_exchange_token=${encodeURIComponent(userToken)}`);
        if (ex.access_token) { token = ex.access_token; longLived = true; }
      } catch (e) {
        return res.status(400).json({ ok: false, error: 'App ID / App Secret / token did not match: ' + e.message });
      }
    }
    let pages = [];
    try {
      const acc = await fbGraph('GET', `/me/accounts?fields=id,name,access_token,picture%7Burl%7D&limit=50&access_token=${encodeURIComponent(token)}`);
      pages = (acc.data || []).filter(p => p.id && p.access_token).map(p => ({
        id: String(p.id), name: p.name || 'Facebook Page', token: p.access_token,
        picture: (p.picture && p.picture.data && p.picture.data.url) || ''
      }));
    } catch (e) {}
    if (!pages.length) {
      // Maybe a Page token was pasted directly.
      const me = await fbGraph('GET', `/me?fields=id,name&access_token=${encodeURIComponent(token)}`);
      pages = [{ id: String(me.id), name: me.name || 'Facebook Page', token, picture: '' }];
    }
    const old = fb.pages || [];
    fb.pages = pages.map(p => {
      const o = old.find(x => x.id === p.id);
      return Object.assign(p, { enabled: o ? o.enabled !== false : true, orient: o && o.orient === 'v' ? 'v' : 'h' });
    });
    if (appId) fb.appId = appId;
    if (appSecretIn) fb.appSecret = appSecretIn;
    fb.connectedAt = new Date().toISOString();
    fb.longLived = longLived;
    vault.facebook = fb;
    writeEncryptedVault(vault);
    res.json({ ok: true, longLived, pages: fb.pages.map(p => ({ id: p.id, name: p.name, picture: p.picture, enabled: p.enabled, orient: p.orient })) });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/facebook/page', requireHostAuth, (req, res) => {
  const { pageId, enabled, orient } = req.body || {};
  const vault = readEncryptedVault();
  const p = getFbPage(vault, pageId);
  if (!p) return res.status(404).json({ ok: false, error: 'Page not found' });
  if (enabled != null) p.enabled = Boolean(enabled);
  if (orient === 'v' || orient === 'h') p.orient = orient;
  writeEncryptedVault(vault);
  res.json({ ok: true });
});

app.delete('/api/facebook', requireHostAuth, (req, res) => {
  const vault = readEncryptedVault();
  const keep = vault.facebook && vault.facebook.appId ? { appId: vault.facebook.appId, appSecret: vault.facebook.appSecret || '', pages: [] } : { pages: [] };
  vault.facebook = keep;
  writeEncryptedVault(vault);
  preparedFbTargets.clear();
  res.json({ ok: true });
});

async function fbCreateScheduledLive(page, { title, description, when }) {
  const d = await fbGraph('POST', `/${encodeURIComponent(page.id)}/live_videos`, {
    title: String(title || 'SSIRO Studio Live').slice(0, 250),
    description: String(description || '').slice(0, 4500),
    status: 'SCHEDULED_UNPUBLISHED',
    planned_start_time: String(Math.floor(when.getTime() / 1000)),
    access_token: page.token
  });
  let url = '';
  try {
    const info = await fbGraph('GET', `/${encodeURIComponent(d.id)}?fields=permalink_url&access_token=${encodeURIComponent(page.token)}`);
    if (info.permalink_url) url = /^https?:/.test(info.permalink_url) ? info.permalink_url : 'https://www.facebook.com' + info.permalink_url;
  } catch (e) {}
  return { pageId: page.id, page: page.name, id: String(d.id), url, start: when.toISOString() };
}

app.post('/api/facebook/prepare-live', requireHostAuth, async (req, res) => {
  const { pageIds, title, description, liveVideoIds } = req.body || {};
  const vault = readEncryptedVault();
  const pages = ((vault.facebook && vault.facebook.pages) || []).filter(p => Array.isArray(pageIds) && pageIds.includes(p.id));
  if (!pages.length) return res.status(400).json({ ok: false, error: 'No Facebook Page selected' });
  const prepared = [];
  const failed = [];
  for (const page of pages) {
    try {
      const wantId = liveVideoIds && typeof liveVideoIds === 'object' ? liveVideoIds[page.id] : '';
      let prep = null;
      if (wantId && /^\d+$/.test(String(wantId))) {
        const info = await fbGraph('GET', `/${encodeURIComponent(String(wantId))}?fields=secure_stream_url,stream_url,status&access_token=${encodeURIComponent(page.token)}`);
        const url = info.secure_stream_url || info.stream_url;
        if (url && !['VOD', 'LIVE_STOPPED', 'PROCESSING'].includes(info.status)) {
          prep = { pageId: page.id, liveVideoId: String(wantId), rtmpUrl: url, token: page.token, needsPublish: info.status !== 'LIVE' };
        }
      }
      if (!prep) {
        const d = await fbGraph('POST', `/${encodeURIComponent(page.id)}/live_videos`, {
          title: String(title || 'SSIRO Studio Live').slice(0, 250),
          description: String(description || '').slice(0, 4500),
          status: 'LIVE_NOW',
          access_token: page.token
        });
        const url = d.secure_stream_url || d.stream_url;
        if (!url) throw new Error('Facebook did not return a stream URL');
        prep = { pageId: page.id, liveVideoId: String(d.id), rtmpUrl: url, token: page.token, needsPublish: false };
      }
      preparedFbTargets.set(page.id, prep);
      prepared.push({ pageId: page.id, name: page.name, liveVideoId: prep.liveVideoId, orient: page.orient === 'v' ? 'v' : 'h' });
    } catch (e) {
      failed.push({ pageId: page.id, name: page.name, error: e.message });
    }
  }
  if (!prepared.length) return res.status(400).json({ ok: false, error: failed.map(f => `${f.name}: ${f.error}`).join(' • ') || 'Facebook prepare failed', failed });
  res.json({ ok: true, prepared, failed });
});

// ---------------- Local stream planner (one schedule -> YouTube + Facebook + reminders) ----------------
const SCHEDULE_FILE = path.join(ASSETS_DIR, 'schedule.json');
function readSchedule() {
  try {
    const list = JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch (e) { return []; }
}
function writeSchedule(list) {
  ensureAssetsDir();
  fs.writeFileSync(SCHEDULE_FILE, JSON.stringify(list, null, 1));
}

app.get('/api/schedule', requireHostAuth, (req, res) => {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  const list = readSchedule();
  const keep = list.filter(e => new Date(e.start).getTime() > cutoff);
  if (keep.length !== list.length) { try { writeSchedule(keep); } catch (e) {} }
  keep.sort((a, b) => String(a.start).localeCompare(String(b.start)));
  res.json({ ok: true, items: keep });
});

app.post('/api/schedule', requireHostAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const when = new Date(b.start);
    if (isNaN(when.getTime()) || when.getTime() < Date.now() + 60 * 1000) {
      return res.status(400).json({ ok: false, error: 'Pick a start time at least 1 minute in the future.' });
    }
    const orientation = ['h', 'v', 'both'].includes(b.orientation) ? b.orientation : 'h';
    const ev = {
      id: crypto.randomBytes(8).toString('hex'),
      title: String(b.title || 'SSIRO Studio Live').slice(0, 100),
      description: String(b.description || '').slice(0, 4500),
      start: when.toISOString(),
      privacy: ['public', 'unlisted', 'private'].includes(b.privacy) ? b.privacy : 'public',
      orientation,
      youtube: [],
      facebook: [],
      manual: (Array.isArray(b.manual) ? b.manual : []).slice(0, 20).map(m => ({ id: String(m.id || '').slice(0, 40), label: String(m.label || '').slice(0, 60), platform: String(m.platform || '').slice(0, 20) })),
      createdAt: new Date().toISOString()
    };
    const vault = readEncryptedVault();
    const ytIds = Array.isArray(b.ytChannelIds) ? b.ytChannelIds : [];
    const shapes = orientation === 'both' ? [false, true] : [orientation === 'v'];
    for (const ch of (vault.youtubeChannels || []).filter(c => ytIds.includes(c.channelId))) {
      for (const vertical of shapes) {
        try {
          const r = await ytCreateScheduledBroadcast(ch, { title: ev.title, description: ev.description, privacyStatus: ev.privacy, when, vertical, thumbnail: b.thumbnail });
          ev.youtube.push({ channelId: ch.channelId, channel: ch.title, orient: r.orient, broadcastId: r.id, url: r.url, note: r.thumbNote || '' });
        } catch (e) {
          ev.youtube.push({ channelId: ch.channelId, channel: ch.title, orient: vertical ? 'v' : 'h', error: e.message });
        }
      }
    }
    const fbIds = Array.isArray(b.fbPageIds) ? b.fbPageIds : [];
    for (const page of ((vault.facebook && vault.facebook.pages) || []).filter(p => fbIds.includes(p.id))) {
      try {
        if (when.getTime() < Date.now() + 10 * 60 * 1000) throw new Error('Facebook needs the start time at least 10 minutes ahead');
        const r = await fbCreateScheduledLive(page, { title: ev.title, description: ev.description, when });
        ev.facebook.push({ pageId: page.id, page: page.name, liveVideoId: r.id, url: r.url });
      } catch (e) {
        ev.facebook.push({ pageId: page.id, page: page.name, error: e.message });
      }
    }
    const list = readSchedule();
    list.push(ev);
    writeSchedule(list);
    res.json({ ok: true, item: ev });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/schedule/:id', requireHostAuth, async (req, res) => {
  const list = readSchedule();
  const ev = list.find(e => e.id === String(req.params.id));
  if (!ev) return res.status(404).json({ ok: false, error: 'Not found' });
  const notes = [];
  if (String(req.query.remote || '') === '1') {
    const fetchFn = await getFetchInstance();
    for (const y of (ev.youtube || []).filter(y => y.broadcastId)) {
      try {
        const tok = await refreshYouTubeChannelToken(y.channelId);
        await fetchFn(`https://www.googleapis.com/youtube/v3/liveBroadcasts?id=${encodeURIComponent(y.broadcastId)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${tok}` } });
      } catch (e) { notes.push(`${y.channel}: ${e.message}`); }
    }
    const vault = readEncryptedVault();
    for (const f of (ev.facebook || []).filter(f => f.liveVideoId)) {
      try {
        const page = getFbPage(vault, f.pageId);
        if (page) await fbGraph('DELETE', `/${encodeURIComponent(f.liveVideoId)}?access_token=${encodeURIComponent(page.token)}`);
      } catch (e) { notes.push(`${f.page}: ${e.message}`); }
    }
  }
  writeSchedule(list.filter(e => e !== ev));
  res.json({ ok: true, notes });
});

// ---------------- Stream keys (encrypted in the local vault, never in the repo) ----------------
const DEST_PLATFORMS = ['youtube', 'facebook', 'instagram', 'x', 'twitch', 'linkedin', 'kick', 'tiktok', 'custom'];
app.get('/api/destinations', requireHostAuth, (req, res) => {
  const v = readEncryptedVault();
  res.json({ ok: true, saved: Array.isArray(v.destinations), list: Array.isArray(v.destinations) ? v.destinations : [] });
});
app.post('/api/destinations', requireHostAuth, (req, res) => {
  const list = (Array.isArray(req.body && req.body.list) ? req.body.list : []).slice(0, 20).map(d => ({
    id: String(d.id || crypto.randomBytes(4).toString('hex')).slice(0, 40),
    platform: DEST_PLATFORMS.includes(d.platform) ? d.platform : 'custom',
    label: String(d.label || '').slice(0, 60),
    server: String(d.server || '').trim().slice(0, 400),
    key: String(d.key || '').trim().slice(0, 400),
    enabled: Boolean(d.enabled),
    orient: d.orient === 'v' ? 'v' : 'h'
  }));
  const v = readEncryptedVault();
  v.destinations = list;
  writeEncryptedVault(v);
  res.json({ ok: true });
});

app.get('/api/auth/guest-google-config', (req, res) => {
  const vault = readEncryptedVault();
  res.json({
    ok: true,
    enabled: Boolean(vault.googleClientId),
    clientId: vault.googleClientId || ''
  });
});

app.post('/api/auth/google-verify', async (req, res) => {
  try {
    const credential = String((req.body && req.body.credential) || '').trim();
    if (!credential) return res.status(400).json({ ok: false, error: 'Google credential is required' });
    const vault = readEncryptedVault();
    if (!vault.googleClientId) {
      return res.status(400).json({ ok: false, error: 'Google Sign-In is not configured by Host yet' });
    }
    const fetchFn = await getFetchInstance();
    const r = await fetchFn(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
    const info = await r.json().catch(() => ({}));
    if (!r.ok || !info.email) {
      return res.status(401).json({ ok: false, error: info.error_description || 'Invalid Google token' });
    }
    if (info.aud !== vault.googleClientId) {
      return res.status(401).json({ ok: false, error: 'Google token audience mismatch' });
    }
    if (String(info.email_verified) !== 'true') {
      return res.status(401).json({ ok: false, error: 'Google account email is not verified' });
    }
    const email = String(info.email).trim().toLowerCase();
    const name = String(info.name || email.split('@')[0]).trim();
    const picture = String(info.picture || '').trim();
    const verifiedToken = signVerifiedGoogleToken(email, name, info.sub || '');
    res.json({ ok: true, email, name, picture, verifiedToken });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || 'Google verification failed' });
  }
});


// ---------- ICE / TURN (free: Cloudflare Realtime TURN 1000GB/mo, or any TURN you paste) ----------
const TURN_FILE = path.join(ASSETS_DIR, 'turn_config.json');
const BASE_STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
let cfIceCache = { exp: 0, servers: null };
function readTurnConfig() {
  let c = {};
  try { if (fs.existsSync(TURN_FILE)) c = JSON.parse(fs.readFileSync(TURN_FILE, 'utf8')) || {}; } catch (e) {}
  return {
    urls: process.env.TURN_URLS || c.urls || '',
    username: process.env.TURN_USERNAME || c.username || '',
    credential: process.env.TURN_CREDENTIAL || c.credential || '',
    cfKeyId: process.env.CF_TURN_KEY_ID || c.cfKeyId || '',
    cfToken: process.env.CF_TURN_API_TOKEN || c.cfToken || ''
  };
}
function splitUrls(v) {
  return String(v || '').split(/[\s,]+/).map(x => x.trim()).filter(x => /^turns?:/i.test(x));
}
async function getIceServers() {
  const c = readTurnConfig();
  const out = BASE_STUN.slice();
  if (c.cfKeyId && c.cfToken) {
    if (!(cfIceCache.servers && cfIceCache.exp > Date.now())) {
      try {
        const f = await getFetchInstance();
        const r = await f(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(c.cfKeyId)}/credentials/generate-ice-servers`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${c.cfToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ttl: 86400 })
        });
        const j = await r.json();
        let list = j && j.iceServers;
        if (list && !Array.isArray(list)) list = [list];
        if (r.ok && list && list.length) {
          cfIceCache = { exp: Date.now() + 6 * 3600 * 1000, servers: list };
        } else {
          console.warn('Cloudflare TURN credential request failed:', r.status);
        }
      } catch (e) { console.warn('Cloudflare TURN error:', e.message); }
    }
    if (cfIceCache.servers) {
      // drop port-53 urls (blocked by browsers) and keep the rest
      cfIceCache.servers.forEach(sv => {
        const urls = (Array.isArray(sv.urls) ? sv.urls : [sv.urls]).filter(u => !/:53(\?|$)/.test(u));
        out.push(Object.assign({}, sv, { urls }));
      });
    }
  }
  const manual = splitUrls(c.urls);
  if (manual.length) {
    const e = { urls: manual };
    if (c.username) e.username = c.username;
    if (c.credential) e.credential = c.credential;
    out.push(e);
  }
  // No TURN relay configured at all: add public fallback relays so guests on mobile data / strict Wi-Fi can still connect.
  const hasRelay = out.some(x => (Array.isArray(x.urls) ? x.urls : [x.urls]).some(u => /^turns?:/i.test(u)));
  if (!hasRelay) {
    out.push({
      urls: [
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443',
        'turn:openrelay.metered.ca:443?transport=tcp',
        'turns:openrelay.metered.ca:443?transport=tcp'
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject'
    });
    // Second free public relay in case the first one is down. For a reliable live show set a free Cloudflare TURN key.
    out.push({ urls: ['turn:freestun.net:3478', 'turns:freestun.net:5350'], username: 'free', credential: 'free' });
  }
  return out;
}
app.get('/api/ice', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try { res.json({ ok: true, iceServers: await getIceServers(), maxGuests: MAX_GUESTS }); }
  catch (e) { res.json({ ok: true, iceServers: BASE_STUN.concat([{ urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443?transport=tcp'], username: 'openrelayproject', credential: 'openrelayproject' }]), maxGuests: MAX_GUESTS }); }
});
app.get('/api/turn/config', requireHostAuth, (req, res) => {
  const c = readTurnConfig();
  res.json({ ok: true, urls: c.urls, username: c.username, hasCredential: Boolean(c.credential), cfKeyId: c.cfKeyId, hasCfToken: Boolean(c.cfToken), cloudflareActive: Boolean(cfIceCache.servers) });
});
app.post('/api/turn/config', requireHostAuth, async (req, res) => {
  const b = req.body || {};
  const cur = readTurnConfig();
  const next = {
    urls: String(b.urls != null ? b.urls : cur.urls).slice(0, 600),
    username: String(b.username != null ? b.username : cur.username).slice(0, 200),
    credential: b.credential ? String(b.credential).slice(0, 300) : cur.credential,
    cfKeyId: String(b.cfKeyId != null ? b.cfKeyId : cur.cfKeyId).trim().slice(0, 100),
    cfToken: b.cfToken ? String(b.cfToken).trim().slice(0, 300) : cur.cfToken
  };
  ensureAssetsDir();
  try { fs.writeFileSync(TURN_FILE, JSON.stringify(next), { mode: 0o600 }); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  cfIceCache = { exp: 0, servers: null };
  const ice = await getIceServers();
  res.json({ ok: true, relayReady: ice.some(x => (Array.isArray(x.urls) ? x.urls : [x.urls]).some(u => /^turns?:/i.test(u))), cloudflareActive: Boolean(cfIceCache.servers) });
});


// ---------- Free HTTPS link for guests (Cloudflare quick tunnel, auto-started) ----------
let tunnelUrl = '';
let tunnelProc = null;
let tunnelStatus = 'idle'; // idle | downloading | starting | ready | missing
function cloudflaredAsset() {
  if (process.platform === 'win32') return process.arch === 'ia32' ? 'cloudflared-windows-386.exe' : 'cloudflared-windows-amd64.exe';
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'cloudflared-linux-arm64' : 'cloudflared-linux-amd64';
  return '';
}
function cloudflaredLocalPath() {
  const dir = process.env.SSIRO_DATA_DIR || __dirname;
  return path.join(dir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
}
function findCloudflared() {
  const cands = [cloudflaredLocalPath(), path.join(__dirname, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')];
  for (const c of cands) if (fs.existsSync(c)) return c;
  return 'cloudflared'; // from PATH
}
function downloadFile(url, dest, redirects = 6) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'SSIRO-Studio' } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(downloadFile(new URL(res.headers.location, url).toString(), dest, redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const tmp = dest + '.part';
      const ws = fs.createWriteStream(tmp);
      res.pipe(ws);
      ws.on('finish', () => ws.close(() => { try { fs.renameSync(tmp, dest); resolve(dest); } catch (e) { reject(e); } }));
      ws.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('timeout')));
  });
}
function cloudflaredWorks(bin) {
  return new Promise(resolve => {
    try {
      const p = spawn(bin, ['--version'], { windowsHide: true });
      p.on('error', () => resolve(false));
      p.on('close', code => resolve(code === 0));
    } catch (e) { resolve(false); }
  });
}
// Installs the free tunnel on first run (no admin rights, ~40MB, one time).
async function ensureCloudflared() {
  const found = findCloudflared();
  if (await cloudflaredWorks(found)) return found;
  const asset = cloudflaredAsset();
  if (!asset) return null;
  tunnelStatus = 'downloading';
  const dest = cloudflaredLocalPath();
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await downloadFile(`https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`, dest);
    if (process.platform !== 'win32') { try { fs.chmodSync(dest, 0o755); } catch (e) {} }
    if (await cloudflaredWorks(dest)) return dest;
  } catch (e) { console.log('ℹ️  Tunnel download failed:', e.message); }
  return null;
}
async function startTunnel(port) {
  if (process.env.SSIRO_NO_TUNNEL === '1' || tunnelProc) return;
  try {
    const bin = await ensureCloudflared();
    if (!bin) { tunnelStatus = 'missing'; console.log('ℹ️  No tunnel: only same Wi-Fi guests can join.'); return; }
    tunnelStatus = 'starting';
    tunnelProc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${port}`], { windowsHide: true });
    const onData = d => {
      // Error lines mention https://api.trycloudflare.com - that is the service, not a guest link.
      const m = String(d).match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && m[0] !== tunnelUrl) {
        tunnelUrl = m[0];
        tunnelStatus = 'ready';
        tunnelRestarts = 0;
        console.log(`\n🌐 Guest HTTPS link ready: ${tunnelUrl}/join/room-ssiro-01\n`);
      }
    };
    tunnelProc.stdout.on('data', onData);
    tunnelProc.stderr.on('data', onData);
    tunnelProc.on('error', () => { tunnelProc = null; tunnelUrl = ''; tunnelStatus = 'missing'; });
    tunnelProc.on('close', () => {
      tunnelProc = null; tunnelUrl = ''; tunnelStatus = 'idle';
      // The free tunnel can drop when the internet blinks: start it again (the studio shows the new link).
      if (!tunnelShuttingDown) {
        tunnelRestarts++;
        setTimeout(() => startTunnel(port), Math.min(60000, 4000 * tunnelRestarts));
      }
    });
  } catch (e) { tunnelProc = null; tunnelStatus = 'missing'; }
}
let tunnelShuttingDown = false;
let tunnelRestarts = 0;
process.on('exit', () => { tunnelShuttingDown = true; try { if (tunnelProc) tunnelProc.kill(); } catch (e) {} });
app.get('/api/tunnel', requireHostAuth, (req, res) => {
  res.json({ ok: true, url: tunnelUrl, running: Boolean(tunnelProc), status: tunnelStatus });
});

app.get(['/host', '/host_studio.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!readHostPin() && !isDirectLocalReq(req)) {
    return res.status(403).send('Host panel is only available on the studio PC (or set a Host PIN first).');
  }
  res.sendFile(path.join(__dirname, 'host_studio.html'));
});

app.get('/join/:roomId', (req, res) => {
  const roomId = encodeURIComponent(req.params.roomId || 'room-ssiro-01');
  const hostHdr = String(req.get('host') || '');
  const origin = /^[A-Za-z0-9.\-]+(:\d+)?$|^\[[0-9a-fA-F:]+\](:\d+)?$/.test(hostHdr) ? `${req.protocol === 'https' ? 'https' : 'http'}://${hostHdr}` : '';
  const target = `/index.html?room=${roomId}` + (origin ? `&server=${encodeURIComponent(origin)}` : '');
  // Small page with Open Graph tags so WhatsApp/Telegram previews show the SSIRO Studio logo, then forwards the guest.
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SSIRO Studio - Join Live</title>
<link rel="icon" href="/branding/favicon.png"><meta name="theme-color" content="#c8102e">
<meta property="og:type" content="website"><meta property="og:title" content="Join the live session - SSIRO Studio">
<meta property="og:description" content="Tap to join the live studio. No install needed.">
<meta property="og:image" content="${origin || ''}/branding/og.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta http-equiv="refresh" content="0;url=${target}"></head>
<body style="margin:0;background:#c8102e;display:flex;align-items:center;justify-content:center;height:100vh">
<img src="/branding/logo.png" alt="SSIRO Studio" style="width:160px;border-radius:24px">
<script>location.replace(${scriptJson(target)});</script></body></html>`);
});

app.get('/api/poll/:roomId', (req, res) => {
  const rid = String(req.params.roomId || 'room-ssiro-01');
  const room = getOrCreateRoom(rid);
  res.json({ ok: true, poll: serializeRoomPoll(room) });
});

app.post('/api/poll/vote', (req, res) => {
  const { roomId, voterId, name, side } = req.body || {};
  const rid = String(roomId || 'room-ssiro-01');
  const room = getOrCreateRoom(rid);
  const ip = extractClientIp(req);
  const key = String(voterId || ('web_' + ip)).slice(0, 80);
  const resVote = castRoomVote(room, key, side, 'web', name || 'Audience');
  if (resVote.changed) {
    io.to(rid).emit('poll:update', resVote.state);
  }
  res.json({ ok: true, poll: resVote.state || serializeRoomPoll(room) });
});

app.get('/vote/:roomId', (req, res) => {
  const rid = String(req.params.roomId || 'room-ssiro-01').replace(/[^a-zA-Z0-9_-]/g, '');
  res.setHeader('Cache-Control', 'no-store');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>SSIRO Live Audience Poll</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <script src="/socket.io/socket.io.js"></script>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+Devanagari:wght@400;600;700&family=Poppins:wght@500;600;700&display=swap" rel="stylesheet" />
  <style>
    body { font-family: 'Poppins', 'Noto Sans Devanagari', sans-serif; background: #070a12; color: #f8fafc; min-height: 100dvh; }
  </style>
</head>
<body class="flex items-center justify-center p-4">
  <div class="w-full max-w-md bg-[#101522] border border-slate-700/70 rounded-2xl p-5 shadow-2xl space-y-4">
    <div class="flex items-center justify-between border-b border-slate-800 pb-3">
      <div class="flex items-center gap-2">
        <span class="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse"></span>
        <span class="text-xs font-bold tracking-wider text-sky-400">SSIRO LIVE POLL</span>
      </div>
      <span id="txtTotalVotes" class="text-xs font-mono text-emerald-400 font-bold">0 Votes</span>
    </div>
    <h1 id="txtPollQuestion" class="text-base sm:text-lg font-bold leading-snug text-white">Loading poll...</h1>
    <input id="inpVoterName" type="text" placeholder="Your name (optional)" class="w-full bg-[#090c16] border border-slate-700 rounded-xl px-3.5 py-2 text-sm outline-none focus:border-sky-500" />
    <div class="space-y-2.5">
      <button id="btnVoteA" onclick="sendVote('A')" class="w-full text-left p-3.5 rounded-xl bg-[#0b1324] hover:bg-[#111d36] border border-sky-500/40 transition active:scale-[0.99] space-y-1.5">
        <div class="flex justify-between items-center font-bold text-sm">
          <span id="lblOptA">Option A</span>
          <span id="pctOptA" class="text-sky-400">0%</span>
        </div>
        <div class="w-full h-2 rounded-full bg-slate-800 overflow-hidden"><div id="barOptA" class="h-full bg-sky-500 transition-all duration-300" style="width:0%"></div></div>
      </button>
      <button id="btnVoteB" onclick="sendVote('B')" class="w-full text-left p-3.5 rounded-xl bg-[#0b1324] hover:bg-[#111d36] border border-rose-500/40 transition active:scale-[0.99] space-y-1.5">
        <div class="flex justify-between items-center font-bold text-sm">
          <span id="lblOptB">Option B</span>
          <span id="pctOptB" class="text-rose-400">0%</span>
        </div>
        <div class="w-full h-2 rounded-full bg-slate-800 overflow-hidden"><div id="barOptB" class="h-full bg-rose-500 transition-all duration-300" style="width:0%"></div></div>
      </button>
    </div>
    <div id="txtVoteStatus" class="text-xs text-center text-emerald-400 min-h-[18px]">Tap an option above to vote</div>
  </div>
  <script>
    const roomId = ${JSON.stringify(rid)};
    let voterId = '';
    try {
      voterId = localStorage.getItem('ssiro_voter_id') || ('v_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
      localStorage.setItem('ssiro_voter_id', voterId);
    } catch (e) { voterId = 'v_' + Math.random().toString(36).slice(2, 8); }
    let mySide = '';
    try { mySide = localStorage.getItem('ssiro_voted_' + roomId) || ''; } catch (e) {}

    function renderPoll(p) {
      if (!p) return;
      document.getElementById('txtPollQuestion').innerText = p.question || 'Live Poll';
      document.getElementById('lblOptA').innerText = '1️⃣ ' + (p.optA || 'Option A');
      document.getElementById('lblOptB').innerText = '2️⃣ ' + (p.optB || 'Option B');
      const tot = p.votesA + p.votesB;
      const pctA = tot > 0 ? Math.round((p.votesA / tot) * 100) : 0;
      const pctB = tot > 0 ? (100 - pctA) : 0;
      document.getElementById('pctOptA').innerText = pctA + '% (' + p.votesA + ')';
      document.getElementById('pctOptB').innerText = pctB + '% (' + p.votesB + ')';
      document.getElementById('barOptA').style.width = pctA + '%';
      document.getElementById('barOptB').style.width = pctB + '%';
      document.getElementById('txtTotalVotes').innerText = tot + ' Real Votes';
      document.getElementById('btnVoteA').style.borderColor = mySide === 'A' ? '#38bdf8' : 'rgba(56,189,248,0.35)';
      document.getElementById('btnVoteB').style.borderColor = mySide === 'B' ? '#fb7185' : 'rgba(244,63,94,0.35)';
    }

    async function sendVote(side) {
      const name = document.getElementById('inpVoterName').value.trim() || 'Viewer';
      mySide = side;
      try { localStorage.setItem('ssiro_voted_' + roomId, side); } catch (e) {}
      const r = await fetch('/api/poll/vote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, voterId, name, side })
      });
      const d = await r.json();
      if (d && d.poll) renderPoll(d.poll);
      document.getElementById('txtVoteStatus').innerText = '✅ Vote recorded!';
    }

    fetch('/api/poll/' + encodeURIComponent(roomId)).then(r => r.json()).then(d => d && renderPoll(d.poll));
    if (typeof io === 'function') {
      const sock = io({ transports: ['websocket', 'polling'] });
      sock.on('connect', () => sock.emit('poll:subscribe', { roomId }));
      sock.on('poll:update', p => renderPoll(p));
    }
  </script>
</body>
</html>`);
});

function extractYouTubeVideoId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^[a-zA-Z0-9_-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.searchParams.get('v')) return u.searchParams.get('v');
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  } catch (e) {}
  return s;
}

// YouTube Live Chat Polling Endpoint (Direct YouTube Data API v3 integration)
app.post('/api/youtube/connect-chat', requireHostAuth, async (req, res) => {
  try {
    const { videoId: rawVideoId, apiKey, roomId } = req.body || {};
    const videoId = extractYouTubeVideoId(rawVideoId);
    const key = String(apiKey || YOUTUBE_API_KEY || '').trim();
    if (!videoId) return res.status(400).json({ ok: false, error: 'Video ID or YouTube Live URL is required' });
    if (!key) return res.status(400).json({ ok: false, error: 'YouTube Data API v3 Key is required' });

    // Step 1: Retrieve active liveChatId for the broadcast video
    const fetchFn = await getFetchInstance();
    const vidResp = await fetchFn(`https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(key)}`);
    const vidData = await vidResp.json().catch(() => ({}));
    if (!vidResp.ok) {
      const apiErr = vidData && vidData.error && vidData.error.message ? vidData.error.message : 'Failed to query YouTube API';
      return res.status(vidResp.status).json({ ok: false, error: apiErr });
    }
    const item = vidData.items && vidData.items[0];
    const liveChatId = item && item.liveStreamingDetails && item.liveStreamingDetails.activeLiveChatId;

    if (!liveChatId) {
      return res.status(404).json({ ok: false, error: 'Active live chat not found for this video. Make sure the broadcast is scheduled/live with live chat enabled.' });
    }

    const targetRoomId = roomId || 'room-ssiro-01';
    const room = getOrCreateRoom(targetRoomId);
    if (activeYoutubeChatPollers.has(targetRoomId)) {
      clearInterval(activeYoutubeChatPollers.get(targetRoomId));
      activeYoutubeChatPollers.delete(targetRoomId);
    }
    room.liveChatId = liveChatId;
    room.youtubeApiKey = key;
    room.nextPageToken = null;

    // Start background polling for this room
    startYtChatPoller(targetRoomId);

    return res.json({ ok: true, videoId, liveChatId });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Error connecting to YouTube Live Chat' });
  }
});

app.post('/api/youtube/disconnect-chat', requireHostAuth, (req, res) => {
  const targetRoomId = (req.body && req.body.roomId) || 'room-ssiro-01';
  if (activeYoutubeChatPollers.has(targetRoomId)) {
    clearInterval(activeYoutubeChatPollers.get(targetRoomId));
    activeYoutubeChatPollers.delete(targetRoomId);
  }
  const room = rooms.get(targetRoomId);
  if (room) {
    room.liveChatId = null;
    room.nextPageToken = null;
  }
  res.json({ ok: true });
});

function startYtChatPoller(roomId) {
  if (activeYoutubeChatPollers.has(roomId)) return;
  const timer = setInterval(async () => {
    const room = rooms.get(roomId);
    if (!room || !room.liveChatId || (!room.youtubeApiKey && !room.youtubeAccessToken && !room.youtubeChannelId)) {
      clearInterval(timer);
      activeYoutubeChatPollers.delete(roomId);
      return;
    }
    try {
      let url = `https://www.googleapis.com/youtube/v3/liveChat/messages?liveChatId=${encodeURIComponent(room.liveChatId)}&part=snippet,authorDetails`;
      const fetchOpts = {};
      if (room.youtubeChannelId || room.youtubeAccessToken) {
        let tok = room.youtubeAccessToken;
        if (room.youtubeChannelId) {
          try { tok = await refreshYouTubeChannelToken(room.youtubeChannelId); room.youtubeAccessToken = tok; } catch (e) {}
        }
        fetchOpts.headers = { Authorization: `Bearer ${tok}` };
      } else {
        url += `&key=${encodeURIComponent(room.youtubeApiKey)}`;
      }
      if (room.nextPageToken) url += `&pageToken=${encodeURIComponent(room.nextPageToken)}`;

      const fetchFn = await getFetchInstance();
      const r = await fetchFn(url, fetchOpts);
      if (!r.ok) {
        io.to(roomId).emit('studio:signal', { type: 'yt:error', from: 'server', roomId, error: `YouTube API HTTP ${r.status}` });
        return;
      }
      const data = await r.json();
      if (data.nextPageToken) room.nextPageToken = data.nextPageToken;

      if (Array.isArray(data.items) && data.items.length > 0) {
        data.items.forEach(msg => {
          const snippet = msg.snippet || {};
          const author = msg.authorDetails || {};
          const isSuperChat = snippet.type === 'superChatEvent';
          const scDetails = snippet.superChatDetails || {};

          const commentObj = {
            id: msg.id || 'yt_' + Date.now(),
            author: author.displayName || 'Viewer',
            initials: (author.displayName || 'V').slice(0, 2).toUpperCase(),
            avatar: author.profileImageUrl || '',
            text: isSuperChat ? (scDetails.userComment || '') : (snippet.displayMessage || ''),
            isSc: isSuperChat,
            scAmount: isSuperChat ? scDetails.amountDisplayString : '',
            isMod: Boolean(author.isChatModerator || author.isChatOwner),
            publishedAt: snippet.publishedAt || new Date().toISOString()
          };

          // Relay live comment/Super Chat to the host studio room
          io.to(roomId).emit('studio:signal', {
            type: 'chat:youtube',
            from: 'server',
            roomId,
            comment: commentObj
          });

          // Auto-parse Real YouTube Live Chat Poll Keywords (#1 / 1 / #A vs #2 / 2 / #B)
          const rawTxt = String(commentObj.text || '').trim();
          let ytSide = '';
          if (/^(?:#|vote\s+)?(?:1|a)(?:\b|[\s.!]|$)/i.test(rawTxt)) ytSide = 'A';
          else if (/^(?:#|vote\s+)?(?:2|b)(?:\b|[\s.!]|$)/i.test(rawTxt)) ytSide = 'B';
          if (ytSide && room.poll && room.poll.visible) {
            const vKey = 'yt_' + (author.channelId || author.displayName || msg.id);
            const resVote = castRoomVote(room, vKey, ytSide, 'yt', author.displayName || 'YouTube Viewer');
            if (resVote.changed) {
              io.to(roomId).emit('poll:update', resVote.state);
            }
          }
        });
      }
    } catch (e) {}
  }, 3500);

  activeYoutubeChatPollers.set(roomId, timer);
}

// -------------------- SOCKET.IO WEBRTC SIGNALING & MULTI-RTMP ENGINE --------------------
io.on('connection', socket => {
  socket.data = socket.data || {};
  const clientIp = extractClientIp(socket);
  socket.data.clientIp = clientIp;

  // FFmpeg Multi-RTMP Streaming Bridge (Encode Once -> Push to YouTube + FB + X via tee)
  // Two independent pipelines per room: 'stream:*' = main output (16:9, or 9:16 when only vertical),
  // 'streamv:*' = the extra 9:16 Shorts/Reels output used when the host goes live in BOTH shapes at once.
  function startRtmpPipeline(evp, keySuffix, { roomId, targets, fps, res, forceCpu, vertical } = {}) {
    if (!isHostSocketAuthorized(socket)) {
      socket.emit(evp + ':error', { error: 'Host authorization required' });
      return;
    }
    const rid = roomId || 'room-ssiro-01';
    socket.data.roomId = rid;
    const pkey = rid + keySuffix;
    // Clean up any stale FFmpeg process for this output
    stopFfmpegRoom(pkey);

    if (!Array.isArray(targets) || targets.length === 0) {
      socket.emit(evp + ':error', { error: 'No RTMP destinations selected.' });
      return;
    }

    // Build FFmpeg tee output string: [f=flv:onfail=ignore]rtmp1|[f=flv:onfail=ignore]rtmp2|...
    const resolvedUrls = [];
    const fbToPublish = [];
    for (const t of targets) {
      if (!t) continue;
      if (t.type === 'yt_oauth' && t.channelId) {
        const prep = preparedOauthTargets.get(String(t.channelId) + (t.orient === 'v' ? '#v' : ''));
        if (prep && prep.rtmpUrl) resolvedUrls.push(prep.rtmpUrl);
      } else if (t.type === 'fb_api' && t.pageId) {
        const prep = preparedFbTargets.get(String(t.pageId));
        if (prep && prep.rtmpUrl) { resolvedUrls.push(prep.rtmpUrl); fbToPublish.push(prep); }
      } else if (t.url && String(t.url).trim()) {
        resolvedUrls.push(String(t.url).trim());
      }
    }
    // Only plain rtmp(s):// addresses: '|' or '[' would let a URL add extra outputs/options to FFmpeg's tee.
    const badUrl = resolvedUrls.find(u => !/^rtmps?:\/\/[^\s|\[\]\\]+$/i.test(u));
    if (badUrl) {
      socket.emit(evp + ':error', { error: 'Invalid RTMP URL - it must start with rtmp:// or rtmps:// and have no spaces.' });
      return;
    }
    const teeOutputs = [...new Set(resolvedUrls)]
      .map(u => `[f=flv:onfail=ignore]${u}`)
      .join('|');

    if (!teeOutputs) {
      socket.emit(evp + ':error', { error: 'Valid RTMP destination URL or Stream Key required.' });
      return;
    }

    const streamFps = Math.min(60, Math.max(15, Math.round(Number(fps) || 30)));
    const streamHeight = [480, 720, 1080, 1440].includes(Number(res)) ? Number(res) : 720;
    const isVertical = Boolean(vertical);
    const streamWidth = isVertical ? streamHeight : Math.round(streamHeight * (16 / 9));
    const outHeight = isVertical ? Math.round(streamHeight * 16 / 9 / 2) * 2 : streamHeight;
    const vBitrate = streamHeight >= 1080 ? '4500k' : '2500k';
    const vMaxrate = streamHeight >= 1080 ? '5000k' : '3000k';
    const useEncoder = forceCpu ? 'libx264' : detectedVideoEncoder;

    const encoderArgs = useEncoder === 'libx264'
      ? ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency']
      : ['-c:v', useEncoder];

    // Broadcast-grade arguments for live WebM pipe -> Multi-RTMP tee muxer
    const ffmpegArgs = [
      '-fflags', '+genpts',
      '-thread_queue_size', '512',
      '-f', 'webm',
      '-i', 'pipe:0',
      ...encoderArgs,
      '-b:v', vBitrate,
      '-maxrate', vMaxrate,
      '-bufsize', '6000k',
      '-pix_fmt', 'yuv420p',
      '-g', String(streamFps * 2), // Strict 2-second Keyframe Interval required by YouTube / FB Live
      '-r', String(streamFps),
      '-s', `${streamWidth}x${outHeight}`,
      '-c:a', 'aac',
      '-b:a', '160k',
      '-ar', '44100',
      '-flags', '+global_header',
      '-map', '0:v',
      '-map', '0:a?',
      '-f', 'tee',
      teeOutputs
    ];

    try {
      const startedAt = Date.now();
      const ffmpeg = spawn(FFMPEG_BIN, ffmpegArgs);
      activeFfmpegProcesses.set(pkey, ffmpeg);

      if (ffmpeg.stdin) {
        ffmpeg.stdin.on('error', () => {});
      }

      socket.emit(evp + ':started', {
        targetsCount: resolvedUrls.length,
        encoder: useEncoder,
        resolution: `${streamWidth}x${outHeight}`,
        fps: streamFps
      });

      // Facebook scheduled lives stay "preview" until we publish them, once video is flowing.
      if (fbToPublish.length) {
        const t = setTimeout(() => {
          if (activeFfmpegProcesses.get(pkey) !== ffmpeg) return;
          fbToPublish.forEach(p => publishFacebookLive(p).catch(() => {}));
        }, 9000);
        if (typeof t.unref === 'function') t.unref();
      }

      ffmpeg.stderr.on('data', data => {
        const msg = data.toString();
        const fpsMatch = msg.match(/fps=\s*([\d.]+)/);
        const brMatch = msg.match(/bitrate=\s*([^\s]+)/);
        const spdMatch = msg.match(/speed=\s*([^\s]+)/);
        const isErr = /error|failed|refused|invalid|broken/i.test(msg);
        if (fpsMatch || isErr) {
          socket.emit(evp + ':status', {
            message: msg.trim().slice(0, 140),
            fps: fpsMatch ? fpsMatch[1] : null,
            bitrate: brMatch ? brMatch[1] : null,
            speed: spdMatch ? spdMatch[1] : null,
            encoder: useEncoder,
            isError: isErr
          });
        }
      });

      ffmpeg.on('close', code => {
        const cur = activeFfmpegProcesses.get(pkey);
        if (cur === ffmpeg) {
          activeFfmpegProcesses.delete(pkey);
        } else if (cur) {
          return; // an older process closed after a newer one took over
        }
        const earlyFail = (code && code !== 0 && (Date.now() - startedAt) < 4500 && useEncoder !== 'libx264');
        if (earlyFail) {
          socket.emit(evp + ':error', {
            error: `Encoder ${useEncoder} failed early (code ${code}). CPU fallback suggested.`,
            fallbackCpuSuggested: true
          });
        }
        socket.emit(evp + ':stopped', { code });
      });

      ffmpeg.on('error', err => {
        socket.emit(evp + ':error', { error: 'FFmpeg execution error: ' + err.message });
      });
    } catch (err) {
      socket.emit(evp + ':error', { error: 'Could not spawn FFmpeg. Ensure FFmpeg is installed on your PC.' });
    }
  }

  function writeRtmpChunk(pkey, chunk) {
    if (!socket.data || socket.data.role !== 'host' || !isHostSocketAuthorized(socket)) return;
    if (pkey && activeFfmpegProcesses.has(pkey)) {
      const proc = activeFfmpegProcesses.get(pkey);
      if (proc && proc.stdin && proc.stdin.writable && proc.stdin.writableLength < 8 * 1024 * 1024) {
        try {
          const buf = Buffer.from(chunk);
          if (buf.length > 0 && buf.length <= 16 * 1024 * 1024) proc.stdin.write(buf);
        } catch (e) {}
      }
    }
  }

  socket.on('stream:start', (opts = {}) => startRtmpPipeline('stream', '', opts || {}));
  socket.on('streamv:start', (opts = {}) => startRtmpPipeline('streamv', '#v', Object.assign({}, opts || {}, { vertical: true })));

  socket.on('stream:chunk', chunk => {
    const rid = socket.data && socket.data.roomId;
    writeRtmpChunk(rid, chunk);
  });
  socket.on('streamv:chunk', chunk => {
    const rid = socket.data && socket.data.roomId;
    if (rid) writeRtmpChunk(rid + '#v', chunk);
  });

  socket.on('stream:stop', ({ roomId } = {}) => {
    if (!isHostSocketAuthorized(socket)) return;
    const rid = roomId || (socket.data && socket.data.roomId);
    stopFfmpegRoom(rid);
    if (rid) stopFfmpegRoom(rid + '#v');
    endYoutubeBroadcasts(rid).catch(() => {});
    endFacebookLives().catch(() => {});
  });

  // Stops only the extra 9:16 output (the main live keeps running).
  socket.on('streamv:stop', ({ roomId } = {}) => {
    if (!isHostSocketAuthorized(socket)) return;
    const rid = roomId || (socket.data && socket.data.roomId);
    if (rid) stopFfmpegRoom(rid + '#v');
  });

  // Crash-Proof Disk Recording (streams chunks directly to recordings/ folder on PC)
  socket.on('rec:start', ({ roomId, filename } = {}) => {
    if (!isHostSocketAuthorized(socket)) {
      socket.emit('rec:error', { error: 'Host authorization required' });
      return;
    }
    const rid = roomId || (socket.data && socket.data.roomId) || 'room-ssiro-01';
    socket.data.roomId = rid;
    if (activeRecordingStreams.has(rid)) {
      try { activeRecordingStreams.get(rid).stream.end(); } catch (e) {}
      activeRecordingStreams.delete(rid);
    }
    ensureRecordingsDir();
    const safeBase = path.basename(String(filename || `ssiro_rec_${Date.now()}.webm`)).replace(/[^a-zA-Z0-9._-]/g, '_');
    const finalName = /\.(webm|mp4)$/i.test(safeBase) ? safeBase : `${safeBase}.webm`;
    const filePath = path.join(RECORDINGS_DIR, finalName);
    try {
      const ws = fs.createWriteStream(filePath);
      ws.on('error', err => {
        socket.emit('rec:error', { error: err.message });
      });
      const guard = setInterval(() => {
        const free = freeBytesFor(RECORDINGS_DIR);
        if (free >= 0 && free < MIN_FREE_BYTES) {
          socket.emit('rec:error', { error: 'Disk almost full (<2 GB free) - recording stopped to protect your PC. Free some space or change the folder.' });
          socket.emit('rec:autostop', {});
          const r = activeRecordingStreams.get(rid);
          if (r) { activeRecordingStreams.delete(rid); try { r.stream.end(); } catch (e) {} }
          clearInterval(guard);
        }
      }, 10000);
      ws.on('close', () => clearInterval(guard));
      if (freeBytesFor(RECORDINGS_DIR) >= 0 && freeBytesFor(RECORDINGS_DIR) < MIN_FREE_BYTES) {
        clearInterval(guard); ws.end();
        socket.emit('rec:error', { error: 'Not enough free disk space (<2 GB) in the recordings folder.' });
        return;
      }
      activeRecordingStreams.set(rid, { stream: ws, filePath, filename: finalName });
      socket.emit('rec:started', { filename: finalName });
    } catch (err) {
      socket.emit('rec:error', { error: err.message });
    }
  });

  socket.on('rec:chunk', chunk => {
    if (!socket.data || socket.data.role !== 'host' || !isHostSocketAuthorized(socket)) return;
    const rid = socket.data && socket.data.roomId;
    const rec = rid && activeRecordingStreams.get(rid);
    if (rec && rec.stream && rec.stream.writable && rec.stream.writableLength < 12 * 1024 * 1024) {
      try {
        const buf = Buffer.from(chunk);
        if (buf.length > 0 && buf.length <= 16 * 1024 * 1024) rec.stream.write(buf);
      } catch (e) {}
    }
  });

  // ---- ISO (per-participant) recordings: one WebM file per guest, written straight to the recordings folder ----
  socket.on('iso:start', ({ id, filename } = {}) => {
    if (!isHostSocketAuthorized(socket)) return;
    const key = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    if (!key) return;
    ensureRecordingsDir();
    if (!socket.data.isoStreams) socket.data.isoStreams = new Map();
    if (socket.data.isoStreams.size >= 12 && !socket.data.isoStreams.has(key)) return;
    const free = freeBytesFor(RECORDINGS_DIR);
    if (free >= 0 && free < MIN_FREE_BYTES) { socket.emit('rec:error', { error: 'Not enough free disk space for ISO recordings.' }); return; }
    const safe = path.basename(String(filename || `iso_${key}.webm`)).replace(/[^a-zA-Z0-9._-]/g, '_');
    const finalName = /\.webm$/i.test(safe) ? safe : `${safe}.webm`;
    try {
      const old = socket.data.isoStreams.get(key);
      if (old) { try { old.end(); } catch (e) {} }
      const ws = fs.createWriteStream(path.join(RECORDINGS_DIR, finalName));
      ws.on('error', () => {});
      socket.data.isoStreams.set(key, ws);
    } catch (e) {}
  });

  socket.on('iso:chunk', (id, chunk) => {
    if (!socket.data || socket.data.role !== 'host' || !isHostSocketAuthorized(socket)) return;
    const ws = socket.data.isoStreams && socket.data.isoStreams.get(String(id));
    if (!ws || !ws.writable || ws.writableLength > 8 * 1024 * 1024) return;
    try {
      const buf = Buffer.from(chunk);
      if (buf.length > 0 && buf.length <= 16 * 1024 * 1024) ws.write(buf);
    } catch (e) {}
  });

  socket.on('iso:stop', ({ id } = {}) => {
    if (!isHostSocketAuthorized(socket) || !socket.data.isoStreams) return;
    const key = String(id || '');
    const ws = socket.data.isoStreams.get(key);
    if (ws) { socket.data.isoStreams.delete(key); try { ws.end(); } catch (e) {} }
  });

 // ---- Relay fallback: audio/video travels over the same socket (works through the tunnel on ANY network) ----
  socket.on('relay:up', buf => {
    if (!socket.data || socket.data.role !== 'guest' || !socket.data.guestId) return;
    const room = rooms.get(socket.data.roomId);
    if (!room || !room.hostSocketId || !room.guests.has(socket.data.guestId)) return;
    let b; try { b = Buffer.from(buf); } catch (e) { return; }
    if (!b.length || b.length > 2 * 1024 * 1024) return;
    io.to(room.hostSocketId).emit('relay:from-guest', socket.data.guestId, b);
  });

  socket.on('relay:down', (targets, buf) => {
    if (!isHostSocketAuthorized(socket) || !Array.isArray(targets)) return;
    const rid = socket.data && socket.data.roomId;
    let b; try { b = Buffer.from(buf); } catch (e) { return; }
    if (!b.length || b.length > 2 * 1024 * 1024) return;
    targets.slice(0, 12).forEach(gid => {
      const sid = guestSocketIds.get(rid + '|' + String(gid));
      if (sid) io.to(sid).emit('relay:from-host', b);
    });
  });

  socket.on('rec:stop', ({ roomId } = {}) => {
    if (!isHostSocketAuthorized(socket)) return;
    const rid = roomId || (socket.data && socket.data.roomId);
    const rec = rid && activeRecordingStreams.get(rid);
    if (rec) {
      activeRecordingStreams.delete(rid);
      rec.stream.end(() => {
        try {
          const st = fs.statSync(rec.filePath);
          socket.emit('rec:saved', {
            name: rec.filename,
            size: st.size >= 1024 * 1024 ? (st.size / (1024 * 1024)).toFixed(2) + ' MB' : Math.max(1, Math.round(st.size / 1024)) + ' KB',
            time: new Date().toLocaleTimeString(),
            url: '/recordings/' + encodeURIComponent(rec.filename),
            isDisk: true
          });
        } catch (e) {}
      });
    }
  });

  socket.on('host:join-room', ({ roomId, flaggedGpsEmails, requireAllGps } = {}) => {
    if (!isHostSocketAuthorized(socket)) {
      socket.emit('host:auth-required', { required: true });
      return;
    }
    const rid = roomId || 'room-ssiro-01';
    socket.data.role = 'host';
    socket.data.roomId = rid;
    socket.join(rid);
    const room = getOrCreateRoom(rid);
    room.hostSocketId = socket.id;
    if (Array.isArray(flaggedGpsEmails)) {
      room.flaggedGpsEmails = flaggedGpsEmails.map(e => String(e || '').trim().toLowerCase()).filter(Boolean);
    }
    if (typeof requireAllGps === 'boolean') {
      room.requireAllGps = requireAllGps;
    }
    socket.emit('host:joined', {
      roomId: rid,
      socketId: socket.id,
      existingGuests: Array.from(room.guests.values()),
      poll: serializeRoomPoll(room)
    });
    socket.to(rid).emit('studio:signal', { type: 'host:hello', from: 'host', roomId: rid });
    if (room.flaggedGpsEmails.length || room.requireAllGps) {
      socket.to(rid).emit('studio:signal', {
        type: 'host:gps-flags',
        from: 'host',
        roomId: rid,
        emails: room.flaggedGpsEmails,
        requireAllGps: Boolean(room.requireAllGps)
      });
    }
  });

  socket.on('poll:subscribe', ({ roomId } = {}) => {
    const rid = roomId || 'room-ssiro-01';
    socket.join(rid);
    const room = getOrCreateRoom(rid);
    socket.emit('poll:update', serializeRoomPoll(room));
  });

  socket.on('poll:config', ({ roomId, visible, question, optA, optB } = {}) => {
    if (socket.data.role !== 'host' || !isHostSocketAuthorized(socket)) return;
    const rid = roomId || (socket.data && socket.data.roomId) || 'room-ssiro-01';
    const room = getOrCreateRoom(rid);
    if (typeof visible === 'boolean') room.poll.visible = visible;
    if (typeof question === 'string' && question.trim()) room.poll.question = question.trim();
    if (typeof optA === 'string' && optA.trim()) room.poll.optA = optA.trim();
    if (typeof optB === 'string' && optB.trim()) room.poll.optB = optB.trim();
    io.to(rid).emit('poll:update', serializeRoomPoll(room));
  });

  socket.on('poll:reset', ({ roomId } = {}) => {
    if (socket.data.role !== 'host' || !isHostSocketAuthorized(socket)) return;
    const rid = roomId || (socket.data && socket.data.roomId) || 'room-ssiro-01';
    const room = getOrCreateRoom(rid);
    room.poll.voters.clear();
    room.poll.votesA = 0;
    room.poll.votesB = 0;
    room.poll.chatVotes = 0;
    room.poll.webVotes = 0;
    room.poll.lastVoterText = '';
    io.to(rid).emit('poll:update', serializeRoomPoll(room));
  });

  socket.on('poll:cast', ({ roomId, voterId, name, side, source } = {}) => {
    const rid = roomId || (socket.data && socket.data.roomId) || 'room-ssiro-01';
    const room = getOrCreateRoom(rid);
    const key = voterId || ('sock_' + socket.id);
    const resVote = castRoomVote(room, key, side, source || 'web', name || 'Participant');
    if (resVote.changed) {
      io.to(rid).emit('poll:update', resVote.state);
    }
  });

  socket.on('guest:join-room', ({ roomId, guestId } = {}) => {
    const rid = String(roomId || 'room-ssiro-01').slice(0, 80);
    guestId = String(guestId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    if (!guestId) return;
    if (socket.data && socket.data.role === 'host') return;
    try {
      const pk = rid + '|' + guestId;
      if (pendingGuestLeaves.has(pk)) {
        clearTimeout(pendingGuestLeaves.get(pk));
        pendingGuestLeaves.delete(pk);
        socket.to(rid).emit('studio:signal', { type: 'guest:back', from: 'guest', roomId: rid, guestId });
      }
    } catch (e) {}
    socket.data.role = 'guest';
    socket.data.roomId = rid;
    socket.data.guestId = guestId;
    socket.join(rid);
    guestSocketIds.set(rid + '|' + guestId, socket.id);
    const room = getOrCreateRoom(rid);
    socket.emit('guest:joined', { roomId: rid, guestId, clientIp });
    if (room.flaggedGpsEmails.length || room.requireAllGps || room.requireGoogleAuth) {
      socket.emit('studio:signal', {
        type: 'host:gps-flags',
        from: 'host',
        roomId: rid,
        emails: room.flaggedGpsEmails,
        requireAllGps: Boolean(room.requireAllGps),
        requireGoogleAuth: Boolean(room.requireGoogleAuth)
      });
    }
    if (room.hostSocketId) {
      socket.emit('studio:signal', { type: 'host:hello', from: 'host', roomId: rid });
    }
  });

  socket.on('studio:signal', async data => {
    if (!data || typeof data !== 'object' || !data.roomId) return;
    const sigType = String(data.type || '');
    const senderIsHost = socket.data && socket.data.role === 'host' && isHostSocketAuthorized(socket);
    const senderIsGuest = Boolean(socket.data && socket.data.role === 'guest' && socket.data.guestId);
    // Signals only travel inside the room this socket joined, and the server stamps who sent them,
    // so a guest can never pose as the host or as another guest.
    if (!senderIsHost && !senderIsGuest) return;
    if (String(data.roomId) !== String(socket.data.roomId || '')) return;
    if (senderIsHost) {
      data.from = 'host';
    } else {
      data.from = 'guest';
      data.guestId = socket.data.guestId;
      if (data.guest && typeof data.guest === 'object') data.guest.id = socket.data.guestId;
    }
    // Only the real host may send host:* signals (state, gps flags, hello...). Guests cannot impersonate the host.
    if ((sigType.startsWith('host:') || sigType === 'stage:sync' || sigType === 'webrtc:offer') && !senderIsHost) return;
    // A guest may only update / leave as itself.
    if ((sigType === 'guest:update' || sigType === 'guest:leave') && !senderIsHost) {
      if (!socket.data || socket.data.role !== 'guest' || String(data.guestId || '') !== String(socket.data.guestId || '')) return;
    }
    const room = getOrCreateRoom(data.roomId);

    if (data.type === 'host:gps-flags') {
      if (Array.isArray(data.emails)) {
        room.flaggedGpsEmails = data.emails.map(e => String(e || '').trim().toLowerCase()).filter(Boolean);
      }
      if (typeof data.requireAllGps === 'boolean') {
        room.requireAllGps = data.requireAllGps;
      }
      if (typeof data.requireGoogleAuth === 'boolean') {
        room.requireGoogleAuth = data.requireGoogleAuth;
      }
    } else if (data.type === 'guest:ping-flags') {
      if (room.flaggedGpsEmails.length || room.requireAllGps || room.requireGoogleAuth) {
        socket.emit('studio:signal', {
          type: 'host:gps-flags',
          from: 'host',
          roomId: data.roomId,
          emails: room.flaggedGpsEmails,
          requireAllGps: Boolean(room.requireAllGps),
          requireGoogleAuth: Boolean(room.requireGoogleAuth)
        });
      }
      if (room.hostSocketId) {
        socket.emit('studio:signal', { type: 'host:hello', from: 'host', roomId: data.roomId });
      }
    } else if (data.type === 'guest:join' && data.guest && data.guest.id) {
      const g = data.guest;
      // Guests type these themselves: strip anything that could become markup on the host screen.
      const clean = (v, n) => String(v == null ? '' : v).replace(/[<>"'`\u0000-\u001f]/g, '').trim().slice(0, n);
      g.name = clean(g.name, 40) || 'Guest';
      g.role = clean(g.role, 40);
      g.email = clean(g.email, 120);
      g.id = clean(g.id, 64);
      const proof = verifyGoogleProofToken(g.googleVerifiedToken, g.email);
      g.googleVerified = Boolean(proof);
      if (proof) {
        g.email = proof.email;
      }
      delete g.googleVerifiedToken;
      const hasGoogleClient = Boolean(readEncryptedVault().googleClientId);
      if (room.requireGoogleAuth && hasGoogleClient && !g.googleVerified) {
        socket.emit('studio:signal', {
          type: 'guest:rejected',
          from: 'server',
          roomId: data.roomId,
          reason: 'Verified Google Sign-In is required by the Host to join this studio.'
        });
        return;
      }
      const geo = await lookupIpGeo(clientIp);
      const visitKey = String(g.email || geo.wanIp || geo.ip || g.id).toLowerCase();
      const visits = (callerVisitCounter.get(visitKey) || 0) + 1;
      callerVisitCounter.set(visitKey, visits);

      const sockHeaders = (socket.handshake && socket.handshake.headers) || {};
      const hist = recordCallerIdentityHistory({
        uid: g.telemetry && g.telemetry.guestUid,
        email: g.email,
        ip: geo.ip,
        wanIp: geo.wanIp,
        name: g.name
      });

      g.ip = geo.isLocal && g.ip && !['Detecting...', 'Local P2P', '127.0.0.1'].includes(g.ip) ? g.ip : (geo.wanIp || geo.ip);
      g.isp = (!g.isp || g.isp === 'WebRTC Direct') ? geo.isp : g.isp;
      g.city = (!g.city || g.city === 'India' || g.city === 'Unknown' || g.city.startsWith('Local Studio')) ? (geo.city || g.city) : g.city;
      g.vpnFlag = Boolean(g.vpnFlag || geo.vpnFlag);
      g.visitCount = Math.max(visits, hist.totalVisits || 1);
      g.telemetry = Object.assign({}, g.telemetry || {}, {
        ip: geo.ip,
        wanIp: geo.wanIp || (g.telemetry && g.telemetry.wanIp) || '',
        isLocal: Boolean(geo.isLocal),
        isp: g.isp,
        asn: (g.telemetry && g.telemetry.asn) || geo.asn,
        country: (g.telemetry && g.telemetry.country) || geo.country || '',
        countryCode: (g.telemetry && g.telemetry.countryCode) || geo.countryCode || '',
        region: (g.telemetry && g.telemetry.region) || geo.region || '',
        district: (g.telemetry && g.telemetry.district) || geo.district || '',
        city: g.city,
        postal: (g.telemetry && g.telemetry.postal) || geo.postal || '',
        ipTimezone: (g.telemetry && g.telemetry.ipTimezone && g.telemetry.ipTimezone !== 'Unknown') ? g.telemetry.ipTimezone : geo.timezone,
        isMobileConn: Boolean(geo.isMobile),
        vpnFlag: g.vpnFlag,
        acceptLanguage: String(sockHeaders['accept-language'] || '').split(',')[0] || '',
        userAgent: String(sockHeaders['user-agent'] || '').slice(0, 180),
        joinedAt: new Date().toISOString(),
        firstUsedName: hist.firstUsedName,
        knownNames: hist.knownNames,
        knownEmails: hist.knownEmails,
        aliasChanged: hist.aliasChanged,
        visitCount: g.visitCount
      });

      const emailLower = String(g.email || '').trim().toLowerCase();
      if (room.requireAllGps || (emailLower && room.flaggedGpsEmails.includes(emailLower))) {
        g.gpsGate = true;
      }

      if (!room.guests.has(g.id) && room.guests.size >= MAX_GUESTS) {
        // A seat held for a guest who already left (phone closed, other browser) is freed for the new guest.
        for (const oldId of room.guests.keys()) {
          const opk = data.roomId + '|' + oldId;
          if (pendingGuestLeaves.has(opk)) {
            clearTimeout(pendingGuestLeaves.get(opk));
            pendingGuestLeaves.delete(opk);
            room.guests.delete(oldId);
            guestSocketIds.delete(opk);
            if (room.hostSocketId) io.to(room.hostSocketId).emit('studio:signal', { type: 'guest:leave', from: 'guest', roomId: data.roomId, guestId: oldId });
            break;
          }
        }
      }
      if (!room.guests.has(g.id) && room.guests.size >= MAX_GUESTS) {
        socket.emit('studio:signal', {
          type: 'guest:rejected',
          from: 'server',
          roomId: data.roomId,
          reason: `Studio is full (max ${MAX_GUESTS} guests). Please try again later.`
        });
        return;
      }
      room.guests.set(g.id, g);

      // Keep full telemetry strictly Host-Only; never leak IP/PIN/email/aliases to other callers
      if (room.hostSocketId) {
        io.to(room.hostSocketId).emit('studio:signal', data);
      }
      return;
    } else if (data.type === 'guest:update' && data.guestId && room.guests.has(data.guestId)) {
      const existing = room.guests.get(data.guestId);
      if (typeof data.micOn === 'boolean') existing.micOn = data.micOn;
      if (typeof data.camOn === 'boolean') existing.camOn = data.camOn;
    } else if (data.type === 'guest:leave' && data.guestId) {
      room.guests.delete(data.guestId);
    }

    if (senderIsHost) {
      // Host -> one guest (offer, ICE, mute, kick, private chat...) goes only to that guest; the rest is for everyone.
      if (data.targetId) {
        const sid = guestSocketIds.get(data.roomId + '|' + String(data.targetId));
        if (sid) io.to(sid).emit('studio:signal', data);
      } else {
        socket.to(data.roomId).emit('studio:signal', data);
      }
    } else if (room.hostSocketId) {
      // Guest -> host only: other guests never see a guest's answers, ICE (IP addresses) or chat.
      io.to(room.hostSocketId).emit('studio:signal', data);
    }
  });

  socket.on('disconnect', () => {
    try { if (socket.data && socket.data.isoStreams) { for (const w of socket.data.isoStreams.values()) { try { w.end(); } catch (e) {} } socket.data.isoStreams.clear(); } } catch (e) {}
    const { role, roomId, guestId } = socket.data || {};
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    if (role === 'guest' && guestId) {
      // A phone that dims its screen drops the socket for a moment: keep the guest for 5 min so they can come back
      // on the same seat (stage position, mic and camera settings) instead of vanishing from the host.
      const pk = roomId + '|' + guestId;
      socket.to(roomId).emit('studio:signal', { type: 'guest:away', from: 'guest', roomId, guestId });
      if (pendingGuestLeaves.has(pk)) clearTimeout(pendingGuestLeaves.get(pk));
      pendingGuestLeaves.set(pk, setTimeout(() => {
        pendingGuestLeaves.delete(pk);
        room.guests.delete(guestId);
        io.to(roomId).emit('studio:signal', { type: 'guest:leave', from: 'guest', roomId, guestId });
      }, 300000));
    } else if (role === 'host' && room.hostSocketId === socket.id) {
      room.hostSocketId = null;
      stopFfmpegRoom(roomId);
      stopFfmpegRoom(roomId + '#v');
      if (activeYoutubeChatPollers.has(roomId)) {
        clearInterval(activeYoutubeChatPollers.get(roomId));
        activeYoutubeChatPollers.delete(roomId);
      }
      if (activeRecordingStreams.has(roomId)) {
        try { activeRecordingStreams.get(roomId).stream.end(); } catch (e) {}
        activeRecordingStreams.delete(roomId);
      }
    }
  });
});

const pendingGuestLeaves = new Map();
const guestSocketIds = new Map();

function startServer(port = PORT) {
  return new Promise(resolve => {
    server.listen(port, () => {
      console.log(`\n🚀 SSIRO Studio Signaling & Multi-RTMP Engine running at http://localhost:${port}`);
      console.log(`   Host Cockpit : http://localhost:${port}/host`);
      console.log(`   Guest Link   : http://localhost:${port}/join/room-ssiro-01\n`);
      startTunnel(port);
      resolve({ app, server, io, port });
    });
  });
}

if (require.main === module) {
  startServer(PORT);
}

module.exports = { app, server, io, startServer };