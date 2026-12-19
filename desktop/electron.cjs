const { app, BrowserWindow, ipcMain, session, dialog, safeStorage, screen } = require('electron');
const path = require('path');
const http = require('http');
const fs = require('fs');
const { initUpdater } = require('./updater.cjs');
let Client;
try {
  Client = require('discord-rpc').Client;
} catch {
  console.log('[Discord] discord-rpc not available, Discord integration disabled');
}

const DISCORD_CLIENT_ID = '1547818333141868587';
const SERVER_PORT = 3001;

let mainWindow;
let miniWindow = null;
let rpc = null;
let rpcReady = false;
let discordReconnectTimer = null;
let discordStopped = false;

const APP_ORIGINS = [
  `http://127.0.0.1:${SERVER_PORT}`,
  `http://localhost:${SERVER_PORT}`,
  'http://127.0.0.1:3000',
  'http://localhost:3000',
];

function isAppUrl(url) {
  return APP_ORIGINS.some((origin) => url === origin || url.startsWith(origin + '/') || url.startsWith(origin + '?'));
}

/** URL base do app (dev server ou servidor empacotado). */
function appLoadUrl() {
  return process.env.ELECTRON_DEV === '1' ? 'http://localhost:3000' : `http://127.0.0.1:${SERVER_PORT}`;
}

// ── IPC sender validation ────────────────────────────────────────────────────
function senderWindow(event) {
  if (mainWindow && event.sender === mainWindow.webContents) return mainWindow;
  if (miniWindow && !miniWindow.isDestroyed() && event.sender === miniWindow.webContents) {
    return miniWindow;
  }
  return null;
}

function isTrustedSender(event) {
  if (!senderWindow(event)) return false;
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) return false;
  return isAppUrl(frame.url || '');
}

// ── Wait until the Express server accepts connections ────────────────────────
function waitForServer(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve(true);
      });
      req.setTimeout(2000, () => req.destroy());
      req.on('error', () => {
        if (Date.now() >= deadline) resolve(false);
        else setTimeout(attempt, 250);
      });
    };
    attempt();
  });
}

// ── Start Express server in production ────────────────────────────────────────
function startServer() {
  if (process.env.ELECTRON_DEV === '1') return Promise.resolve();

  const serverPath = path.join(__dirname, '..', 'dist', 'index.cjs');
  console.log('[Electron] Starting server from:', serverPath);

  try {
    require(serverPath);
    console.log('[Electron] Server starting on port', SERVER_PORT);
  } catch (err) {
    console.error('[Electron] Server start error:', err.message);
    return Promise.resolve(false);
  }

  return waitForServer(`http://127.0.0.1:${SERVER_PORT}/`, 15000).then((ready) => {
    if (ready) console.log('[Electron] Server ready on port', SERVER_PORT);
    else console.error('[Electron] Server did not become ready within 15s');
    return ready;
  });
}

// ── Discord RPC ──────────────────────────────────────────────────────────────
function scheduleDiscordReconnect(ms) {
  if (discordStopped) return;
  if (discordReconnectTimer) clearTimeout(discordReconnectTimer);
  discordReconnectTimer = setTimeout(() => {
    discordReconnectTimer = null;
    initDiscord();
  }, ms);
}

async function initDiscord() {
  if (!Client || discordStopped) return;

  if (rpc) {
    const old = rpc;
    rpc = null;
    rpcReady = false;
    old.removeAllListeners();
    try {
      const destroyed = old.destroy();
      if (destroyed && typeof destroyed.catch === 'function') destroyed.catch(() => {});
    } catch {}
  }

  const client = new Client({ transport: 'ipc' });
  rpc = client;

  client.on('ready', () => {
    if (client !== rpc) return;
    rpcReady = true;
    console.log('[Discord] Rich Presence connected');
  });

  client.on('disconnected', () => {
    if (client !== rpc) return;
    rpcReady = false;
    console.log('[Discord] Disconnected, reconnecting in 10s...');
    scheduleDiscordReconnect(10000);
  });

  try {
    await client.login({ clientId: DISCORD_CLIENT_ID });
  } catch (err) {
    if (client === rpc) {
      console.log('[Discord] Could not connect (Discord may not be open):', err.message);
      scheduleDiscordReconnect(15000);
    }
  }
}

