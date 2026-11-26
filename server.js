const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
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
app.use(express.static(__dirname, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store');
    }
  }
}));

// Create HTTP server instance early so both app and Socket.io bind cleanly
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 1e8 // Allow high-bitrate WebM video chunks for RTMP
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
const callerVisitCounter = new Map();
const activeFfmpegProcesses = new Map();
const activeYoutubeChatPollers = new Map();
const activeRecordingStreams = new Map();

const RECORDINGS_DIR = path.join(process.env.HISTOFY_DATA_DIR || __dirname, 'recordings');
function ensureRecordingsDir() {
  try {
    if (!fs.existsSync(RECORDINGS_DIR)) fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
  } catch (e) {}
}

const MEMES_DIR = path.join(process.env.HISTOFY_DATA_DIR || __dirname, 'memes');
function ensureMemesDir() {
  try {
    if (!fs.existsSync(MEMES_DIR)) fs.mkdirSync(MEMES_DIR, { recursive: true });
  } catch (e) {}
}

const ASSETS_DIR = path.join(process.env.HISTOFY_DATA_DIR || __dirname, 'assets');
function ensureAssetsDir() {
  try {
    if (!fs.existsSync(ASSETS_DIR)) fs.mkdirSync(ASSETS_DIR, { recursive: true });
  } catch (e) {}
}

const PIN_CONFIG_FILE = path.join(ASSETS_DIR, 'host_security.json');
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
  try {
    fs.writeFileSync(PIN_CONFIG_FILE, JSON.stringify({ pin: String(pin || '').trim() }));
  } catch (e) {}
}

function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      hostSocketId: null,
      flaggedGpsEmails: [],
      guests: new Map(),
      liveChatId: null,
      nextPageToken: null
    });
  }
  return rooms.get(roomId);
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

