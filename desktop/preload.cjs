const { contextBridge, ipcRenderer } = require('electron');

function on(channel, callback) {
  const handler = (_, ...args) => callback(...args);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('electronAPI', {
  // Window controls
  minimize: () => ipcRenderer.invoke('window-minimize'),
  maximize: () => ipcRenderer.invoke('window-maximize'),
  close: () => ipcRenderer.invoke('window-close'),
  isMaximized: () => ipcRenderer.invoke('window-is-maximized'),
  onStateChanged: (callback) => on('window-state-changed', callback),

  // Discord Rich Presence
  setActivity: (activity) => ipcRenderer.invoke('discord-set-activity', activity),
  clearActivity: () => ipcRenderer.invoke('discord-clear-activity'),
  setDiscordEnabled: (enabled) => ipcRenderer.invoke('discord-set-enabled', enabled),

  // Auto Updater
  updateCheck: () => ipcRenderer.invoke('update-check'),
  updateDownload: () => ipcRenderer.invoke('update-download'),
  updateInstall: () => ipcRenderer.invoke('update-install'),
  updateGetInfo: () => ipcRenderer.invoke('update-get-info'),
  onUpdateChecking: (callback) => on('update-checking', callback),
  onUpdateAvailable: (callback) => on('update-available', callback),
  onUpdateNotAvailable: (callback) => on('update-not-available', callback),
  onUpdateError: (callback) => on('update-error', callback),
  onUpdateDownloadProgress: (callback) => on('update-download-progress', callback),
  onUpdateDownloaded: (callback) => on('update-downloaded', callback),

  // Backup
  backupDefaultDir: () => ipcRenderer.invoke('backup-default-dir'),
  backupSelectFolder: () => ipcRenderer.invoke('backup-select-folder'),
  backupWrite: (dir, fileName, content) => ipcRenderer.invoke('backup-write', dir, fileName, content),

  // Verificação humana (janela de CAPTCHA/Cloudflare) — devolve os cookies
  // da origem quando a janela é fechada; null se indisponível
  openVerification: (url) => ipcRenderer.invoke('verify-open', url),

  // Mini-player (janela flutuante do player)
  openMini: (payload) => ipcRenderer.invoke('mini-open', payload),
  closeMini: () => ipcRenderer.invoke('mini-close'),
  sendMiniCommand: (cmd) => ipcRenderer.send('mini-command', cmd),
  /** Chaves de assinatura da MangaFire (janela oculta, cacheada no main) */
  mangaFireKeys: (opts) => ipcRenderer.invoke('mangafire-keys', opts),
  onMiniCommand: (callback) => on('mini-command', callback),
  sendPlayerState: (state) => ipcRenderer.send('player-state', state),
  onPlayerState: (callback) => on('player-state', callback),
  onMiniClosed: (callback) => on('mini-closed', callback),

  // Criptografia local (safeStorage do SO) — usado pelo tracker store
  secureEncrypt: (text) => ipcRenderer.sendSync('data-encrypt', text),
  secureDecrypt: (text) => ipcRenderer.sendSync('data-decrypt', text),

  // Zoom da tela (webFrame; fallback CSS se o preload não expuser webFrame)
  setZoomFactor: (factor) => {
    try {
      const { webFrame } = require('electron');
      if (webFrame && typeof webFrame.setZoomFactor === 'function') {
        webFrame.setZoomFactor(factor);
        return;
      }
    } catch {
      // tenta o fallback abaixo
    }
    try {
      document.documentElement.style.zoom = String(factor);
    } catch {
      // sem zoom disponível (ambiente restrito)
    }
  },
});