ipcMain.handle('discord-set-activity', (event, activity) => {
  if (!isTrustedSender(event)) return false;
  // Presença desligada em Configurações: ignora qualquer setActivity
  // (player de anime / leitor de mangá continuam chamando durante o uso)
  if (discordStopped) return false;
  if (!rpc || !rpcReady) return false;
  try {
    const pid = process.pid;
    const timestamps = {};
    if (activity.startTimestamp) {
      timestamps.start = activity.startTimestamp;
    }
    if (activity.endTimestamp) {
      timestamps.end = activity.endTimestamp;
    }
    const assets = {};
    if (activity.largeImageKey) assets.large_image = activity.largeImageKey;
    if (activity.largeImageText) assets.large_text = activity.largeImageText;
    if (activity.smallImageKey) assets.small_image = activity.smallImageKey;
    if (activity.smallImageText) assets.small_text = activity.smallImageText;

    rpc.request('SET_ACTIVITY', {
      pid,
      activity: {
        type: activity.type || 0,
        state: activity.state || '',
        details: activity.details || '',
        timestamps: Object.keys(timestamps).length > 0 ? timestamps : undefined,
        assets: Object.keys(assets).length > 0 ? assets : undefined,
        instance: false,
      },
    }).catch((err) => {
      console.error('[Discord] SET_ACTIVITY failed:', err.message);
    });
    return true;
  } catch (err) {
    console.error('[Discord] setActivity error:', err.message);
    return false;
  }
});

ipcMain.handle('discord-clear-activity', (event) => {
  if (!isTrustedSender(event)) return false;
  if (!rpc || !rpcReady) return false;
  try {
    const cleared = rpc.clearActivity();
    if (cleared && typeof cleared.catch === 'function') {
      cleared.catch((err) => console.error('[Discord] clearActivity failed:', err.message));
    }
    return true;
  } catch (err) {
    console.error('[Discord] clearActivity error:', err.message);
    return false;
  }
});

// Liga/desliga a presença (toggle em Configurações → Presença do Discord)
ipcMain.handle('discord-set-enabled', async (event, enabled) => {
  if (!isTrustedSender(event)) return false;
  if (enabled) {
    if (discordStopped) {
      discordStopped = false;
      initDiscord();
    }
  } else {
    discordStopped = true;
    if (discordReconnectTimer) {
      clearTimeout(discordReconnectTimer);
      discordReconnectTimer = null;
    }
    // Derruba a conexão inteira: sem conexão não há presença nenhuma
    // (e o gate em discord-set-activity impede reativar durante o uso)
    if (rpc) {
      const old = rpc;
      const wasReady = rpcReady;
      rpc = null;
      rpcReady = false;
      old.removeAllListeners();
      if (wasReady) {
        try {
          // espera o clear chegar ao Discord antes de fechar o socket
          await old.clearActivity();
        } catch {
          /* ignora */
        }
      }
      try {
        const destroyed = old.destroy();
        if (destroyed && typeof destroyed.catch === 'function') destroyed.catch(() => {});
      } catch {
        /* ignora */
      }
    }
  }
  return true;
});

