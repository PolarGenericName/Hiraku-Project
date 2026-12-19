/**
 * MangaFire — port TS da extensão Keiyoushi all/mangafire (Apache 2.0).
 *
 * Fonte: keiyoushi/extensions-source/src/all/mangafire
 * (MangaFire.kt + VrfSigner.kt + Dto.kt) — API v2.
 *
 * A API é assinada: `vrf = <prefix>.<period>.<mac16>`, onde
 * period = base36(epoch/600) e mac = base64url(HMAC-SHA256(signKey,
 * `${period}\n<path>?<query>`)) com os primeiros 16 caracteres. As chaves
 * (prefixo + HMAC + AES-GCM) são derivadas do script polyfill do site e
 * extraídas pelo processo principal (janela oculta, IPC `mangafire-keys`).
 *
 * Respostas podem vir com header `x-enc: 1` (IV de 12 bytes + AES-256-GCM +
 * deflate raw) — o corpo atravessa o proxy em modo binário (`extGetBin`) e é
 * decifrado aqui. Em 403 "key_retired" as chaves são renovadas e repete-se
 * uma vez (mesma estratégia do upstream).
 *
 * Capítulos vêm paginados (limit=200) e podem se repetir entre fontes
 * oficiais/fan — sem preferências de merge, mantemos todos (default do app).
 */

import type {
  Chapter,
  MangaDetails,
  MangaPage,
  MangaSource,
  MangaStatus,
  MangasPage,
  MangaSummary,
} from '../../../types';
import { extGetBin, extImage, ExtError } from '../http';
import { decodeId, encodeId } from '../themes/madara';

const SITE_BASE = 'https://mangafire.to';
const LANG_CODE = 'pt-br';
const PAGE_SIZE = 50;
const CHAPTER_PAGE_SIZE = 200;

// ── Assinatura (HMAC periódico de 10 minutos) ────────────────────────────────

interface MfKeys {
  prefix: string;
  hmac: string;
  aes: string;
}

let cachedKeys: MfKeys | null = null;

async function getKeys(force = false): Promise<MfKeys> {
  if (cachedKeys && !force) return cachedKeys;
  const api = window.electronAPI;
  if (!api?.mangaFireKeys) {
    throw new ExtError('MangaFire disponível apenas no app desktop.', 'blocked');
  }
  const keys = await api.mangaFireKeys(force ? { force: true } : undefined);
  if (!keys?.prefix || !keys.hmac || !keys.aes) {
    throw new ExtError('MangaFire: não foi possível obter as chaves de acesso.', 'network');
  }
  cachedKeys = keys;
  return keys;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Monta a URL assinada: query ordenada por chave + parâmetro `vrf`. */
async function signedUrl(
  path: string,
  params: Record<string, string | string[]>,
  keys: MfKeys,
): Promise<string> {
  const flat: [string, string][] = [];
  for (const [key, values] of Object.entries(params)) {
    for (const value of Array.isArray(values) ? values : [values]) flat.push([key, String(value)]);
  }
  flat.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const qs = flat.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
  const target = qs ? `${path}?${qs}` : path;

  // Período de 10 minutos desde o epoch em base 36 (Date.now() é em ms)
  const period = Math.floor(Date.now() / 600_000).toString(36);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    hexToBytes(keys.hmac),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(`${period}\n${target}`)),
  );
  const vrf = `${keys.prefix}.${period}.${base64url(mac).slice(0, 16)}`;
  return `${SITE_BASE}${target}${qs ? '&' : '?'}vrf=${encodeURIComponent(vrf)}`;
}

/** Decifra resposta `x-enc`: IV de 12 bytes + AES-256-GCM + inflate (deflate raw). */
async function decryptBody(bytes: Uint8Array, aesHex: string): Promise<string> {
  if (bytes.length < 29) throw new ExtError('MangaFire: resposta corrompida.', 'parsing');
  const iv = bytes.slice(0, 12);
  const data = bytes.slice(12);
  const key = await crypto.subtle.importKey('raw', hexToBytes(aesHex), { name: 'AES-GCM' }, false, [
    'decrypt',
  ]);
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data));
  } catch {
    throw new ExtError('MangaFire: falha ao decodificar a resposta.', 'parsing');
  }
  const stream = new Blob([plain]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const buffer = await new Response(stream).arrayBuffer();
  return new TextDecoder().decode(buffer);
}

