const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { app, BrowserWindow, session, desktopCapturer, shell, ipcMain } = require('electron');
const PORT = Number(process.env.PORT || 3000);
if (!process.env.SSIRO_DATA_DIR) {
  process.env.SSIRO_DATA_DIR = app.getPath('userData');
}
const { startServer, server } = require('./server');
const LICENSE_SECRET = process.env.SSIRO_LICENSE_SECRET || 'SSIRO-STUDIO-LOCAL-SALT-2026';

function isLicenseGateEnabled() {
  return process.env.SSIRO_REQUIRE_LICENSE === '1' ||
    fs.existsSync(path.join(__dirname, 'license-required.flag'));
}

function getLicenseFilePath() {
  return path.join(app.getPath('userData'), 'license.json');
}

function verifyLicenseKey(key) {
  const clean = String(key || '').trim().toUpperCase();
  const match = clean.match(/^SSIRO-([A-Z0-9]{4})-([A-Z0-9]{4})-([A-Z0-9]{4})$/);
  if (!match) return false;
  const payload = `${match[1]}-${match[2]}`;
  const sig = crypto
    .createHmac('sha256', LICENSE_SECRET)
    .update(payload)
    .digest('hex')
    .slice(0, 4)
    .toUpperCase();
  return match[3] === sig;
}

function hasValidLocalLicense() {
  if (!isLicenseGateEnabled()) return true;
  try {
    const raw = fs.readFileSync(getLicenseFilePath(), 'utf8');
    const data = JSON.parse(raw);
    return Boolean(data && verifyLicenseKey(data.key));
  } catch (e) {
    return false;
  }
}

function createStudioWindow() {
  const win = new BrowserWindow({
    width: 1366,
    height: 840,
    minWidth: 960,
    minHeight: 620,
    title: 'SSIRO Studio',
    icon: path.join(__dirname, 'branding', 'icon.png'),
    backgroundColor: '#090b11',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  win.loadURL(`http://localhost:${PORT}/host`);
}

function createLicensePromptWindow() {
  const win = new BrowserWindow({
    width: 480,
    height: 360,
    resizable: false,
    title: 'SSIRO Studio — License Activation',
    icon: path.join(__dirname, 'branding', 'icon.png'),
    backgroundColor: '#090b11',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><style>
    body{margin:0;font-family:system-ui,sans-serif;background:#090b11;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh}
    .card{width:380px;background:#10131e;border:1px solid #23293e;border-radius:12px;padding:20px}
    h2{margin:0 0 8px;font-size:16px;color:#60a5fa}
    p{font-size:12px;color:#94a3b8;line-height:1.5}
    input{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #334155;background:#090b11;color:#fff;font-family:monospace;margin:10px 0}
    button{width:100%;padding:10px;border-radius:8px;border:0;background:#2563eb;color:#fff;font-weight:700;cursor:pointer}
    .err{color:#f87171;font-size:12px;margin-top:8px;min-height:16px}
  </style></head><body><div class="card">
    <h2>SSIRO Studio — Activate License</h2>
    <p>Enter your studio license key:</p>
    <input id="k" placeholder="SSIRO-XXXX-XXXX-XXXX" />
    <button onclick="activate()">Activate</button>
    <div id="e" class="err"></div>
  </div><script>
    const { ipcRenderer } = require('electron');
    async function activate(){
      const ok = await ipcRenderer.invoke('activate-license', document.getElementById('k').value);
      if(!ok) document.getElementById('e').innerText = 'Invalid License Key';
    }
  </script></body></html>`;

  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));

  ipcMain.handle('activate-license', (ev, key) => {
    if (verifyLicenseKey(key)) {
      fs.writeFileSync(getLicenseFilePath(), JSON.stringify({ key: String(key).trim().toUpperCase(), activatedAt: new Date().toISOString() }, null, 2));
      win.close();
      createStudioWindow();
      return true;
    }
    return false;
  });
}

app.whenReady().then(async () => {
  // Allow camera, microphone, geolocation, and screen share inside desktop cockpit
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowed = ['media', 'mediaKeySystem', 'geolocation', 'display-capture', 'clipboard-sanitized-write'];
    callback(allowed.includes(permission));
  });

  if (typeof session.defaultSession.setDisplayMediaRequestHandler === 'function') {
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
      desktopCapturer.getSources({ types: ['screen', 'window'] }).then(sources => {
        callback({ video: sources[0] });
      }).catch(() => callback({}));
    });
  }

  await startServer(PORT);

  // Auto-update from GitHub Releases (installed EXE only; never blocks startup)
  if (app.isPackaged) {
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true;
      autoUpdater.checkForUpdatesAndNotify().catch(() => {});
    } catch (e) {}
  }

  if (hasValidLocalLicense()) {
    createStudioWindow();
  } else {
    createLicensePromptWindow();
  }
});

app.on('window-all-closed', () => {
  try { server.close(); } catch (e) {}
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
