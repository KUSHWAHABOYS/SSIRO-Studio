# TheHistoFy Studio Pro — Master Software Blueprint & Antigravity Handoff Specification

> **FOR GOOGLE ANTIGRAVITY AGENT (READ THIS ENTIRE FILE FIRST):**
> Before writing or editing any code, you MUST read this entire blueprint and inspect every file currently inside this workspace (`TheHistoFy-Studio-Pro`). Then present a clear, structured **Status Audit & Action Plan** to the user (in simple Hindi + English) explaining:
> 1. What is already built and verified.
> 2. What is missing or needs wiring/fixing.
> 3. What local prerequisites (Node.js, FFmpeg, Git, GitHub CLI/repo, optional Cloudflared) are needed.
> 4. Wait for the user's confirmation, and then execute **Phase by Phase** until the complete, ready-to-use software is running locally, packaged as a standalone Windows `.exe` (optional/final step), and pushed cleanly to **GitHub**.

---

## 1. Project Vision & Purpose (यह सॉफ्टवेयर क्यों बनाया जा रहा है?)

1. **Primary Goal — ₹0/Month Local-First StreamYard Replacement:**
   - Replace expensive cloud studios like StreamYard (₹2,000–₹4,000/month) with a **100% local, zero-lag, broadcast-grade live streaming studio** running directly on the creator's own PC/Laptop.
   - **100% Data Privacy:** All Stream Keys (YouTube, Facebook, X, Custom RTMP), YouTube API keys, local recordings, slides, and guest metadata stay strictly on the user's own machine.
2. **Commercial / Self-Managed Product Model (BYOK — Bring Your Own Keys):**
   - In the future, this software can be distributed/sold as a **built-in standalone desktop app (`.exe`)** on a one-time license model.
   - The seller provides the ready-to-use software + built-in visual **Setup Guide / Usage Chart**.
   - Every user enters their own YouTube/Facebook Stream Keys, their own free YouTube Data API v3 Key, and uses their own PC/internet—keeping the creator's recurring server cost at **₹0**.

---

## 2. Current Workspace Files & Immediate Cleanup (STEP 0)

The user exported 3 core files into this folder. Because of browser export naming, they may currently have long filenames:
- `thehistofy_studio_pro_master_broadcast_cockpit.html` → **Rename to `host_studio.html`**
- `thehistofy_studio_guest_experience.html` → **Rename to `index.html`**
- `thehistofy_studio_pro_webrtc_signaling_security....js` → **Rename to `server.js`**

### Mandatory Pre-Flight Cleanup Tasks for Antigravity:
1. Rename the 3 files above to `host_studio.html`, `index.html`, and `server.js`.
2. Inspect the very top and bottom lines of all 3 files and **strip any stray markdown code fences** (e.g., triple backticks like ````html` or ````javascript`) if present.
3. Initialize Git (`git init`), create a proper `.gitignore` (`node_modules/`, `dist/`, `.env`, `*.log`), and make an initial backup commit (`"Initial backup: working UI & server skeleton"`) **before making any edits**.
4. Create `package.json` with `express`, `cors`, and `socket.io` (plus start scripts), run `npm install`, start `server.js`, and verify in a real browser that:
   - `http://localhost:3000/host` loads `host_studio.html` with **ZERO console errors**.
   - `http://localhost:3000/join/room-histofy-01` loads `index.html` with **ZERO console errors**.

---

## 3. Strict UI/UX Protection Rules (NON-NEGOTIABLE)

**DO NOT redesign, simplify, or delete ANY existing UI feature, tab, layout, or button in `host_studio.html` or `index.html`.**