// ── Window ───────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#000000',
    frame: false,
    titleBarStyle: 'hidden',
    icon: path.join(__dirname, '..', 'assets', 'logo.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
    show: false,
  });

  const loadUrl = appLoadUrl();

  console.log('[Electron] Loading:', loadUrl);

  let shown = false;
  let loadRetried = false;
  let hideFallbackTimer = null;
  const showWindow = () => {
    if (shown || !mainWindow) return;
    shown = true;
    if (hideFallbackTimer) {
      clearTimeout(hideFallbackTimer);
      hideFallbackTimer = null;
    }
    mainWindow.show();
  };

  mainWindow.loadURL(loadUrl);

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, _url, isMainFrame) => {
    // Ignore subframe failures (e.g. the YouTube embed being offline)
    if (isMainFrame === false) return;
    console.error('[Electron] Failed to load:', errorCode, errorDescription);
    showWindow();
    // ERR_ABORTED (-3) fires on normal SPA redirects — not a real failure
    if (errorCode !== -3 && !loadRetried && mainWindow) {
      loadRetried = true;
      const win = mainWindow;
      setTimeout(() => {
        if (!win.isDestroyed() && win === mainWindow) win.reload();
      }, 1500);
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    console.log('[Electron] Page loaded successfully');
    showWindow();
  });

  // Restrict navigation to prevent XSS-based redirects
  // Allow the app's own origins only (dev server + packaged server)
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!isAppUrl(url)) {
      e.preventDefault();
    }
  });

  // Block redirects (SSRF / open redirect protection)
  mainWindow.webContents.on('will-redirect', (e, url) => {
    if (!isAppUrl(url)) {
      e.preventDefault();
    }
  });

  // Block new windows/popups
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  mainWindow.once('ready-to-show', showWindow);

  // Fallback: never leave the user with an invisible window
  hideFallbackTimer = setTimeout(showWindow, 8000);

  mainWindow.on('closed', () => {
    if (hideFallbackTimer) {
      clearTimeout(hideFallbackTimer);
      hideFallbackTimer = null;
    }
    mainWindow = null;
  });

  mainWindow.on('maximize', () => {
    mainWindow.webContents.send('window-state-changed', 'maximized');
  });

  mainWindow.on('unmaximize', () => {
    mainWindow.webContents.send('window-state-changed', 'normal');
  });
}

// ── IPC: Window Controls ─────────────────────────────────────────────────────
ipcMain.handle('window-minimize', (event) => {
  if (!isTrustedSender(event)) return;
  mainWindow?.minimize();
});

ipcMain.handle('window-maximize', (event) => {
  if (!isTrustedSender(event)) return;
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow?.maximize();
  }
});

ipcMain.handle('window-close', (event) => {
  if (!isTrustedSender(event)) return;
  mainWindow?.close();
});

ipcMain.handle('window-is-maximized', (event) => {
  if (!isTrustedSender(event)) return false;
  return mainWindow?.isMaximized() ?? false;
});

// ── IPC: Janela de verificação (CAPTCHA/Cloudflare, fluxo da WebView do Mihon)
// Alguns sites exigem uma verificação humana antes de liberar o conteúdo. O
// app abre uma janela real na página; quando ela é fechada, os cookies da
// origem (inclusive HttpOnly) são devolvidos ao chamador, que os reenvia nas
// próximas requisições via proxy local.
const VERIFY_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const VERIFY_TIMEOUT_MS = 5 * 60 * 1000;
let verifySession = null;

function openVerifyWindow(url) {
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: 1024,
      height: 768,
      minWidth: 640,
      minHeight: 480,
      autoHideMenuBar: true,
      backgroundColor: '#000000',
      icon: path.join(__dirname, '..', 'assets', 'logo.png'),
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });
    // Mesmo User-Agent do proxy: os cookies de verificação são validados
    // contra o UA de quem os reenvia.
    win.webContents.setUserAgent(VERIFY_UA);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // A janela existe só para resolver o desafio — navegação só em https
    win.webContents.on('will-navigate', (e, navUrl) => {
      if (!/^https:\/\//i.test(navUrl)) e.preventDefault();
    });
    const timer = setTimeout(() => {
      if (!win.isDestroyed()) win.close();
    }, VERIFY_TIMEOUT_MS);
    win.once('closed', () => {
      clearTimeout(timer);
      resolve();
    });
    win.loadURL(url);
  });
}

ipcMain.handle('verify-open', async (event, url) => {
  if (!isTrustedSender(event)) return null;
  if (typeof url !== 'string' || url.length > 4096) return null;
  let target;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' || target.username || target.password) return null;
  if (target.port && target.port !== '443') return null;
  try {
    // Uma janela por vez: chamadas concorrentes esperam a mesma sessão e
    // cada uma colhe os cookies da própria origem depois do fechamento.
    if (!verifySession) {
      verifySession = openVerifyWindow(target.toString()).finally(() => {
        verifySession = null;
      });
    }
    await verifySession;
    const cookies = await session.defaultSession.cookies.get({ url: target.toString() });
    return { cookies: cookies.map((cookie) => ({ name: cookie.name, value: cookie.value })) };
  } catch (err) {
    console.error('[Verify] falha ao abrir janela:', err.message);
    return null;
  }
});

