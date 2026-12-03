/**
 * Streaming Provider - PT-BR
 * Uses the streaming REST API
 */

import type {
  AnimeProvider,
  AnimeResult,
  AnimeDetails,
  Season,
  Episode,
  Recommendation,
  EpisodeStream,
} from './types';

const API_BASE = 'https://api.animefire.one';
const PROXY_BASE = '/api/proxy';
const API_TIMEOUT = 20000;

async function apiGet<T>(path: string): Promise<T> {
  const url = `${PROXY_BASE}?url=${encodeURIComponent(API_BASE + path)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(API_TIMEOUT) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/**
 * Cache do payload completo de um anime (detalhes + temporadas + episódios).
 * O payload é pesado (milhares de episódios) e os 4 métodos do provider
 * leem do mesmo endpoint — sem cache a página de detalhes baixava 4x.
 */
const animeCache = new Map<string, { at: number; payload: any }>();
const ANIME_CACHE_TTL = 5 * 60 * 1000;
const ANIME_CACHE_MAX = 40;

async function getAnimePayload(id: string): Promise<any> {
  const hit = animeCache.get(id);
  if (hit && Date.now() - hit.at < ANIME_CACHE_TTL) return hit.payload;
  const json = await apiGet<any>(`/anime/${id}`);
  if (animeCache.size >= ANIME_CACHE_MAX) {
    const oldest = animeCache.keys().next().value;
    if (oldest !== undefined) animeCache.delete(oldest);
  }
  animeCache.set(id, { at: Date.now(), payload: json });
  return json;
}

function toYear(iso: unknown): number | undefined {
  return typeof iso === 'string' && iso.length >= 4 ? parseInt(iso.substring(0, 4), 10) : undefined;
}

/** BR → US → title (a API usa `US`, não `EN`) */
function pickTitle(titles: any, fallback?: string): string {
  return titles?.BR || titles?.US || titles?.EN || fallback || '';
}

export class AnimeFireProvider implements AnimeProvider {
  id = 'animefire';
  name = 'AnimeFire';
  baseUrl = 'https://animefire.one';

  async search(query: string): Promise<AnimeResult[]> {
    try {
      const json = await apiGet<any>(`/animes/pesquisar?q=${encodeURIComponent(query)}`);
      const items: any[] = json.data || [];

      const results: AnimeResult[] = items.map((item: any) => ({
        id: item.id,
        title: pickTitle(item.titles, item.title),
        titleAlternative: item.titles?.US || item.titles?.EN,
        titleJp: item.titles?.JP,
        thumbnail: item.poster_src,
        thumbnailSrcset: item.poster_srcset,
        type: 'TV',
        year: toYear(item.published_at),
        audio: item.audio,
        status: item.status,
        lastEpisodeAt: item.last_episode_at,
        mostLiked: item.most_liked,
      }));

      return results;
    } catch (error) {
      console.error('[Provider] Search error:', error);
      return [];
    }
  }

  async getAnimeDetails(id: string): Promise<AnimeDetails | null> {
    try {
      const json = await getAnimePayload(id);
      const data = json.data;
      if (!data?.hero) return null;

      const hero = data.hero;
      const genres = typeof hero.genres === 'string'
        ? hero.genres.split(/\s+/).filter(Boolean)
        : Array.isArray(hero.genres) ? hero.genres : [];

      return {
        id,
        title: pickTitle(hero.titles),
        titlePtBr: hero.titles?.BR,
        titleJp: hero.titles?.JP,
        titleAlternative: hero.titles?.US || hero.titles?.EN,
        description: hero.synopsis,
        thumbnail: hero.poster_src,
        thumbnailSrcset: hero.poster_srcset,
        bannerImage: hero.backdrop_src,
        score: hero.score,
        status: hero.status,
        type: data.format || 'TV',
        genres,
        year: toYear(hero.published_at),
        totalEpisodes: data.episodes?.length,
        ageRating: hero.age_rating ? String(hero.age_rating) : undefined,
        runtime: hero.runtime ? Number(hero.runtime) : undefined,
        firstEpisode: hero.first_episode?.id
          ? {
              id: hero.first_episode.id,
              season: hero.first_episode.season ?? 1,
              number: hero.first_episode.number ?? 1,
            }
          : undefined,
        relations: Array.isArray(data.relations)
          ? data.relations.map((group: any) => ({
              title: group.title || '',
              sub: group.sub,
              items: (group.items || []).map((item: any) => ({
                id: item.id,
                title: pickTitle(item.titles, item.title),
                titleJp: item.titles?.JP,
                thumbnail: item.poster_src,
                audio: item.audio,
                status: item.status,
                year: toYear(item.published_at),
              })),
            }))
          : undefined,
        nextAir: hero.next_air ? {
          date: hero.next_air.date,
          time: hero.next_air.time,
          isNewSeason: hero.next_air.is_new_season,
        } : undefined,
      };
    } catch (error) {
      console.error('[Provider] Details error:', error);
      return null;
    }
  }

  async getSeasons(id: string): Promise<Season[]> {
    try {
      const json = await getAnimePayload(id);
      const data = json.data;
      if (!data?.seasons) return [{ number: 1, name: 'Temporada 1', episodeCount: 0 }];

      const seasons: Season[] = data.seasons.map((s: any) => {
        const currentNum = s.number;
        const nextSeason = data.seasons.find((ns: any) => ns.number === currentNum + 1);
        const startEp = s.first_episode_number || 1;
        const endEp = nextSeason ? nextSeason.first_episode_number - 1 : (data.episodes?.length || startEp);
        const episodeCount = endEp - startEp + 1;

        return {
          number: currentNum,
          name: s.title || `Temporada ${currentNum}`,
          episodeCount: Math.max(episodeCount, 0),
        };
      });

      return seasons;
    } catch (error) {
      console.error('[Provider] Seasons error:', error);
      return [{ number: 1, name: 'Temporada 1', episodeCount: 0 }];
    }
  }

  async getEpisodes(id: string, seasonNumber?: number): Promise<Episode[]> {
    try {
      const json = await getAnimePayload(id);
      const data = json.data;
      if (!data?.episodes) return [];

      let episodes: Episode[] = data.episodes.map((ep: any) => ({
        id: ep.id,
        number: String(ep.number),
        title: ep.title,
        thumbnail: ep.still_src,
        season: ep.season || 1,
        synopsis: ep.synopsis,
        audio: ep.audio,
      }));

      if (seasonNumber !== undefined) {
        episodes = episodes.filter((ep) => ep.season === seasonNumber);
      }

      // Ordem estável: temporada e depois número (aceita "10.5" e afins)
      episodes.sort(
        (a, b) => (a.season ?? 1) - (b.season ?? 1) || parseFloat(a.number) - parseFloat(b.number),
      );

      return episodes;
    } catch (error) {
      console.error('[Provider] Episodes error:', error);
      return [];
    }
  }

  async getRecommendations(id: string): Promise<Recommendation[]> {
    try {
      const json = await getAnimePayload(id);
      const items = json.data?.recommendations?.items || [];

      const recs: Recommendation[] = items.map((item: any) => ({
        id: item.id,
        title: pickTitle(item.titles, item.title),
        thumbnail: item.poster_src,
        audio: item.audio,
        status: item.status,
      }));

      return recs;
    } catch (error) {
      console.error('[Provider] Recommendations error:', error);
      return [];
    }
  }

  async getEpisodeStream(episodeId: string): Promise<EpisodeStream | null> {
    try {
      const json = await apiGet<any>(`/episode/${episodeId}`);
      const data = json.data;
      if (!data) {
        return null;
      }

      const streams = (data.streams || [])
        .filter((s: any) => s.url && !s.is_offline)
        .map((s: any) => ({
          audio: s.audio,
          url: s.url,
          qualities: Array.isArray(s.qualities) ? s.qualities.join(' ') : (s.qualities || ''),
          isMtl: s.is_mtl || false,
        }));

      return {
        episodeId: data.id,
        title: data.title,
        number: data.number,
        season: data.season,
        streams,
        nextEpisode: data.nextEpisode ? {
          id: data.nextEpisode.id,
          title: data.nextEpisode.title,
          number: data.nextEpisode.number,
          season: data.nextEpisode.season,
          thumbnail: data.nextEpisode.still_src,
        } : undefined,
      };
    } catch (error) {
      console.error('[Provider] Episode stream error:', error);
      return null;
    }
  }
}
