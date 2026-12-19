/**
 * Cliente HTTP das extensões portadas — fala com o proxy local /api/ext
 * (server/index.ts), que faz o fetch nos sites com allowlist de hosts.
 *
 * Todos os HTML/JSON das fontes Keiyoushi passam por aqui; imagens usam
 * extImage() (o proxy injeta Referer do site para passar no hotlink check).
 *
 * options.headers permite headers que o navegador bloquearia se enviados
 * direto (Origin, Cookie, Referer) ou que o tema exige (rsc, x-flux-node,
 * scan-id, …) — o proxy revalida cada chave contra a allowlist antes de
 * repassar ao site. O cookie devolvido pelo site vem em extGetRaw()/etc.
 */

const PROXY_BASE = '/api/ext';
const TEXT_TIMEOUT_MS = 25000;

export type ExtErrorKind = 'network' | 'blocked' | 'cloudflare' | 'captcha' | 'http' | 'parsing';

/** Erro de acesso remoto com mensagem amigável em PT-BR. */
export class ExtError extends Error {
  constructor(
    message: string,
    readonly kind: ExtErrorKind,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ExtError';
  }
}

interface ProxyErrorBody {
  /** Erro do proxy é string; o corpo do site vem como objeto com `code`. */
  error?: string | { code?: string; message?: string };
  message?: string;
}

/** Opções comuns de requisição de texto. */
export interface ExtOptions {
  /** Envia X-Requested-With: XMLHttpRequest (endpoints admin-ajax/tRPC). */
  xhr?: boolean;
  /** Headers extras repassados ao site (allowlist no proxy). */
  headers?: Record<string, string>;
  /**
   * Usa HTTP/2 no proxy — alguns endpoints só respondem a conexões h2
   * (como o navegador faz), recebendo 403 "unauthorized" em h1.1
   * (ex.: /api/atfield/key do Aurora).
   */
  h2?: boolean;
}

/** Resposta completa de texto: corpo + cookies setados pelo site. */
export interface ExtResult {
  text: string;
  /**
   * Pares name=value dos cookies `Set-Cookie` da resposta, unidos por "; "
   * (prontos para options.headers.cookie numa chamada seguinte).
   */
  cookies: string;
  /** true quando o site marcou a resposta com header x-encrypted (MangoTheme). */
  encrypted: boolean;
}

/**
 * Cloudflare é intermitente (managed challenge) — como no Mihon, uma nova
 * tentativa costuma passar; persistindo o desafio (ou vindo um gate do site,
 * quando `canVerify`), abre a janela de verificação e repete com os cookies
 * obtidos. Verificação só roda uma vez por chamada para não reabrir janelas.
 */
async function withChallengeRetry<T>(
  url: string,
  canVerify: boolean,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof ExtError)) throw error;
    if (error.kind === 'cloudflare') {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      try {
        return await run();
      } catch (retryError) {
        if (
          retryError instanceof ExtError &&
          retryError.kind === 'cloudflare' &&
          (await verifySite(url))
        ) {
          return await run();
        }
        throw retryError;
      }
    }
    // Gate do site em página (GET): usuário completa na janela e refaz.
    if (error.kind === 'captcha' && canVerify && (await verifySite(url))) {
      return await run();
    }
    throw error;
  }
}

async function toExtError(response: Response): Promise<ExtError> {
  let body: ProxyErrorBody | null = null;
  try {
    body = (await response.json()) as ProxyErrorBody;
  } catch {
    /* resposta sem JSON */
  }
  const siteCode =
    typeof body?.error === 'object' && body.error?.code ? String(body.error.code) : undefined;
  const code =
    (typeof body?.error === 'string' && body.error) ||
    (typeof body?.message === 'string' && body.message) ||
    `HTTP ${response.status}`;
  if (response.status === 503 && code === 'cloudflare') {
    return new ExtError(
      'O site está pedindo verificação de segurança (Cloudflare). Tente novamente em instantes.',
      'cloudflare',
      response.status,
    );
  }
  // Gate do site (ex.: Turnstile do Aurora) — fluxo de verificação no http.ts
  if (siteCode === 'captcha_required' || siteCode === 'captcha') {
    return new ExtError(
      'Este conteúdo exige verificação humana. Tente novamente.',
      'captcha',
      response.status,
    );
  }
  if (response.status === 403) {
    return new ExtError('O site bloqueou o acesso a este conteúdo.', 'blocked', response.status);
  }
  return new ExtError(`Falha ao acessar o site (${code}).`, 'http', response.status);
}