### A. Host Broadcast Cockpit (`host_studio.html`) — Must Remain Intact:
- **Strict 16:9 Broadcast Stage (`ResizeObserver`-locked):** Never clips top or bottom. Must maintain a comfortable top margin so speaker tiles never touch the top edge, and a compact Top-Left **`THEHISTOFY LIVE`** logo pill that never overlaps tiles.
- **Top Header:** Editable Broadcast Title, Live Timer pill, `Draft` (Safe Draft), `REC`, `Clip`, Dark/Light Theme toggle, `Dest` (Multi-Destination RTMP manager modal with local key storage), and `Go Live`.
- **All 7 Layouts:**
  1. `Solo`
  2. `Duo`
  3. `VS` (1:1 full-height debate squares + 5 selectable overlapping VS emblem styles: Clash, Shield, Diamond, Fire, Cyber + VS Turn Timer)
  4. `Grid` (Auto-adjusting 1 to 6+ speakers with mathematical tight packing for `16:9`, `1:1`, and `3:4` tile shapes)
  5. `PPT` (16:9 slide deck + draggable split divider + compact side speaker column respecting selected `16:9` / `1:1` / `3:4` shape)
  6. `PPT Strip` (Cinema presentation with bottom speaker strip)
  7. `Edit Stage` (Smooth pointer-event drag, corner resize, layering, and quick snap presets)
- **Zero-Stretch Smart Push-Up Overlays:** Comments, Super Chats, Custom Banners, and 100% Customizable **Reference/Citation Flash Cards** push the video zone up proportionally without ever stretching video aspect ratios.
- **All 8 Right-Sidebar Tabs:**
  1. `Chat` — ONLY 3 sub-tabs (`Live`, `Super Chat`, `Private`) + `Auto SC Show` + `Sync YT` modal.
  2. `Banners` — Custom banners, `LIVE WIRE` smooth ticker, and customizable Citation Card builder.
  3. `Media` — 16:9 Slides deck + local image upload.
  4. `Style` — Global Hindi + English fonts, Bold/Italic/Size presets, 4 Micro Font Resizers (Name, Role, Badges/Logo, Overlay), Smart Push-Up controls, Strip style/colors/radius, Custom Stage BG & PNG Frame upload.
  5. `Widgets` — VS Debate Turn Timer, 1-Click Broadcast Scenes, Web Audio SFX Soundboard.
  6. `Notes` — Auto-saved private host scratchpad.
  7. `Guests` — **Host-Only** Guest Telemetry Dossier (IP, ISP, Geo-IP, VPN flag, per-guest `Enforce GPS Gate`) — **NEVER display the Host inside the Guest Inspector**.
  8. `Record` — 16:9 Program Canvas Output Monitor + local `.webm` recordings list.
- **Backstage Caller Tray:** Avatar cards with stage `+ / −` pill, mic toggle, LIVE/BACK indicator, Guest Dossier icon, and `+ Invite` card.
- **UX Polish Rules:**
  - Global floating Kebab (`⋮`) menu (`position: fixed`) that never clips and auto-dismisses on outside click, scroll, or `Esc`.
  - **NO irritating toast popups** on the Host screen when clicking normal UI controls/buttons.

### B. Guest Experience App (`index.html`) — Must Remain Clean:
- Simple, non-intimidating 3-field join screen (**Display Name**, **Role**, **Email** — NO scary IP/surveillance warnings). Optional location check appears ONLY if the Host explicitly flagged that guest's email for GPS Gate.
- Green Room (mic level meter, Avatar/Camera toggle, Backstage wait).
- Responsive Mobile + Desktop Live Studio with Slides, Local Video, and Screen Share (`getDisplayMedia`), Read-only YouTube Live Chat, and Two-way Private Chat with Host.
- Silent background telemetry sent only to the Host.

---

## 4. Technical Architecture & How It Works

```text
[Remote Guests (Mobile / PC)]  <── HTTPS via Cloudflare Free Tunnel (₹0) ──>  [Local PC: server.js (Port 3000)]
                                                                                     │
                                                                    WebRTC Signaling + Socket.io
                                                                                     │
                                                                                     ▼
[Host Browser: host_studio.html]
  ├── Receives real WebRTC audio/video from all Guests + Host Cam/Mic
  ├── Composites everything onto 16:9 HTML5 <canvas> (1280x720 / 1920x1080 @ 30fps)
  ├── Mixes Host Mic + On-Stage Guests Audio + SFX via Web Audio API
  ├── Local Recording: MediaRecorder -> saves .webm directly to PC
  └── Live Broadcast: MediaRecorder chunks -> Socket.io -> server.js -> FFmpeg (`tee` muxer)
                                                                           ├── YouTube Live RTMP
                                                                           ├── Facebook Live RTMP
                                                                           └── X / Custom RTMP
```

