/**
 * Tipos para o sistema de providers de streaming
 * Foco: PT-BR apenas
 */

export interface AnimeResult {
  id: string;
  title: string;
  /** Título em inglês (a API usa a chave `US`) */
  titleAlternative?: string;
  /** Título JP (romaji na API) — âncora principal do matching */
  titleJp?: string;
  thumbnail?: string;
  /** Versões de imagem do poster (srcset: "url 185w, ...") */
  thumbnailSrcset?: string;
  score?: number;
  type?: string;
  year?: number;
  season?: string;
  audio?: string;
  status?: string;
  /** Último episódio publicado (ISO date) */
  lastEpisodeAt?: string;
  mostLiked?: boolean;
}

/** Anime relacionado (filmes, sagas, coleções) */
export interface RelatedAnime {
  id: string;
  title: string;
  titleJp?: string;
  thumbnail?: string;
  audio?: string;
  status?: string;
  year?: number;
}

/** Grupo de relacionamentos (ex.: "Coleção", "Do mesmo anime") */
export interface RelationGroup {
  title: string;
  sub?: string;
  items: RelatedAnime[];
}

/** Referência ao primeiro episódio do anime */
export interface EpisodeRef {
  id: string;
  season: number;
  number: number;
}

export interface AnimeDetails {
  id: string;
  title: string;
  titlePtBr?: string;
  titleJp?: string;
  titleAlternative?: string;
  description?: string;
  thumbnail?: string;
  /** Versões de imagem do poster (srcset: "url 185w, ...") */
  thumbnailSrcset?: string;
  bannerImage?: string;
  score?: number;
  status?: string;
  type?: string;
  genres?: string[];
  year?: number;
  season?: string;
  totalEpisodes?: number;
  ageRating?: string;
  /** Duração típica do episódio em minutos (quando a API informa) */
  runtime?: number;
  firstEpisode?: EpisodeRef;
  relations?: RelationGroup[];
  nextAir?: {
    date: string;
    time: string;
    isNewSeason: boolean;
  };
}

export interface Season {
  number: number;
  name?: string;
  episodeCount: number;
}

export interface Episode {
  id: string;
  number: string;
  title?: string;
  thumbnail?: string;
  season?: number;
  synopsis?: string;
  audio?: string;
}

export interface Recommendation {
  id: string;
  title: string;
  thumbnail?: string;
  audio?: string;
  status?: string;
}

export interface StreamSource {
  audio: 'dublado' | 'legendado';
  url: string;
  qualities: string;
  isMtl: boolean;
}

export interface EpisodeStream {
  episodeId: string;
  title: string;
  number: number;
  season: number;
  streams: StreamSource[];
  nextEpisode?: {
    id: string;
    title: string;
    number: number;
    season: number;
    thumbnail?: string;
  };
}

export interface AnimeProvider {
  id: string;
  name: string;
  baseUrl: string;
  
  search(query: string): Promise<AnimeResult[]>;
  getAnimeDetails(id: string): Promise<AnimeDetails | null>;
  getSeasons(id: string): Promise<Season[]>;
  getEpisodes(id: string, seasonNumber?: number): Promise<Episode[]>;
  getRecommendations(id: string): Promise<Recommendation[]>;
  getEpisodeStream(episodeId: string): Promise<EpisodeStream | null>;
}
