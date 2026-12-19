interface UpdateInfo {
  version: string;
  releaseDate: string;
  releaseName: string | null;
  releaseNotes: string | null;
}

interface DiscordActivity {
  details?: string;
  state?: string;
  startTimestamp?: number;
  endTimestamp?: number;
  largeImageKey?: string;
  largeImageText?: string;
  smallImageKey?: string;
  smallImageText?: string;
  type?: number;
}

/** Payload da janela flutuante do player. */
interface MiniPayload {
  /** Stream no proxy local (caminho relativo) */
  url: string;
  /** Nome do episódio exibido na barra */
  title: string;
  /** Posição inicial em segundos */
  time: number;
  /** true = abre pausado */
  paused: boolean;
}

/** Comando do mini-player para a janela principal. */
interface MiniCommand {
  type: 'play' | 'pause' | 'seek' | 'time' | 'restore' | 'volume';
  time?: number;
  volume?: number;
  muted?: boolean;
}

/** Estado da janela principal para o mini-player. */
interface MiniState {
  type: 'pause' | 'sync' | 'seek' | 'volume';
  time?: number;
  volume?: number;
  muted?: boolean;
}

/** Material de assinatura da API da MangaFire (chaves em hexadecimal). */
interface MangaFireKeys {
  prefix: string;
  hmac: string;
  aes: string;
}

interface ElectronAPI {
  minimize: () => Promise<void>;
  maximize: () => Promise<void>;
  close: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
  onStateChanged: (callback: (state: string) => void) => () => void;
  /** Zoom da tela (webFrame); aplica o nível salvo de zoom do app */
  setZoomFactor?: (factor: number) => void;
  setActivity: (activity: DiscordActivity) => Promise<boolean>;
  clearActivity: () => Promise<boolean>;
  /** Liga/desliga a presença no Discord (Configurações) */
  setDiscordEnabled: (enabled: boolean) => Promise<boolean>;
  updateCheck: () => Promise<void>;
  updateDownload: () => Promise<void>;
  updateInstall: () => Promise<void>;
  updateGetInfo: () => Promise<(UpdateInfo & { downloaded?: boolean }) | null>;
  onUpdateChecking: (callback: () => void) => () => void;
  onUpdateAvailable: (callback: (info: UpdateInfo) => void) => () => void;
  onUpdateNotAvailable: (callback: () => void) => () => void;
  onUpdateError: (callback: (msg: string) => void) => () => void;
  onUpdateDownloadProgress: (callback: (progress: { percent: number; transferred: number; total: number }) => void) => () => void;
  onUpdateDownloaded: (callback: () => void) => () => void;
  /** Pasta padrão dos backups (Documentos/Hiraku/Backups) */
  backupDefaultDir: () => Promise<string | null>;
  /** Abre o seletor de pasta do sistema; null se cancelado */
  backupSelectFolder: () => Promise<string | null>;
  /** Grava um arquivo de backup (utf8) na pasta. false em falha. */
  backupWrite: (dir: string, fileName: string, content: string) => Promise<boolean>;
  /** Criptografa texto com o safeStorage do SO (null se indisponível). */
  secureEncrypt: (text: string) => string | null;
  /** Descriptografa o texto gerado por secureEncrypt (null se falhar). */
  secureDecrypt: (text: string) => string | null;
  /**
   * Abre a janela de verificação (CAPTCHA/Cloudflare) na URL e devolve os
   * cookies da origem quando a janela é fechada; null se indisponível.
   */
  openVerification: (
    url: string,
  ) => Promise<{ cookies: Array<{ name: string; value: string }> } | null>;
  /** Abre a janela flutuante do player; false se indisponível. */
  openMini?: (payload: MiniPayload) => Promise<boolean>;
  /** Fecha a janela flutuante. */
  closeMini?: () => Promise<void>;
  /** Mini-player → janela principal: comando de reprodução. */
  sendMiniCommand?: (cmd: MiniCommand) => void;
  /** Chaves de assinatura da MangaFire (prefixo + HMAC + AES-GCM em hex) */
  mangaFireKeys?: (opts?: { force?: boolean }) => Promise<MangaFireKeys | null>;
  /** Janela principal escuta os comandos do mini-player. */
  onMiniCommand?: (callback: (cmd: MiniCommand) => void) => () => void;
  /** Janela principal → mini-player: estado da reprodução. */
  sendPlayerState?: (state: MiniState) => void;
  /** Mini-player escuta o estado da janela principal. */
  onPlayerState?: (callback: (state: MiniState) => void) => () => void;
  /** Avisa a janela principal que o mini-player foi fechado. */
  onMiniClosed?: (callback: () => void) => () => void;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}

export {};
