const path = require('path');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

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
  const forwarded = headers['x-forwarded-for'] || headers['x-real-ip'];
  if (forwarded) {
    const list = Array.isArray(forwarded) ? forwarded[0] : String(forwarded).split(',')[0];
    return list.trim();
  }
  return (socketOrReq.handshake && socketOrReq.handshake.address) || 
         (req.socket && req.socket.remoteAddress) || 
         '127.0.0.1';
}

// -------------------- ROUTES --------------------
app.get('/host', (req, res) => {
  res.sendFile(path.join(__dirname, 'host_studio.html'));
});

app.get('/join/:roomId', (req, res) => {
  const roomId = encodeURIComponent(req.params.roomId || 'room-histofy-01');
  const serverOrigin = encodeURIComponent(`${req.protocol}://${req.get('host')}`);
  res.redirect(`/index.html?room=${roomId}&server=${serverOrigin}`);
});

// YouTube Live Chat Polling Endpoint (Direct YouTube Data API v3 integration)
app.post('/api/youtube/connect-chat', async (req, res) => {
  try {
    const { videoId, apiKey, roomId } = req.body || {};
    const key = apiKey || YOUTUBE_API_KEY;
    if (!videoId) return res.status(400).json({ ok: false, error: 'Video ID is required' });
    if (!key) return res.status(400).json({ ok: false, error: 'YouTube API Key is required' });

    // Step 1: Retrieve active liveChatId for the broadcast video
    const fetchFn = await getFetchInstance();
    const vidResp = await fetchFn(`https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(key)}`);
    if (!vidResp.ok) return res.status(vidResp.status).json({ ok: false, error: 'Failed to query YouTube API' });
    const vidData = await vidResp.json();
    const item = vidData.items && vidData.items[0];
    const liveChatId = item && item.liveStreamingDetails && item.liveStreamingDetails.activeLiveChatId;

    if (!liveChatId) {
      return res.status(404).json({ ok: false, error: 'Active live chat not found for this video. Make sure the broadcast is scheduled/live with live chat enabled.' });
    }

    const targetRoomId = roomId || 'room-histofy-01';
    const room = getOrCreateRoom(targetRoomId);
    room.liveChatId = liveChatId;
    room.youtubeApiKey = key;

    // Start background polling if not already running for this room
    startYtChatPoller(targetRoomId);

    return res.json({ ok: true, liveChatId });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Error connecting to YouTube Live Chat' });
  }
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

    if (!Array.isArray(targets) || targets.length === 0) return;

    // Build FFmpeg tee output string: [f=flv]rtmp1|[f=flv]rtmp2|...
    const teeOutputs = targets
      .filter(t => t && t.url)
      .map(t => `[f=flv:onfail=ignore]${t.url}`)
      .join('|');

    if (!teeOutputs) return;

    const streamFps = fps || 30;
    const streamHeight = res || 1080;
    const streamWidth = Math.round(streamHeight * (16 / 9));

    // Robust broadcast-grade arguments for Multi-RTMP push to YouTube, Facebook, X, etc.
    const ffmpegArgs = [
      '-re',
      '-i', 'pipe:0', // Read WebM video/audio stream from browser stdin
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-tune', 'zerolatency',
      '-b:v', streamHeight >= 1080 ? '4500k' : '2500k',
      '-maxrate', streamHeight >= 1080 ? '5000k' : '3000k',
      '-bufsize', '6000k',
      '-pix_fmt', 'yuv420p',
      '-g', String(streamFps * 2), // Strict 2-second Keyframe Interval required by YouTube / FB Live
      '-r', String(streamFps),
      '-s', `${streamWidth}x${streamHeight}`,
      '-c:a', 'aac',
      '-b:a', '160k',
      '-ar', '44100',
      '-f', 'tee',
      '-map', '0:v',
      '-map', '0:a?',
      teeOutputs
    ];

    try {
      const ffmpeg = spawn('ffmpeg', ffmpegArgs);
      activeFfmpegProcesses.set(rid, ffmpeg);

      ffmpeg.stderr.on('data', data => {
        const msg = data.toString();
        if (msg.includes('frame=') || msg.includes('fps=') || msg.includes('speed=') || msg.includes('Error')) {
          socket.emit('stream:status', { message: msg.slice(0, 120), isError: msg.includes('Error') });
        }
      });

      ffmpeg.on('close', code => {
        activeFfmpegProcesses.delete(rid);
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

  socket.on('host:join-room', ({ roomId, flaggedGpsEmails } = {}) => {
    const rid = roomId || 'room-histofy-01';
    socket.data.role = 'host';
    socket.data.roomId = rid;
    socket.join(rid);
    const room = getOrCreateRoom(rid);
    room.hostSocketId = socket.id;
    if (Array.isArray(flaggedGpsEmails)) {
      room.flaggedGpsEmails = flaggedGpsEmails;
    }
    socket.emit('host:joined', { roomId: rid, socketId: socket.id });
  });

  socket.on('guest:join-room', ({ roomId, guestId } = {}) => {
    const rid = roomId || 'room-histofy-01';
    socket.data.role = 'guest';
    socket.data.roomId = rid;
    socket.data.guestId = guestId;
    socket.join(rid);
    socket.emit('guest:joined', { roomId: rid, guestId, clientIp });
  });

  socket.on('studio:signal', data => {
    if (!data || !data.roomId) return;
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
    }
  });
});

server.listen(PORT, () => {
  console.log(`\n🚀 TheHistoFy Studio Pro Signaling & Multi-RTMP Engine running at http://localhost:${PORT}`);
  console.log(`   Host Cockpit : http://localhost:${PORT}/host`);
  console.log(`   Guest Link   : http://localhost:${PORT}/join/room-histofy-01\n`);
});