// ── Verificação humana (janela tipo WebView do Mihon) ─────────────────────────
// Alguns sites exigem uma verificação (Turnstile/Cloudflare) antes de liberar o
// conteúdo. Como no Mihon, a resolução acontece numa janela real aberta pelo
// app; os cookies obtidos ficam guardados por origem e voltam no header cookie
// das próximas chamadas ao mesmo site (repassados pelo proxy local).

/** Validade dos cookies guardados na verificação. */
const VERIFY_TTL_MS = 60 * 60 * 1000;
const verifiedJar = new Map<string, Map<string, { value: string; at: number }>>();

/**
 * Abre a janela de verificação de `url` e guarda os cookies da origem
 * obtidos quando a janela é fechada. false quando não há janela disponível
 * (fora do Electron) ou a chamada falha — o erro original segue normalmente.
 */
export async function verifySite(url: string): Promise<boolean> {
  const api = window.electronAPI;
  if (!api?.openVerification) return false;
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return false;
  }
  try {
    const result = await api.openVerification(url);
    if (!result) return false;
    const at = Date.now();
    const jar = verifiedJar.get(origin) ?? new Map<string, { value: string; at: number }>();
    for (const cookie of result.cookies) {
      if (cookie.name) jar.set(cookie.name, { value: cookie.value, at });
    }
    verifiedJar.set(origin, jar);
    return true;
  } catch {
    return false;
  }
}

/**
 * Aplica por cima os cookies guardados na verificação (os mais recentes
 * vencem) sem tirar os que a fonte enviou de forma explícita.
 */