// ── DTOs (API v2) ────────────────────────────────────────────────────────────

interface ApiMeta {
  last_page?: number;
  has_more?: boolean;
}

interface ApiResponse<T> {
  data?: T[];
  meta?: ApiMeta;
}

interface PosterDto {
  small?: string;
  medium?: string;
  large?: string;
}

interface EntityDto {
  name: string;
}

interface MangaDto {
  id: string;
  slug?: string;
  title: string;
  poster?: PosterDto;
}

interface RatingDto {
  average?: number;
  count?: number;
}

interface MangaDetailsDto extends MangaDto {
  type?: string;
  status?: string;
  synopsis_html?: string;
  authors?: EntityDto[];
  artists?: EntityDto[];
  genres?: EntityDto[];
  themes?: EntityDto[];
  demographics?: EntityDto[];
  year?: number;
  rating?: RatingDto;
  alt_titles?: string[];
}

interface ChapterDto {
  id: string;
  number: number;
  name?: string | null;
  created_at?: number;
  type?: string;
}

interface PageDto {
  url: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function apiGet<T>(
  path: string,
  params: Record<string, string | string[]> = {},
): Promise<T> {
  let force = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const keys = await getKeys(force);
    const url = await signedUrl(path, params, keys);
    const res = await extGetBin(url, { xhr: true });

    let text = '';
    try {
      text = res.encrypted ? await decryptBody(res.bytes, keys.aes) : new TextDecoder().decode(res.bytes);
    } catch (err) {
      if (err instanceof ExtError) throw err;
    }

    if (res.status >= 400) {
      // Chave aposente do rebuild diário do site: renova e tenta de novo
      if (res.status === 403 && text.includes('key_retired') && !force) {
        force = true;
        continue;
      }
      throw new ExtError(
        res.status === 403
          ? 'MangaFire recusou a requisição.'
          : `MangaFire: o site respondeu ${res.status}.`,
        'http',
        res.status,
      );
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ExtError('MangaFire: resposta inválida do site.', 'parsing');
    }
  }
  throw new ExtError('MangaFire: falha ao autenticar no site.', 'network');
}

/** Poster do maior tamanho disponível. */
function posterUrl(poster?: PosterDto): string | undefined {
  const url = poster?.large || poster?.medium || poster?.small;
  return url ? extImage(url) : undefined;
}

/** HTML do sinopse → texto simples. */
function htmlToText(html?: string): string | undefined {
  if (!html) return undefined;
  const text = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return text || undefined;
}

function mapStatus(status?: string): MangaStatus {
  switch (status?.toLowerCase()) {
    case 'releasing':
      return 'ongoing';
    case 'finished':
      return 'completed';
    case 'on_hiatus':
      return 'on_hiatus';
    case 'discontinued':
      return 'cancelled';
    default:
      return 'unknown';
  }
}

function toSummary(manga: MangaDto): MangaSummary {
  return {
    id: encodeId(manga.id),
    title: manga.title,
    coverUrl: posterUrl(manga.poster),
  };
}

function parseList(payload: ApiResponse<MangaDto>): MangasPage {
  const items = payload.data ?? [];
  const seen = new Set<string>();
  return {
    mangas: items
      .filter((manga) => {
        if (!manga?.id || seen.has(manga.id)) return false;
        seen.add(manga.id);
        return true;
      })
      .map(toSummary),
    hasNextPage: payload.meta?.has_more ?? false,
  };
}

/** Número e título do capítulo (mesmo formato do upstream: "Ch. 12 - nome"). */
function toChapter(chapter: ChapterDto, mangaId: string): Chapter {
  const number = Number.isFinite(chapter.number) ? chapter.number : 0;
  const short = String(chapter.number).replace(/\.0$/, '');
  const name = chapter.name?.trim();
  const title = name ? `Ch. ${short} - ${name}` : `Ch. ${short}`;
  return {
    id: encodeId(String(chapter.id)),
    mangaId,
    number,
    title,
    scanlator: chapter.type,
    uploadedAt: chapter.created_at ? chapter.created_at * 1000 : undefined,
    language: LANG_CODE,
  };
}

// ── Fonte ────────────────────────────────────────────────────────────────────