async function lookupIpGeo(rawIp) {
  const ip = normalizeIp(rawIp);
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';

  if (isLocalOrPrivateIp(ip)) {
    return {
      ip,
      isp: 'Local Studio Network (LAN)',
      asn: 'LOCAL',
      city: 'Local Studio (LAN)',
      postal: '',
      timezone: localTz,
      vpnFlag: false,
      isLocal: true
    };
  }

  if (ipGeoCache.has(ip)) {
    return ipGeoCache.get(ip);
  }

  let info = {
    ip,
    isp: 'Direct Broadband',
    asn: '',
    city: 'Unknown',
    postal: '',
    timezone: 'Unknown',
    vpnFlag: false,
    isLocal: false
  };

  try {
    const fetchFn = await getFetchInstance();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const resp = await fetchFn(
      `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,countryCode,regionName,city,zip,timezone,isp,org,as,proxy,hosting`,
      { signal: controller.signal }
    );
    clearTimeout(timer);
    if (resp.ok) {
      const d = await resp.json();
      if (d && d.status === 'success') {
        info = {
          ip,
          isp: d.org || d.isp || 'Direct Broadband',
          asn: d.as ? String(d.as).split(' ')[0] : '',
          city: [d.city, d.regionName, d.countryCode].filter(Boolean).join(', ') || 'Unknown',
          postal: d.zip || '',
          timezone: d.timezone || 'Unknown',
          vpnFlag: Boolean(d.proxy || d.hosting),
          isLocal: false
        };
      }
    }
  } catch (err) {
    // Graceful fallback if offline or API timed out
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

app.get('/api/system-status', (req, res) => {
  res.json({
    ok: true,
    port: PORT,
    nodeVersion: process.version,
    ffmpegPath: FFMPEG_BIN,
    ffmpegAvailable: Boolean(ffmpegReady),
    encoder: detectedVideoEncoder,
    recordingsDir: RECORDINGS_DIR
  });
});

app.get('/api/recordings', (req, res) => {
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

app.get('/recordings/:name', (req, res) => {
  const safeName = path.basename(String(req.params.name || ''));
  if (!safeName || !/\.(webm|mp4|png)$/i.test(safeName)) {
    return res.status(400).send('Invalid file name');
  }
  const full = path.join(RECORDINGS_DIR, safeName);
  if (!fs.existsSync(full)) return res.status(404).send('Recording not found');
  res.sendFile(full);
});

app.delete('/api/recordings/:name', (req, res) => {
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

app.get('/api/memes', (req, res) => {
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

app.post('/api/memes/upload', (req, res) => {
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

app.post('/api/memes/import-url', async (req, res) => {
  ensureMemesDir();
  try {
    const { url, title } = req.body || {};
    if (!url) return res.status(400).json({ ok: false, error: 'URL is required' });
    let parsed;
    try { parsed = new URL(String(url).trim()); } catch (e) { return res.status(400).json({ ok: false, error: 'Invalid URL' }); }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return res.status(400).json({ ok: false, error: 'Only http/https URLs allowed' });
    }
    const hostLow = parsed.hostname.toLowerCase();
    if (hostLow === 'localhost' || hostLow === '127.0.0.1' || hostLow.startsWith('192.168.') || hostLow.startsWith('10.')) {
      return res.status(400).json({ ok: false, error: 'Local network URLs cannot be imported' });
    }

    const fetchFn = await getFetchInstance();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const resp = await fetchFn(parsed.toString(), {
      signal: controller.signal,
      headers: { 'User-Agent': 'TheHistoFy-Studio-Pro/1.0' }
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

app.delete('/api/memes/:name', (req, res) => {
  const safeName = path.basename(String(req.params.name || ''));
  if (!safeName) return res.status(400).json({ ok: false });
  const full = path.join(MEMES_DIR, safeName);
  if (fs.existsSync(full)) {
    try { fs.unlinkSync(full); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }
  res.json({ ok: true });
});

app.post('/api/memes/fetch-online', async (req, res) => {
  try {
    const { query, provider, apiKey, feedUrl } = req.body || {};
    const q = String(query || '').trim();
    const fetchFn = await getFetchInstance();
    const results = [];

    // 1. Custom JSON Feed URL (User-managed or community curated meme feed)
    if (provider === 'custom' && feedUrl) {
      const r = await fetchFn(feedUrl, { headers: { 'User-Agent': 'TheHistoFy-Studio-Pro/1.0' } });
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
          const wr = await fetchFn(wUrl, { headers: { 'User-Agent': 'TheHistoFy-Studio-Pro/1.0' } });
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
          const ir = await fetchFn('https://api.imgflip.com/get_memes', { headers: { 'User-Agent': 'TheHistoFy-Studio-Pro/1.0' } });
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
      const wr = await fetchFn(wUrl, { headers: { 'User-Agent': 'TheHistoFy-Studio-Pro/1.0' } });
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
        error: `Online feed returned HTTP ${rr.status}. आप फ्री GIPHY/Tenor API Key या Custom Feed URL भी इस्तेमाल कर सकते हैं।`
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
  res.json(Object.assign({ ok: true }, geo));
});

// -------------------- PERMANENT STUDIO ASSETS & SECURITY PIN APIs --------------------
const ASSET_EXT_RE = /\.(png|jpg|jpeg|webp|svg|gif)$/i;

app.get('/api/assets', (req, res) => {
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

app.post('/api/assets/upload', (req, res) => {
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

app.delete('/api/assets/:name', (req, res) => {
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
  res.json({ ok: true, hasPin: Boolean(pin), isLocal });
});

app.post('/api/security/host-pin', (req, res) => {
  const { pin, currentPin } = req.body || {};
  const existing = readHostPin();
  if (existing && String(currentPin || '').trim() !== existing) {
    return res.status(403).json({ ok: false, error: 'मौजूदा Host PIN गलत है' });
  }
  const cleanNew = String(pin || '').trim().slice(0, 12);
  saveHostPin(cleanNew);
  res.json({ ok: true, hasPin: Boolean(cleanNew) });
});

app.post('/api/security/verify-pin', (req, res) => {
  const existing = readHostPin();
  if (!existing) return res.json({ ok: true, valid: true });
  const provided = String((req.body && req.body.pin) || '').trim();
  res.json({ ok: true, valid: provided === existing });
});

app.get('/host', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'host_studio.html'));
});

app.get('/join/:roomId', (req, res) => {
  const roomId = encodeURIComponent(req.params.roomId || 'room-histofy-01');
  const serverOrigin = encodeURIComponent(`${req.protocol}://${req.get('host')}`);
  res.redirect(`/index.html?room=${roomId}&server=${serverOrigin}`);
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
app.post('/api/youtube/connect-chat', async (req, res) => {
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

    const targetRoomId = roomId || 'room-histofy-01';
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

app.post('/api/youtube/disconnect-chat', (req, res) => {
  const targetRoomId = (req.body && req.body.roomId) || 'room-histofy-01';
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
    if (!room || !room.liveChatId || !room.youtubeApiKey) {
      clearInterval(timer);
      activeYoutubeChatPollers.delete(roomId);
      return;
    }
    try {
      let url = `https://www.googleapis.com/youtube/v3/liveChat/messages?liveChatId=${encodeURIComponent(room.liveChatId)}&part=snippet,authorDetails&key=${encodeURIComponent(room.youtubeApiKey)}`;
      if (room.nextPageToken) url += `&pageToken=${encodeURIComponent(room.nextPageToken)}`;
      
      const fetchFn = await getFetchInstance();
      const r = await fetchFn(url);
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
  socket.on('stream:start', ({ roomId, targets, fps, res, forceCpu } = {}) => {
    const rid = roomId || 'room-histofy-01';
    socket.data.roomId = rid;
    // Clean up any stale FFmpeg process for this room
    if (activeFfmpegProcesses.has(rid)) {
      try {
        const oldProc = activeFfmpegProcesses.get(rid);
        if (oldProc && oldProc.stdin) oldProc.stdin.end();
      } catch (e) {}
      activeFfmpegProcesses.delete(rid);
    }

    if (!Array.isArray(targets) || targets.length === 0) {
      socket.emit('stream:error', { error: 'No RTMP destinations selected.' });
      return;
    }

    // Build FFmpeg tee output string: [f=flv:onfail=ignore]rtmp1|[f=flv:onfail=ignore]rtmp2|...
    const cleanTargets = targets.filter(t => t && t.url && String(t.url).trim());
    const teeOutputs = cleanTargets
      .map(t => `[f=flv:onfail=ignore]${String(t.url).trim()}`)
      .join('|');

    if (!teeOutputs) {
      socket.emit('stream:error', { error: 'Valid RTMP destination URL or Stream Key required.' });
      return;
    }

    const streamFps = fps || 30;
    const streamHeight = res || 720;
    const streamWidth = Math.round(streamHeight * (16 / 9));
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
      '-s', `${streamWidth}x${streamHeight}`,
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
      activeFfmpegProcesses.set(rid, ffmpeg);

      if (ffmpeg.stdin) {
        ffmpeg.stdin.on('error', () => {});
      }

      socket.emit('stream:started', {
        targetsCount: cleanTargets.length,
        encoder: useEncoder,
        resolution: `${streamWidth}x${streamHeight}`,
        fps: streamFps
      });

      ffmpeg.stderr.on('data', data => {
        const msg = data.toString();
        const fpsMatch = msg.match(/fps=\s*([\d.]+)/);
        const brMatch = msg.match(/bitrate=\s*([^\s]+)/);
        const spdMatch = msg.match(/speed=\s*([^\s]+)/);
        const isErr = /error|failed|refused|invalid|broken/i.test(msg);
        if (fpsMatch || isErr) {
          socket.emit('stream:status', {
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
        if (activeFfmpegProcesses.get(rid) === ffmpeg) {
          activeFfmpegProcesses.delete(rid);
        }
        const earlyFail = (code && code !== 0 && (Date.now() - startedAt) < 4500 && useEncoder !== 'libx264');
        if (earlyFail) {
          socket.emit('stream:error', {
            error: `Encoder ${useEncoder} failed early (code ${code}). CPU fallback suggested.`,
            fallbackCpuSuggested: true
          });
        }
        socket.emit('stream:stopped', { code });
      });

      ffmpeg.on('error', err => {
        socket.emit('stream:error', { error: 'FFmpeg execution error: ' + err.message });
      });
    } catch (err) {
      socket.emit('stream:error', { error: 'Could not spawn FFmpeg. Ensure FFmpeg is installed on your PC.' });
    }
  });

  socket.on('stream:chunk', chunk => {
    const rid = socket.data && socket.data.roomId;
    if (rid && activeFfmpegProcesses.has(rid)) {
      const proc = activeFfmpegProcesses.get(rid);
      if (proc && proc.stdin && proc.stdin.writable && proc.stdin.writableLength < 8 * 1024 * 1024) {
        try {
          const buf = Buffer.from(chunk);
          if (buf.length > 0 && buf.length <= 16 * 1024 * 1024) proc.stdin.write(buf);
        } catch (e) {}
      }
    }
  });

  socket.on('stream:stop', ({ roomId } = {}) => {
    const rid = roomId || (socket.data && socket.data.roomId);
    if (rid && activeFfmpegProcesses.has(rid)) {
      try {
        const proc = activeFfmpegProcesses.get(rid);
        if (proc && proc.stdin) proc.stdin.end();
      } catch (e) {}
      activeFfmpegProcesses.delete(rid);
    }
  });

  // Crash-Proof Disk Recording (streams chunks directly to recordings/ folder on PC)
  socket.on('rec:start', ({ roomId, filename } = {}) => {
    const rid = roomId || (socket.data && socket.data.roomId) || 'room-histofy-01';
    socket.data.roomId = rid;
    if (activeRecordingStreams.has(rid)) {
      try { activeRecordingStreams.get(rid).stream.end(); } catch (e) {}
      activeRecordingStreams.delete(rid);
    }
    ensureRecordingsDir();
    const safeBase = path.basename(String(filename || `histofy_rec_${Date.now()}.webm`)).replace(/[^a-zA-Z0-9._-]/g, '_');
    const finalName = /\.(webm|mp4)$/i.test(safeBase) ? safeBase : `${safeBase}.webm`;
    const filePath = path.join(RECORDINGS_DIR, finalName);
    try {
      const ws = fs.createWriteStream(filePath);
      ws.on('error', err => {
        socket.emit('rec:error', { error: err.message });
      });
      activeRecordingStreams.set(rid, { stream: ws, filePath, filename: finalName });
      socket.emit('rec:started', { filename: finalName });
    } catch (err) {
      socket.emit('rec:error', { error: err.message });
    }
  });

  socket.on('rec:chunk', chunk => {
    const rid = socket.data && socket.data.roomId;
    const rec = rid && activeRecordingStreams.get(rid);
    if (rec && rec.stream && rec.stream.writable && rec.stream.writableLength < 12 * 1024 * 1024) {
      try {
        const buf = Buffer.from(chunk);
        if (buf.length > 0 && buf.length <= 16 * 1024 * 1024) rec.stream.write(buf);
      } catch (e) {}
    }
  });

  socket.on('rec:stop', ({ roomId } = {}) => {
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

  socket.on('host:join-room', ({ roomId, flaggedGpsEmails } = {}) => {
    const rid = roomId || 'room-histofy-01';
    socket.data.role = 'host';
    socket.data.roomId = rid;
    socket.join(rid);
    const room = getOrCreateRoom(rid);
    room.hostSocketId = socket.id;
    if (Array.isArray(flaggedGpsEmails)) {
      room.flaggedGpsEmails = flaggedGpsEmails.map(e => String(e || '').trim().toLowerCase()).filter(Boolean);
    }
    socket.emit('host:joined', {
      roomId: rid,
      socketId: socket.id,
      existingGuests: Array.from(room.guests.values())
    });
    socket.to(rid).emit('studio:signal', { type: 'host:hello', from: 'host', roomId: rid });
    if (room.flaggedGpsEmails.length) {
      socket.to(rid).emit('studio:signal', {
        type: 'host:gps-flags',
        from: 'host',
        roomId: rid,
        emails: room.flaggedGpsEmails
      });
    }
  });

  socket.on('guest:join-room', ({ roomId, guestId } = {}) => {
    const rid = roomId || 'room-histofy-01';
    socket.data.role = 'guest';
    socket.data.roomId = rid;
    socket.data.guestId = guestId;
    socket.join(rid);
    const room = getOrCreateRoom(rid);
    socket.emit('guest:joined', { roomId: rid, guestId, clientIp });
    if (room.flaggedGpsEmails.length) {
      socket.emit('studio:signal', {
        type: 'host:gps-flags',
        from: 'host',
        roomId: rid,
        emails: room.flaggedGpsEmails
      });
    }
    if (room.hostSocketId) {
      socket.emit('studio:signal', { type: 'host:hello', from: 'host', roomId: rid });
    }
  });

  socket.on('studio:signal', async data => {
    if (!data || !data.roomId) return;
    const room = getOrCreateRoom(data.roomId);

    if (data.type === 'host:gps-flags' && Array.isArray(data.emails)) {
      room.flaggedGpsEmails = data.emails.map(e => String(e || '').trim().toLowerCase()).filter(Boolean);
    } else if (data.type === 'guest:ping-flags') {
      if (room.flaggedGpsEmails.length) {
        socket.emit('studio:signal', {
          type: 'host:gps-flags',
          from: 'host',
          roomId: data.roomId,
          emails: room.flaggedGpsEmails
        });
      }
      if (room.hostSocketId) {
        socket.emit('studio:signal', { type: 'host:hello', from: 'host', roomId: data.roomId });
      }
    } else if (data.type === 'guest:join' && data.guest && data.guest.id) {
      const geo = await lookupIpGeo(clientIp);
      const visitKey = String(data.guest.email || geo.ip || data.guest.id).toLowerCase();
      const visits = (callerVisitCounter.get(visitKey) || 0) + 1;
      callerVisitCounter.set(visitKey, visits);

      const g = data.guest;
      g.ip = geo.isLocal && g.ip && !['Detecting...', 'Local P2P', '127.0.0.1'].includes(g.ip) ? g.ip : geo.ip;
      g.isp = (!g.isp || g.isp === 'WebRTC Direct') ? geo.isp : g.isp;
      g.city = (!g.city || g.city === 'India' || g.city === 'Unknown') ? geo.city : g.city;
      g.vpnFlag = Boolean(g.vpnFlag || geo.vpnFlag);
      g.visitCount = visits;
      g.telemetry = Object.assign({}, g.telemetry || {}, {
        ip: g.ip,
        isp: g.isp,
        asn: (g.telemetry && g.telemetry.asn) || geo.asn,
        city: g.city,
        postal: (g.telemetry && g.telemetry.postal) || geo.postal,
        ipTimezone: (g.telemetry && g.telemetry.ipTimezone && g.telemetry.ipTimezone !== 'Unknown') ? g.telemetry.ipTimezone : geo.timezone,
        vpnFlag: g.vpnFlag,
        visitCount: visits
      });

      const emailLower = String(g.email || '').trim().toLowerCase();
      if (emailLower && room.flaggedGpsEmails.includes(emailLower)) {
        g.gpsGate = true;
      }

      room.guests.set(g.id, g);
    } else if (data.type === 'guest:update' && data.guestId && room.guests.has(data.guestId)) {
      const existing = room.guests.get(data.guestId);
      if (typeof data.micOn === 'boolean') existing.micOn = data.micOn;
      if (typeof data.camOn === 'boolean') existing.camOn = data.camOn;
    } else if (data.type === 'guest:leave' && data.guestId) {
      room.guests.delete(data.guestId);
    }

    socket.to(data.roomId).emit('studio:signal', data);
  });

  socket.on('disconnect', () => {
    const { role, roomId, guestId } = socket.data || {};
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    if (role === 'guest' && guestId) {
      room.guests.delete(guestId);
      socket.to(roomId).emit('studio:signal', { type: 'guest:leave', from: 'guest', roomId, guestId });
    } else if (role === 'host' && room.hostSocketId === socket.id) {
      room.hostSocketId = null;
      if (activeFfmpegProcesses.has(roomId)) {
        try { 
          const proc = activeFfmpegProcesses.get(roomId);
          if (proc && proc.stdin) proc.stdin.end(); 
        } catch (e) {}
        activeFfmpegProcesses.delete(roomId);
      }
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

function startServer(port = PORT) {
  return new Promise(resolve => {
    server.listen(port, () => {
      console.log(`\n🚀 TheHistoFy Studio Pro Signaling & Multi-RTMP Engine running at http://localhost:${port}`);
      console.log(`   Host Cockpit : http://localhost:${port}/host`);
      console.log(`   Guest Link   : http://localhost:${port}/join/room-histofy-01\n`);
      resolve({ app, server, io, port });
    });
  });
}

if (require.main === module) {
  startServer(PORT);
}

module.exports = { app, server, io, startServer };