function withVerifiedCookies(
  url: string,
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return headers;
  }
  const jar = verifiedJar.get(origin);
  if (!jar) return headers;
  const cookieKey = headers
    ? Object.keys(headers).find((key) => key.toLowerCase() === 'cookie')
    : undefined;
  const merged = new Map<string, string>();
  const explicit = cookieKey ? headers?.[cookieKey] : undefined;
  if (explicit) {
    for (const pair of explicit.split(';')) {
      const eq = pair.indexOf('=');
      if (eq > 0) merged.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  const now = Date.now();
  let fresh = 0;
  for (const [name, entry] of jar) {
    if (now - entry.at > VERIFY_TTL_MS) continue;
    merged.set(name, entry.value);
    fresh++;
  }
  if (!fresh) return headers;
  const out = { ...(headers ?? {}) };
  out[cookieKey ?? 'cookie'] = [...merged].map(([name, value]) => `${name}=${value}`).join('; ');
  return out;
}

/** Monta a query string de GET com headers opcionais (JSON). */
function getQuery(url: string, options: ExtOptions): string {
  let query = `url=${encodeURIComponent(url)}${options.xhr ? '&xhr=1' : ''}`;
  if (options.h2) query += '&h2=1';
  if (options.headers && Object.keys(options.headers).length) {
    query += `&hdr=${encodeURIComponent(JSON.stringify(options.headers))}`;
  }
  return query;
}

async function runExtGet(url: string, options: ExtOptions): Promise<ExtResult> {
  let response: Response;
  try {
    const query = getQuery(url, {
      ...options,
      headers: withVerifiedCookies(url, options.headers),
    });
    response = await fetch(`${PROXY_BASE}?${query}`, {
      signal: AbortSignal.timeout(TEXT_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new ExtError('O site demorou para responder.', 'network');
    }
    throw new ExtError('Não foi possível conectar ao site.', 'network');
  }
  if (!response.ok) throw await toExtError(response);
  return readExtResult(response);
}

async function runExtPost(
  body: Record<string, unknown>,
  options: ExtOptions,
): Promise<ExtResult> {
  let response: Response;
  try {
    const target = typeof body.url === 'string' ? body.url : '';
    response = await fetch(PROXY_BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...body,
        xhr: options.xhr !== false,
        headers: withVerifiedCookies(target, options.headers),
      }),
      signal: AbortSignal.timeout(TEXT_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new ExtError('O site demorou para responder.', 'network');
    }
    throw new ExtError('Não foi possível conectar ao site.', 'network');
  }
  if (!response.ok) throw await toExtError(response);
  return readExtResult(response);
}

/** Lê corpo + cookies + flag x-encrypted da resposta do proxy. */
async function readExtResult(response: Response): Promise<ExtResult> {
  const text = await response.text();
  const cookies = response.headers.get('x-ext-set-cookie') || '';
  const encrypted = response.headers.get('x-ext-encrypted') === '1';
  return { text, cookies, encrypted };
}

/** GET de texto (HTML/JSON) pelo proxy. */
export async function extGet(url: string, options: ExtOptions = {}): Promise<string> {
  return withChallengeRetry(url, true, async () => (await runExtGet(url, options)).text);
}

/** Resposta binária do proxy (modo &bin=1): status + corpo cru em bytes. */
export interface ExtBinResult {
  status: number;
  /** true quando o site marcou a resposta com header x-enc (corpo criptografado). */
  encrypted: boolean;
  bytes: Uint8Array;
  cookies: string;
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * GET de corpo binário pelo proxy (&bin=1). Usado quando o site devolve bytes
 * que não sobrevivem a uma decodificação de texto (ex.: API da MangaFire com
 * resposta em AES-GCM + deflate). Não passa por withChallengeRetry: o chamador
 * trata status de erro (403 key_retired etc).
 */
export async function extGetBin(url: string, options: ExtOptions = {}): Promise<ExtBinResult> {
  const query = `${getQuery(url, { ...options, headers: withVerifiedCookies(url, options.headers) })}&bin=1`;
  let response: Response;
  try {
    response = await fetch(`${PROXY_BASE}?${query}`, { signal: AbortSignal.timeout(TEXT_TIMEOUT_MS) });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new ExtError('O site demorou para responder.', 'network');
    }
    throw new ExtError('Não foi possível conectar ao site.', 'network');
  }
  let env: { status?: number; enc?: number; b64?: string; error?: string } | null = null;
  try {
    env = (await response.json()) as { status?: number; enc?: number; b64?: string; error?: string };
  } catch {
    env = null;
  }
  if (!env || typeof env.b64 !== 'string') {
    if (env?.error === 'cloudflare') throw new ExtError('O site pediu verificação (Cloudflare).', 'cloudflare');
    throw new ExtError('Não foi possível conectar ao site.', 'network');
  }
  return {
    status: typeof env.status === 'number' ? env.status : response.status,
    encrypted: env.enc === 1,
    bytes: b64ToBytes(env.b64),
    cookies: response.headers.get('x-ext-set-cookie') || '',
  };
}

/** GET de texto retornando também os cookies setados pelo site. */
export async function extGetRaw(url: string, options: ExtOptions = {}): Promise<ExtResult> {
  return withChallengeRetry(url, true, () => runExtGet(url, options));
}

/** POST de formulário (admin-ajax.php etc.) pelo proxy. */
export async function extPost(
  url: string,
  form: Record<string, string>,
  options: ExtOptions = {},
): Promise<string> {
  // POST não abre janela de gate automático: endpoints de API não têm o
  // widget — a fonte que usa gate (ex.: Aurora) chama verifySite na página.
  return withChallengeRetry(url, false, async () => (await runExtPost({ url, form }, options)).text);
}

/** POST com corpo JSON (APIs que exigem application/json) pelo proxy. */
export async function extPostJson(
  url: string,
  json: unknown,
  options: ExtOptions = {},
): Promise<string> {
  return withChallengeRetry(url, false, async () => (await runExtPost({ url, json }, options)).text);
}

/** POST JSON retornando também cookies e a flag x-encrypted da resposta. */
export async function extPostJsonRaw(
  url: string,
  json: unknown,
  options: ExtOptions = {},
): Promise<ExtResult> {
  return withChallengeRetry(url, false, () => runExtPost({ url, json }, options));
}

/**
 * URL de imagem passando pelo proxy de imagem (injeta Referer do site +
 * User-Agent de navegador para passar no hotlink/anti-bot check).
 * URLs http são elevadas para https (conteúdo misto não carrega no app).
 */
export function extImage(url: string): string {
  const normalized = url.startsWith('http://') ? `https://${url.slice('http://'.length)}` : url;
  return `/api/ext/image?url=${encodeURIComponent(normalized)}`;
}
