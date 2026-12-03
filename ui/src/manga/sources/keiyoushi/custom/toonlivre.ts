/**
 * ToonLivre — port TS da extensão Keiyoushi pt/mangalivre (Apache 2.0).
 *
 * Fonte: keiyoushi/extensions-source/src/pt/mangalivre
 * (MangaLivre.kt + Dto.kt + Filters.kt)
 *
 * API JSON própria em toonlivre.net/api (sempre com headers XHR):
 *   - GET /mangas/search?page&limit&q&sortBy&sortOrder[&genres|&type]
 *     (popular = sortBy popular; latest = sortBy updated; paginação em
 *     pagination.hasNextPage)
 *   - GET /manga-by-slug/<id> → detalhes + lista de capítulos
 *   - POST /reader/chapter/access {mangaId, chapterId, turnstileToken}
 *     → páginas do capítulo
 *
 * O original só aciona o Turnstile quando o access responde 403; na prática
 * a chamada sem token libera as páginas, então o token de verificação fica
 * fora do port (numa 403 repetida o erro é repassado com mensagem própria).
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
import { ExtError, extGet, extImage, extPostJson } from '../http';
import { decodeId, encodeId } from '../themes/madara';

const SITE_BASE = 'https://toonlivre.net';
const API_BASE = `${SITE_BASE}/api`;
const PAGE_SIZE = 24;
const LANG_CODE = 'pt-br';

/** Tipos do site (TypeFilter) — nas tags de details entram junto dos gêneros. */
const SERIES_TYPES = new Set(['Manga', 'Manhwa', 'Manhua', 'Webtoon']);

interface ChapterDto {
  id: string;
  number: string;
  timestamp: number;
}

interface MangaDto {
  id: string;
  title: string;
  coverUrl?: string | null;
  type?: string | null;
  authors?: string[] | null;
  artists?: string[] | null;
  genres?: string[] | null;
  description?: string | null;
  alternativeTitle?: string | null;
  rating?: number | null;
  voteCount?: number | null;
  releaseYear?: string | null;
  chapters?: ChapterDto[] | null;
  status?: string | null;
}

interface SearchResponse {
  mangas: MangaDto[];
  pagination: { hasNextPage: boolean };
}

interface ReaderAccessResponse {
  chapter?: { pages?: string[] };
  error?: string;
}

function mapStatus(status?: string | null): MangaStatus {
  switch (status?.toLowerCase()) {
    case 'ongoing':
      return 'ongoing';
    case 'completed':
      return 'completed';
    case 'hiatus':
      return 'on_hiatus';
    case 'canceled':
      return 'cancelled';
    default:
      return 'unknown';
  }
}

function toSummary(manga: MangaDto): MangaSummary {
  const year = Number(manga.releaseYear);
  return {
    id: encodeId(manga.id),
    title: manga.title,
    coverUrl: manga.coverUrl ? extImage(manga.coverUrl) : undefined,
    status: mapStatus(manga.status),
    year: Number.isFinite(year) ? year : undefined,
    genres: [manga.type, ...(manga.genres ?? [])].filter((genre): genre is string => !!genre),
  };
}

/** Descrição do original: nota (se votada) + ano, sinopse e título alternativo. */
function buildDescription(manga: MangaDto): string | undefined {
  const lines: string[] = [];
  if (manga.rating != null && (manga.voteCount ?? 0) > 0) {
    lines.push(`Nota: ${manga.rating.toFixed(1)} (${manga.voteCount} votos)`);
  }
  if (manga.releaseYear) lines.push(`Ano: ${manga.releaseYear}`);

  const parts = [...lines];
  const synopsis = manga.description?.trim();
  if (synopsis) parts.push(synopsis);
  const alt = manga.alternativeTitle?.trim();
  if (alt && alt !== manga.title) parts.push(`Título alternativo: ${alt}`);
  return parts.length ? parts.join('\n\n') : undefined;
}

/** GET de JSON pela API do site (headers XHR, como no original). */
async function apiGet<T>(path: string): Promise<T> {
  const text = await extGet(`${API_BASE}${path}`, { xhr: true });
  return JSON.parse(text) as T;
}