// ── IPC: Mini-player (janela flutuante do player) ───────────────────────────
// Toca o mesmo stream HLS do player principal numa janela própria, sempre no
// topo. Sincronização: comandos do mini -> janela principal, estado da
// principal -> mini (quem dá play num lado pausa o outro, sem áudio dobrado).

// ── Mini-player: lembrar posição/tamanho entre sessões ──────────────────────
function miniBoundsFile() {
  return path.join(app.getPath('userData'), 'mini-bounds.json');
}

function loadMiniBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(miniBoundsFile(), 'utf8'));
    const valid =
      b &&
      Number.isInteger(b.x) &&
      Number.isInteger(b.y) &&
      Number.isInteger(b.width) &&
      Number.isInteger(b.height) &&
      b.width >= 320 &&
      b.height >= 180;
    if (!valid) return null;
    // só aceita se a janela ficar ao menos parcialmente visível em algum monitor
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return (
        b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y
      );
    });
    return visible ? b : null;
  } catch {
    return null;
  }
}

function saveMiniBounds(b) {
  try {
    fs.writeFileSync(miniBoundsFile(), JSON.stringify(b));
  } catch {
    // sem permissão de escrita: apenas não persiste a posição
  }
}

let miniBoundsTimer = null;
function persistMiniBounds() {
  if (!miniWindow || miniWindow.isDestroyed()) return;
  if (miniBoundsTimer) clearTimeout(miniBoundsTimer);
  miniBoundsTimer = setTimeout(() => {
    if (miniWindow && !miniWindow.isDestroyed()) saveMiniBounds(miniWindow.getBounds());
  }, 400);
}

