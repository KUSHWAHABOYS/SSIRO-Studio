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
app.use(express.json());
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

app.get('/api/telemetry/client-info', async (req, res) => {
  const clientIp = extractClientIp(req);
  const geo = await lookupIpGeo(clientIp);
  res.json(Object.assign({ ok: true }, geo));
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
      if (!r.ok) return;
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
  socket.on('stream:start', ({ roomId, targets, fps, res } = {}) => {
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

    const encoderArgs = detectedVideoEncoder === 'libx264'
      ? ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency']
      : ['-c:v', detectedVideoEncoder];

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
      const ffmpeg = spawn(FFMPEG_BIN, ffmpegArgs);
      activeFfmpegProcesses.set(rid, ffmpeg);

      if (ffmpeg.stdin) {
        ffmpeg.stdin.on('error', () => {});
      }

      socket.emit('stream:started', {
        targetsCount: cleanTargets.length,
        encoder: detectedVideoEncoder,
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
            encoder: detectedVideoEncoder,
            isError: isErr
          });
        }
      });

      ffmpeg.on('close', code => {
        if (activeFfmpegProcesses.get(rid) === ffmpeg) {
          activeFfmpegProcesses.delete(rid);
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
      if (proc && proc.stdin && proc.stdin.writable) {
        try {
          proc.stdin.write(Buffer.from(chunk));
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
    if (rec && rec.stream && rec.stream.writable) {
      try { rec.stream.write(Buffer.from(chunk)); } catch (e) {}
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