export function createMangaFireSource(): MangaSource {
  /** Todas as páginas de capítulos (a API pagina em limit=200). */
  async function fetchAllChapters(hid: string): Promise<ChapterDto[]> {
    const params = {
      language: LANG_CODE,
      order: 'desc',
      limit: String(CHAPTER_PAGE_SIZE),
      with_total: '1',
    };
    const first = await apiGet<ApiResponse<ChapterDto>>(`/api/v2/titles/${hid}/chapters`, {
      ...params,
      page: '1',
    });
    const all = [...(first.data ?? [])];
    const lastPage = first.meta?.last_page ?? 1;
    for (let page = 2; page <= lastPage && page <= 20; page++) {
      const next = await apiGet<ApiResponse<ChapterDto>>(`/api/v2/titles/${hid}/chapters`, {
        ...params,
        page: String(page),
      });
      all.push(...(next.data ?? []));
    }
    return all;
  }

  async function fetchDetails(hid: string): Promise<MangaDetailsDto | null> {
    const payload = await apiGet<{ data?: MangaDetailsDto }>(`/api/v2/titles/${hid}`);
    const data = payload.data;
    return data && data.id ? data : null;
  }

  async function listByOrder(order: string, page: number): Promise<MangasPage> {
    const payload = await apiGet<ApiResponse<MangaDto>>('/api/v2/titles', {
      [`order[${order}]`]: 'desc',
      'languages[]': LANG_CODE,
      page: String(page),
      limit: String(PAGE_SIZE),
    });
    return parseList(payload);
  }

  return {
    id: 'keiyoushi-pt-mangafire',
    name: 'MangaFire',
    lang: 'pt-br',
    baseUrl: SITE_BASE,
    supportsLatest: true,
    defaultEnabled: false,
    family: 'keiyoushi',

    async getPopular(page: number): Promise<MangasPage> {
      return listByOrder('views_30d', page);
    },

    async getLatest(page: number): Promise<MangasPage> {
      return listByOrder('chapter_updated_at', page);
    },

    async search(page: number, query: string): Promise<MangasPage> {
      const keyword = query.trim();
      const payload = await apiGet<ApiResponse<MangaDto>>('/api/v2/titles', {
        ...(keyword ? { keyword } : {}),
        'languages[]': LANG_CODE,
        page: String(page),
        limit: String(PAGE_SIZE),
      });
      return parseList(payload);
    },

    async getMangaDetails(id: string): Promise<MangaDetails | null> {
      const hid = decodeId(id);
      const data = await fetchDetails(hid);
      if (!data) return null;

      const genres = [
        ...(data.type ? [data.type.charAt(0).toUpperCase() + data.type.slice(1)] : []),
        ...(data.genres ?? []).map((genre) => genre.name),
        ...(data.demographics ?? []).map((demographic) => demographic.name),
        ...(data.themes ?? []).map((theme) => theme.name),
      ];

      const info: string[] = [];
      if (data.year) info.push(`Ano: ${data.year}`);
      if (data.rating?.average && (data.rating.count ?? 0) > 0) {
        info.push(`Nota: ${data.rating.average.toFixed(1)} (${data.rating.count} votos)`);
      }
      if (data.alt_titles?.length) info.push(`Títulos alternativos: ${data.alt_titles.join(', ')}`);
      const synopsis = htmlToText(data.synopsis_html);
      const description = [synopsis, info.join('\n')].filter(Boolean).join('\n\n');

      return {
        ...toSummary(data),
        description: description || undefined,
        authors: (data.authors ?? []).map((author) => author.name),
        artists: (data.artists ?? []).map((artist) => artist.name),
        genres,
        tags: genres,
        status: mapStatus(data.status),
        preferredLanguage: LANG_CODE,
      };
    },

    async getChapters(mangaId: string): Promise<Chapter[]> {
      const hid = decodeId(mangaId);
      const chapters = await fetchAllChapters(hid);
      return chapters.map((chapter) => toChapter(chapter, mangaId));
    },

    async getPages(chapterId: string): Promise<MangaPage[]> {
      const rawId = decodeId(chapterId);
      const payload = await apiGet<{ data?: { pages?: { items?: PageDto[] } } }>(
        `/api/v2/chapters/${rawId}`,
      );
      const pages = payload.data?.pages?.items ?? [];
      return pages.map((page, index) => {
        const url = page.url.startsWith('http') ? page.url : `${SITE_BASE}${page.url}`;
        return { index, imageUrl: extImage(url) };
      });
    },
  };
}