ipcMain.handle('mini-open', async (event, payload) => {
  if (!isTrustedSender(event)) return false;
  if (!payload || typeof payload !== 'object') return false;
  const url = typeof payload.url === 'string' ? payload.url : '';
  // só caminho relativo do próprio app (o proxy valida o host de destino)
  if (!url.startsWith('/') || url.startsWith('//')) return false;
  const title = String(payload.title ?? 'Hiraku').slice(0, 200);
  const time = Number.isFinite(payload.time) ? Math.max(0, payload.time) : 0;
  const paused = payload.paused === true;

  const target = new URL('/mini', appLoadUrl());
  target.searchParams.set('url', url);
  target.searchParams.set('title', title);
  target.searchParams.set('t', String(time));
  if (paused) target.searchParams.set('p', '1');

  if (miniWindow && !miniWindow.isDestroyed()) {
    miniWindow.loadURL(target.toString());
    miniWindow.show();
    miniWindow.focus();
    return true;
  }

  const savedBounds = loadMiniBounds();
  miniWindow = new BrowserWindow({
    width: savedBounds ? savedBounds.width : 480,
    height: savedBounds ? savedBounds.height : 300,
    ...(savedBounds ? { x: savedBounds.x, y: savedBounds.y } : {}),
    minWidth: 320,
    minHeight: 180,
    frame: false,
    alwaysOnTop: true,
    backgroundColor: '#000000',
    icon: path.join(__dirname, '..', 'assets', 'logo.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
      // o mini continua a reprodução sozinho, como o player principal
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  miniWindow.setMenuBarVisibility(false);
  // O título nativo nunca deve virar a URL da página
  miniWindow.on('page-title-updated', (event) => event.preventDefault());
  miniWindow.setTitle(title);
  miniWindow.loadURL(target.toString());
  miniWindow.on('moved', persistMiniBounds);
  miniWindow.on('resized', persistMiniBounds);
  miniWindow.on('close', () => {
    // grava imediatamente uma mudança pendente antes da janela destruir
    if (miniBoundsTimer) {
      clearTimeout(miniBoundsTimer);
      miniBoundsTimer = null;
      if (!miniWindow.isDestroyed()) saveMiniBounds(miniWindow.getBounds());
    }
  });
  miniWindow.on('closed', () => {
    if (miniBoundsTimer) {
      clearTimeout(miniBoundsTimer);
      miniBoundsTimer = null;
    }
    miniWindow = null;
    if (mainWindow) mainWindow.webContents.send('mini-closed');
  });
  return true;
});

ipcMain.handle('mini-close', (event) => {
  if (!isTrustedSender(event)) return;
  if (miniWindow && !miniWindow.isDestroyed()) miniWindow.close();
});

ipcMain.on('mini-command', (event, cmd) => {
  if (!isTrustedSender(event)) return;
  if (!cmd || typeof cmd !== 'object') return;
  // Voltar ao player: traz a janela principal para a frente antes do comando
  if (cmd.type === 'restore' && mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  if (mainWindow) mainWindow.webContents.send('mini-command', cmd);
});

ipcMain.on('player-state', (event, state) => {
  if (!isTrustedSender(event)) return;
  if (!state || typeof state !== 'object') return;
  if (miniWindow && !miniWindow.isDestroyed()) {
    miniWindow.webContents.send('player-state', state);
  }
});

// ── MangaFire: extração das chaves de assinatura ─────────────────────────────
// A API da MangaFire é assinada com HMAC periódico cujas chaves só existem
// executando o script polyfill do site num browser de verdade (o mesmo
// procedimento do upstream: hook no SubtleCrypto + sign de amostra). Uma
// janela oculta roda o procedimento e o resultado fica em cache; o renderer
// pede via IPC e assina as requisições.
const MANGAFIRE_ORIGIN = 'https://mangafire.to';
const MANGAFIRE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Instalado antes de qualquer script da página (CDP) para capturar as chaves
// no momento em que o polyfill as importa.
const MF_HOOK_SOURCE = `
  window.__mfKeys = {};
  (() => {
    const orig = SubtleCrypto.prototype.importKey;
    SubtleCrypto.prototype.importKey = function (format, key, algorithm) {
      try {
        const name = algorithm && algorithm.name ? algorithm.name : String(algorithm);
        let bytes = null;
        if (key instanceof ArrayBuffer) bytes = new Uint8Array(key);
        else if (ArrayBuffer.isView(key)) bytes = new Uint8Array(key.buffer, key.byteOffset, key.byteLength);
        if (bytes && (name === 'HMAC' || name === 'AES-GCM')) {
          window.__mfKeys[name] = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        }
      } catch {}
      return orig.apply(this, arguments);
    };
  })();
`;

function mfSignSource(scriptUrl) {
  return `(async () => {
    const site = await import(${JSON.stringify(scriptUrl)});
    const sign = Object.values(site).find((v) => typeof v === 'function' && v.length === 2);
    if (!sign) throw new Error('sign nao encontrada');
    const res = await sign({ url: ${JSON.stringify(MANGAFIRE_ORIGIN + '/api/v2/me')} }, (config) => config.url);
    const url = typeof res === 'string' ? res : res && res.url;
    if (!url) throw new Error('sign sem url');
    const prefix = new URL(url, ${JSON.stringify(MANGAFIRE_ORIGIN)}).searchParams.get('vrf').split('.')[0];
    const hmac = window.__mfKeys && window.__mfKeys['HMAC'];
    const aes = window.__mfKeys && window.__mfKeys['AES-GCM'];
    if (!prefix || !hmac || !aes) throw new Error('chaves incompletas');
    return { prefix, hmac, aes };
  })()`;
}

let mangaFireKeys = null;
let mangaFireKeysPromise = null;

async function extractMangaFireKeys() {
  const homeRes = await fetch(`${MANGAFIRE_ORIGIN}/`, {
    headers: { 'User-Agent': MANGAFIRE_UA, Accept: 'text/html' },
  });
  if (!homeRes.ok) throw new Error(`MangaFire home: HTTP ${homeRes.status}`);
  const html = await homeRes.text();
  const match = html.match(/https:[^"]+\/polyfill-[^"]+\.js/);
  if (!match) throw new Error('MangaFire: script polyfill nao encontrado');

  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { contextIsolation: true },
  });
  try {
    const wc = win.webContents;
    // Cria o renderer primeiro (about:blank) — o debugger não anexa em webContents sem página
    await win.loadURL('about:blank');
    let attached = false;
    try {
      await wc.debugger.attach('1.3');
      attached = true;
      await wc.debugger.sendCommand('Page.enable');
      await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: MF_HOOK_SOURCE });
    } catch {
      // sem CDP o hook pode perder o momento das chaves; tentamos mesmo assim
    }
    try {
      await win.loadURL(MANGAFIRE_ORIGIN + '/');
      const keys = await wc.executeJavaScript(mfSignSource(match[0]), true);
      if (!keys || !keys.prefix || !keys.hmac || !keys.aes) {
        throw new Error('MangaFire: extracao de chaves incompleta');
      }
      return keys;
    } finally {
      if (attached) {
        try {
          await wc.debugger.detach();
        } catch {
          // detach pode falhar se a janela já fechou
        }
      }
    }
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

ipcMain.handle('mangafire-keys', async (event, opts) => {
  if (!isTrustedSender(event)) return null;
  const force = !!(opts && opts.force);
  if (mangaFireKeys && !force) return mangaFireKeys;
  if (mangaFireKeysPromise) return mangaFireKeysPromise;
  mangaFireKeysPromise = (async () => {
    try {
      mangaFireKeys = await extractMangaFireKeys();
      return mangaFireKeys;
    } finally {
      mangaFireKeysPromise = null;
    }
  })();
  return mangaFireKeysPromise;
});

// ── IPC: Backup ──────────────────────────────────────────────────────────────
/** Pasta padrão dos backups: Documentos/Hiraku/Backups (criada sob demanda). */
function defaultBackupDir() {
  return path.join(app.getPath('documents'), 'Hiraku', 'Backups');
}

ipcMain.handle('backup-default-dir', (event) => {
  if (!isTrustedSender(event)) return null;
  return defaultBackupDir();
});

ipcMain.handle('backup-select-folder', async (event) => {
  if (!isTrustedSender(event)) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Selecionar pasta de backup',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return result.filePaths[0];
});

ipcMain.handle('backup-write', async (event, dir, fileName, content) => {
  if (!isTrustedSender(event)) return false;
  if (typeof dir !== 'string' || typeof content !== 'string') return false;
  if (typeof fileName !== 'string' || path.basename(fileName) !== fileName) return false;
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, fileName), content, 'utf8');
    return true;
  } catch (err) {
    console.error('[Backup] falha ao gravar:', err.message);
    return false;
  }
});