export function createToonLivreSource(): MangaSource {
  async function fetchManga(rawId: string): Promise<MangaDto | null> {
    try {
      return await apiGet<MangaDto>(`/manga-by-slug/${encodeURIComponent(rawId)}`);
    } catch (error) {
      if (error instanceof ExtError && error.status === 404) return null;
      throw error;
    }
  }

  async function searchList(
    page: number,
    query: string,
    sortBy: string,
    genre?: string,
  ): Promise<MangasPage> {
    const params = new URLSearchParams({
      page: String(page),
      limit: String(PAGE_SIZE),
      sortBy,
      sortOrder: 'desc',
    });
    const trimmed = query.trim();
    if (trimmed) params.set('q', trimmed);
    if (genre) params.set(SERIES_TYPES.has(genre) ? 'type' : 'genres', genre);
    const result = await apiGet<SearchResponse>(`/mangas/search?${params}`);
    return {
      mangas: (result.mangas ?? []).map(toSummary),
      hasNextPage: result.pagination?.hasNextPage ?? false,
    };
  }

  return {
    id: 'keiyoushi-pt-mangalivre',
    name: 'ToonLivre',
    lang: 'pt-br',
    baseUrl: SITE_BASE,
    supportsLatest: true,
    defaultEnabled: false,
    family: 'keiyoushi',

    getPopular: (page) => searchList(page, '', 'popular'),
    getLatest: (page) => searchList(page, '', 'updated'),
    search: (page, query) => searchList(page, query, 'popular'),
    searchByGenre: (page, genre) => searchList(page, '', 'popular', genre),

    async getMangaDetails(id: string): Promise<MangaDetails | null> {
      const manga = await fetchManga(decodeId(id));
      if (!manga) return null;
      return {
        ...toSummary(manga),
        description: buildDescription(manga),
        authors: manga.authors?.length ? manga.authors : undefined,
        artists: manga.artists?.length ? manga.artists : undefined,
        tags: [manga.type, ...(manga.genres ?? [])].filter((genre): genre is string => !!genre),
        preferredLanguage: LANG_CODE,
      };
    },

    async getChapters(mangaId: string): Promise<Chapter[]> {
      const rawId = decodeId(mangaId);
      const manga = await fetchManga(rawId);
      const chapters = (manga?.chapters ?? []).map((chapter) => {
        const parsed = Number.parseFloat(chapter.number);
        return {
          id: encodeId(`${rawId}|${chapter.id}`),
          mangaId,
          number: Number.isFinite(parsed) ? parsed : 0,
          title: `Capítulo ${chapter.number}`,
          uploadedAt: Number.isFinite(chapter.timestamp) ? chapter.timestamp : undefined,
          language: LANG_CODE,
        };
      });
      // A API costuma devolver do mais recente; garante a ordem do contrato
      return chapters.sort((a, b) => b.number - a.number);
    },

    async getPages(chapterId: string): Promise<MangaPage[]> {
      const [rawMangaId, rawChapterId] = decodeId(chapterId).split('|');
      if (!rawMangaId || !rawChapterId) return [];

      const request = async () =>
        extPostJson(
          `${API_BASE}/reader/chapter/access`,
          { mangaId: rawMangaId, chapterId: rawChapterId, turnstileToken: null },
          // o POST responde 404 sem Origin (checagem anti-CSRF do site)
          { headers: { Origin: SITE_BASE } },
        );

      let text: string;
      try {
        text = await request();
      } catch (error) {
        // 403 = verificação de segurança; uma repetição costuma liberar
        if (!(error instanceof ExtError && error.status === 403)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        try {
          text = await request();
        } catch {
          throw new ExtError(
            'O site pediu uma verificação de segurança para este capítulo. Tente novamente em instantes.',
            'blocked',
            403,
          );
        }
      }

      let parsed: ReaderAccessResponse;
      try {
        parsed = JSON.parse(text) as ReaderAccessResponse;
      } catch {
        throw new ExtError('Não foi possível ler as páginas do capítulo.', 'parsing');
      }
      if (parsed.error) {
        throw new ExtError(parsed.error, 'blocked', 403);
      }
      const pages = parsed.chapter?.pages;
      if (!pages?.length) {
        throw new ExtError('Nenhuma página encontrada no capítulo.', 'parsing');
      }
      return pages.map((imageUrl, index) => ({ index, imageUrl: extImage(imageUrl) }));
    },
  };
}