---

## 5. Complete A-to-Z Execution Roadmap

Execute **one phase at a time**, test in the browser/terminal, commit to Git, and confirm before moving to the next phase:

### Phase 1: Workspace Setup, Verification & Audit Report
- Rename files, clean any stray markdown fences, `git init` + initial commit.
- Create `package.json`, install dependencies, run `node server.js`, and verify both `/host` and `/join/room-histofy-01` load cleanly.
- Give the user a clear audit of what is working vs. what remains.

### Phase 2: Real Live WebRTC Wiring (`host_studio.html` ↔ `server.js` ↔ `index.html`)
- Connect `host_studio.html` to `server.js` via Socket.io (`host:join-room`, `studio:signal`) and real `RTCPeerConnection`.
- When a real guest opens `/join/room-histofy-01` (from another tab, phone on Wi-Fi, or remote internet via Cloudflare Tunnel), their **real live video & audio** appear in the Host's backstage tray and stage.
- Wire real-time Stage Add/Remove, Mute/Unmute, Kick, Private Chat, Ticker sync, and real server-side IP/ISP/Geo/VPN telemetry into the Host-Only Dossier.

### Phase 3: Full 16:9 Program Canvas Compositor + Web Audio Mixer
- Upgrade `programCanvas` in `host_studio.html` so it accurately draws:
  - Live `<video>` elements (Host + Guests) with proper `object-fit: cover` cropping (no stretching).
  - Active layout (`Solo`, `Duo`, `1:1 VS Clash` + chosen VS emblem, `Grid`, `PPT` + slides, `PPT Strip`, `Edit Stage` custom coordinates).
  - Active Comment, Super Chat, Banner, or Citation Card + Custom BG/PNG Frame + Top-Left Logo + UPI Bar + `LIVE WIRE` Ticker.
- Build a Web Audio API mixer combining Host Mic + all on-stage Guest audio streams + SFX Soundboard into one clean audio track for both local `.webm` recording and live RTMP streaming.

### Phase 4: Multi-Destination RTMP (`FFmpeg tee`) + Real YouTube Live Chat API v3
- Wire `Go Live` + `Dest` modal (saving Stream Keys securely in `localStorage`) to stream the composite `MediaRecorder` feed to `server.js` (`stream:start`, `stream:chunk`, `stream:stop`).
- Verify FFmpeg `tee` muxer pushes smoothly to 1 or multiple RTMP targets simultaneously (with hardware encoder detection fallback if available) and displays live FPS/health in the Host bottom dock.
- Wire the `Sync YT` modal to `/api/youtube/connect-chat` so live YouTube comments and Super Chats flow directly into the `Live` and `Super Chat` tabs (triggering `Auto SC` + SFX ding if enabled).

### Phase 5: In-App Setup Guide, 1-Click Local Launcher & Electron `.EXE` Packaging
- Add a clean **"Setup Guide / कैसे इस्तेमाल करें"** modal inside `host_studio.html` with a visual step-by-step chart so any non-technical user can set up their own Stream Keys, YouTube API Key, and Guest Invite Link.
- Create `START_STUDIO.bat` (1-click Windows launcher that starts `server.js`, optionally launches free `cloudflared` tunnel for instant HTTPS guest invite link, and opens `/host`).
- Configure **Electron** (`electron-main.js` + `electron-builder` + `ffmpeg-static`) so the project can be built into a standalone Windows `.exe` desktop app (with an optional local License Key gate for commercial distribution).

### Phase 6: Final Documentation & GitHub Push
- Create a clean `README.md` with installation, local usage, and `.exe` build instructions.
- Verify everything is clean, commit all milestones, and guide/assist the user in pushing the complete repository to **GitHub** ready to use.