// ── IPC: Criptografia local (safeStorage = chaveiro do SO) ───────────────────
// Síncrono de propósito: a camada de storage do app é síncrona e só troca
// credenciais pequenas (tokens de tracker). Sem safeStorage disponível o
// resultado é null e o app segue sem criptografia.
ipcMain.on('data-encrypt', (event, text) => {
  if (!isTrustedSender(event) || typeof text !== 'string' || !safeStorage.isEncryptionAvailable()) {
    event.returnValue = null;
    return;
  }
  try {
    event.returnValue = safeStorage.encryptString(text).toString('base64');
  } catch {
    event.returnValue = null;
  }
});

ipcMain.on('data-decrypt', (event, text) => {
  if (!isTrustedSender(event) || typeof text !== 'string') {
    event.returnValue = null;
    return;
  }
  try {
    event.returnValue = safeStorage.decryptString(Buffer.from(text, 'base64'));
  } catch {
    event.returnValue = null;
  }
});

// ── App ──────────────────────────────────────────────────────────────────────
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    app.setName('Hiraku');

    // The app never uses camera/mic/geo/notifications — deny everything.
    // Fullscreen stays allowed: the web Fullscreen API requests it through
    // this handler and is silently rejected otherwise.
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === 'fullscreen');
    });

    await startServer();
    createWindow();
    initDiscord();
    if (mainWindow && (app.isPackaged || process.env.ELECTRON_DEV === '1')) {
      initUpdater(mainWindow);
    }
  });
}

app.on('window-all-closed', () => {
  discordStopped = true;
  if (discordReconnectTimer) {
    clearTimeout(discordReconnectTimer);
    discordReconnectTimer = null;
  }
  if (rpc) {
    const old = rpc;
    rpc = null;
    rpcReady = false;
    try {
      const destroyed = old.destroy();
      if (destroyed && typeof destroyed.catch === 'function') destroyed.catch(() => {});
    } catch {}
  }
  app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    discordStopped = false;
    createWindow();
    initDiscord();
    if (mainWindow && (app.isPackaged || process.env.ELECTRON_DEV === '1')) {
      initUpdater(mainWindow);
    }
  }
});
