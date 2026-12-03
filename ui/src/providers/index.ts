/**
 * Provider Registry - Gerencia o provider de streaming PT-BR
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
import { AnimeFireProvider } from './animefire';

const animefireProvider = new AnimeFireProvider();

const provider: AnimeProvider = animefireProvider;

// Cache de títulos JP: slug -> { jpTitle, year, episodes }
// Evita buscar detalhes repetidamente para o mesmo anime
// LRU: max 200 entries to prevent unbounded growth
const jpTitleCache = new Map<string, { jpTitle: string; year?: number; episodes?: number }>();
const JP_CACHE_MAX = 200;

export async function searchAnime(query: string): Promise<AnimeResult[]> {
  return provider.search(query);
}

export async function getAnimeDetails(animeId: string): Promise<AnimeDetails | null> {
  return provider.getAnimeDetails(animeId);
}

export async function getSeasons(animeId: string): Promise<Season[]> {
  return provider.getSeasons(animeId);
}

export async function getEpisodes(animeId: string, seasonNumber?: number): Promise<Episode[]> {
  return provider.getEpisodes(animeId, seasonNumber);
}

export async function getRecommendations(animeId: string): Promise<Recommendation[]> {
  return provider.getRecommendations(animeId);
}

export async function getEpisodeStream(episodeId: string): Promise<EpisodeStream | null> {
  return provider.getEpisodeStream(episodeId);
}

/**
 * Normaliza um título para comparação tolerante:
 * - minúsculas e sem acentos (essencial para títulos PT-BR)
 * - remove colchetes/parênteses ("(Dublado)", "[Legendado]")
 * - unifica marcadores de temporada ("2ª Temporada" / "2nd Season" / "Part II" → "temporada 2")
 * - remove ruído de áudio ("dublado", "legendado")
 */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\(\[\{][^\)\]\}]*[\)\]\}]/g, ' ')
    .replace(/\b(dublado|legendado|dual[ -]?audio|dub|sub)\b/g, ' ')
    .replace(
      /\b(\d+)(st|nd|rd|th|o|a)?\s*(temporada|season|parte|part|série|series)\b/g,
      'temporada $1'
    )
    .replace(/\b(temporada|season|parte|part|série|series)\s*(\d+)\b/g, 'temporada $2')
    .replace(
      /\b(temporada|season|parte|part|pt)\s+([ivx]+)\b/g,
      (_, _m, roman: string) => `temporada ${romanToNumber(roman)}`
    )
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "ii" → 2 (suficiente para marcadores de temporada até ~x) */
function romanToNumber(roman: string): number {
  const values: Record<string, number> = { i: 1, v: 5, x: 10 };
  let total = 0;
  for (let i = 0; i < roman.length; i++) {
    const cur = values[roman[i]] ?? 0;
    const next = values[roman[i + 1]] ?? 0;
    total += cur < next ? -cur : cur;
  }
  return total || 1;
}

/**
 * Similaridade entre títulos normalizados: 1.0 para igualdade exata,
 * ~0.86 para prefixo/contenção, senão Jaccard ponderado por tamanho de token
 * (tokens longos são mais discriminativos que "no", "the", "of").
 */
export function titleScore(search: string, candidate: string): number {
  if (!search || !candidate) return 0;
  if (search === candidate) return 1;
  if (candidate.startsWith(search) || search.startsWith(candidate)) return 0.86;
  const a = titleTokens(search);
  const b = titleTokens(candidate);
  if (a.length === 0 || b.length === 0) return 0;
  const bSet = new Set(b);
  let inter = 0;
  for (const t of a) if (bSet.has(t)) inter += t.length;
  const aWeight = a.reduce((sum, t) => sum + t.length, 0);
  const bWeight = b.reduce((sum, t) => sum + t.length, 0);
  const union = aWeight + bWeight - inter;
  return union > 0 ? (inter / union) * 0.9 : 0;
}

// Artigos/conjunções/preposições não discriminam títulos (PT-BR, EN e "no" do JP romaji)
const STOPWORDS = new Set([
  'a', 'o', 'e', 'de', 'do', 'da', 'dos', 'das', 'no', 'na', 'nos', 'nas', 'em', 'um', 'uma',
  'the', 'of', 'and', 'or', 'to', 'for', 'in', 'on', 'at', 's',
]);

function titleTokens(norm: string): string[] {
  return norm.split(' ').filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/** Extrai o nº da temporada de um título ("Season 2", "2ª Temporada", "Part II", "2nd Season") */
function extractSeasonNumber(title: string): number | undefined {
  const patterns = [
    /\b(\d+)(?:st|nd|rd|th)?\s*[ªº]?\s*(?:season|temporada)\b/i,
    /\b(?:season|temporada)\s*(\d+)\b/i,
    /\b(?:parte|part|pt)\.?\s+([ivx]+)\b/i,
    /\b(?:parte|part|pt)\.?\s+(\d+)\b/i,
  ];
  for (const re of patterns) {
    const m = title.match(re);
    if (!m) continue;
    const raw = m[1];
    const n = /^[ivx]+$/i.test(raw) ? romanToNumber(raw.toLowerCase()) : parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

/** `prefix` é prefixo de `full` em fronteira de palavra (igualdade conta) */
function isTitlePrefix(prefix: string, full: string): boolean {
  return !!prefix && full.startsWith(prefix) && (full.length === prefix.length || full[prefix.length] === ' ');
}

function extractYear(title: string): string | null {
  const match = title.match(/\b(19|20)\d{2}\b/);
  return match ? match[0] : null;
}

function resultHasYearConflict(searchYear: string | null, result: { title: string; year?: number }): boolean {
  const resultYear = result.year?.toString() || extractYear(result.title);
  // Only conflict if BOTH sides have a year and they differ
  if (searchYear && resultYear && resultYear !== searchYear) return true;
  return false;
}

/**
 * Find the correct slug for an anime by searching and matching titles.
 * Matching tolerante: normaliza títulos (acentos, temporadas, "dublado"),
 * pontua cada candidato e desempata por título JP, ano e nº de episódios.
 */
/** Resultado do matching: entry do provider + temporada provável (entry combinada) */
export interface AnimeMatch {
  id: string;
  season?: number;
}

/**
 * Resolve a temporada provável de uma entry (validada contra as temporadas reais).
 * Compara a contagem de episódios do AniList com cada temporada quando há dúvida;
 * empates preferem a temporada mais recente em sequelas (ex.: "After Story").
 */
async function resolveMatchSeason(
  id: string,
  seasonHint?: number,
  anilistEpisodes?: number,
  preferLater = false
): Promise<{ season?: number; episodeMatch: boolean; standalone: boolean }> {
  if (!seasonHint && !anilistEpisodes) return { season: undefined, episodeMatch: false, standalone: false };
  try {
    const seasons = (await getSeasons(id)).filter((s) => s.episodeCount > 0);
    const standalone = seasons.length === 1;
    const countMatch = (s: Season) =>
      !!anilistEpisodes && anilistEpisodes > 1 && Math.abs(s.episodeCount - anilistEpisodes) <= 2;

    if (seasonHint) {
      const hinted = seasons.find((s) => s.number === seasonHint);
      if (hinted) {
        return { season: seasonHint, episodeMatch: countMatch(hinted), standalone };
      }
      // Entry de temporada única: o conteúdo é a própria temporada buscada
      if (standalone) {
        const only = seasons[0];
        return { season: only.number, episodeMatch: countMatch(only), standalone: true };
      }
      // Entry combinada sem a temporada buscada: não atribui episódios
      return { season: undefined, episodeMatch: false, standalone: false };
    }

    if (anilistEpisodes && anilistEpisodes > 1) {
      // Contagem mais próxima; empate prefere a mais recente em sequelas
      let best: { season: number; diff: number } | null = null;
      for (const s of seasons) {
        const diff = Math.abs(s.episodeCount - anilistEpisodes);
        if (diff > 2) continue;
        const better =
          !best ||
          diff < best.diff ||
          (diff === best.diff && (preferLater ? s.number > best.season : s.number < best.season));
        if (better) best = { season: s.number, diff };
      }
      if (best) return { season: best.season, episodeMatch: true, standalone };
    }

    // Preenche o cache de títulos JP para buscas futuras (payload já em cache)
    const details = await provider.getAnimeDetails(id);
    if (details?.titleJp) {
      if (jpTitleCache.size >= JP_CACHE_MAX) {
        const firstKey = jpTitleCache.keys().next().value;
        if (firstKey) jpTitleCache.delete(firstKey);
      }
      jpTitleCache.set(id, {
        jpTitle: details.titleJp,
        year: details.year,
        episodes: details.totalEpisodes,
      });
    }

    return { season: undefined, episodeMatch: false, standalone };
  } catch {
    return { season: undefined, episodeMatch: false, standalone: false };
  }
}

/**
 * Encontra a entry do provider para um anime e a temporada provável.
 * Matching tolerante: normaliza títulos (acentos, temporadas, "dublado"),
 * pontua cada candidato pelos títulos BR/JP/US e desempata por JP romaji,
 * ano e contagem de episódios (por temporada quando a entry agrupa temporadas).
 */
export async function findAnimeMatch(
  romajiTitle: string,
  englishTitle?: string,
  anilistYear?: number,
  anilistEpisodes?: number,
  anilistStatus?: string
): Promise<AnimeMatch | null> {
  // Skip search for anime not yet released
  if (anilistStatus === 'NOT_YET_RELEASED') {
    return null;
  }

  const searchYear = anilistYear?.toString() || extractYear(romajiTitle) || extractYear(englishTitle || '');
  const seasonHint = extractSeasonNumber(romajiTitle) ?? extractSeasonNumber(englishTitle || '');
  // Only search with romaji and english - native (Japanese) doesn't work on the provider
  const titles = [romajiTitle, englishTitle].filter(Boolean) as string[];
  const normTitles = titles.map(normalizeTitle).filter(Boolean);

  // Check cache first for known JP titles
  for (const [slug, cached] of Array.from(jpTitleCache.entries())) {
    const normalizedJp = normalizeTitle(cached.jpTitle);
    if (normTitles.includes(normalizedJp)) {
      if (searchYear && cached.year && cached.year.toString() !== searchYear) continue;
      return { id: slug, season: seasonHint };
    }
  }

  // Coleta candidatos de todas as buscas e pontua pelos títulos BR/JP/US
  const candidates = new Map<
    string,
    { id: string; score: number; jpExact: boolean; year?: number; yearConflict: boolean; subtitleSequel: boolean }
  >();
  for (const title of titles) {
    for (const r of await searchAnime(title)) {
      const norm = normalizeTitle(r.title);
      const jpNorm = r.titleJp ? normalizeTitle(r.titleJp) : '';
      const usNorm = r.titleAlternative ? normalizeTitle(r.titleAlternative) : '';
      const jpExact = !!jpNorm && normTitles.includes(jpNorm);
      const fields = [norm, jpNorm, usNorm].filter(Boolean) as string[];
      // Entry relacionada: um título contém o outro (ex.: "Season 2", "After Story", remakes)
      const relatedEntry = normTitles.some((n) => fields.some((f) => isTitlePrefix(f, n) || isTitlePrefix(n, f)));
      const yearConflict = resultHasYearConflict(searchYear, r);
      if (yearConflict && !relatedEntry && !jpExact) continue;
      let score = 0;
      for (const n of normTitles) {
        score = Math.max(score, titleScore(n, norm));
        if (jpNorm) score = Math.max(score, titleScore(n, jpNorm));
        if (usNorm) score = Math.max(score, titleScore(n, usNorm));
      }
      if (score <= 0) continue;
      // Sequela: a busca estende o título da entry ("Clannad: After Story") ou é posterior
      const subtitleSequel = normTitles.some((n) => fields.some((f) => f !== n && isTitlePrefix(f, n)));
      const laterThanEntry = !!searchYear && !!r.year && parseInt(searchYear, 10) > r.year;
      const sequel = subtitleSequel || laterThanEntry;
      const prev = candidates.get(r.id);
      if (!prev || score > prev.score) {
        candidates.set(r.id, {
          id: r.id,
          score,
          jpExact: jpExact || !!prev?.jpExact,
          year: r.year,
          yearConflict,
          subtitleSequel: sequel || !!prev?.subtitleSequel,
        });
      }
    }
  }

  const ranked = [...candidates.values()].sort(
    (a, b) => b.score - a.score || Number(a.yearConflict) - Number(b.yearConflict)
  );
  if (ranked.length === 0) return null;

  // Sinais fortes em ordem de score. Conflito de ano exige verificação de conteúdo:
  // remakes e sequelas empatam no título, só os episódios separam
  for (const candidate of ranked.slice(0, 6)) {
    const resolved = await resolveMatchSeason(
      candidate.id,
      seasonHint,
      anilistEpisodes,
      candidate.subtitleSequel
    );
    const seasonOk =
      !seasonHint || resolved.season === seasonHint || resolved.episodeMatch || resolved.standalone;
    if (!seasonOk) continue;
    const yearMatch = !!searchYear && candidate.year?.toString() === searchYear;
    const seasonMatched = !!seasonHint && resolved.season === seasonHint;
    const strong =
      (candidate.score >= 0.4 &&
        (resolved.episodeMatch || (!candidate.yearConflict && (candidate.jpExact || yearMatch)))) ||
      (seasonMatched && candidate.score >= 0.5);
    if (strong) {
      return { id: candidate.id, season: resolved.season ?? seasonHint };
    }
  }

  // Igualdade exata em algum título: aceita sem outros sinais
  const top = ranked[0];
  const clearWinner = top.score > (ranked[1]?.score ?? 0);
  if (top.score >= 0.99 && clearWinner) {
    const resolved = await resolveMatchSeason(top.id, seasonHint, anilistEpisodes, top.subtitleSequel);
    const seasonOk =
      !seasonHint || resolved.season === seasonHint || resolved.episodeMatch || resolved.standalone;
    if (seasonOk) return { id: top.id, season: resolved.season ?? seasonHint };
  }

  // Último recurso: marcador de temporada não encontrado na entry (usuário escolhe)
  if (seasonHint && top.score >= 0.8) return { id: top.id, season: undefined };

  return null;
}

/** Compat: id da entry sem informação de temporada */
export async function findAnimeSlug(
  romajiTitle: string,
  englishTitle?: string,
  anilistYear?: number,
  anilistEpisodes?: number,
  anilistStatus?: string
): Promise<string | null> {
  const match = await findAnimeMatch(romajiTitle, englishTitle, anilistYear, anilistEpisodes, anilistStatus);
  return match?.id ?? null;
}

/**
 * Quick slug search for batch availability checking.
 * Uses cache for known JP titles, falls back to romaji/english search with year match.
 * Much faster than findAnimeSlug for batch operations.
 */
async function findAnimeSlugQuick(
  romajiTitle: string,
  englishTitle?: string,
  anilistYear?: number
): Promise<AnimeMatch | null> {
  const searchYear = anilistYear?.toString() || extractYear(romajiTitle) || extractYear(englishTitle || '');
  const seasonHint = extractSeasonNumber(romajiTitle) ?? extractSeasonNumber(englishTitle || '');
  const titles = [romajiTitle, englishTitle].filter(Boolean) as string[];

  // Check cache first
  for (const [slug, cached] of Array.from(jpTitleCache.entries())) {
    const normalizedJp = normalizeTitle(cached.jpTitle);
    for (const searchTitle of titles) {
      if (normalizeTitle(searchTitle) === normalizedJp) {
        if (searchYear && cached.year && cached.year.toString() !== searchYear) continue;
        return { id: slug, season: seasonHint };
      }
    }
  }

  const normTitles = titles.map(normalizeTitle).filter(Boolean);

  // Pontua candidatos das buscas (romaji + inglês) sem chamadas extras de detalhes
  const candidates = new Map<string, number>();
  for (const title of titles) {
    const results = await searchAnime(title);
    for (const r of results) {
      const norm = normalizeTitle(r.title);
      const jpNorm = r.titleJp ? normalizeTitle(r.titleJp) : '';
      const usNorm = r.titleAlternative ? normalizeTitle(r.titleAlternative) : '';
      // Entry relacionada: um título contém o outro (ex.: "Season 2", "After Story")
      const fields = [norm, jpNorm, usNorm].filter(Boolean) as string[];
      const relatedEntry = normTitles.some((n) => fields.some((f) => isTitlePrefix(f, n) || isTitlePrefix(n, f)));
      if (resultHasYearConflict(searchYear, r) && !relatedEntry) continue;
      let score = 0;
      for (const n of normTitles) {
        score = Math.max(score, titleScore(n, norm));
        if (jpNorm) score = Math.max(score, titleScore(n, jpNorm));
        if (usNorm) score = Math.max(score, titleScore(n, usNorm));
      }
      // Bônus leve para ano compatível (desempate)
      if (searchYear && r.year?.toString() === searchYear) score = Math.min(1, score + 0.05);
      const prev = candidates.get(r.id);
      if (prev === undefined || score > prev) candidates.set(r.id, score);
    }
  }

  let best: { id: string; score: number } | null = null;
  for (const [id, score] of candidates) {
    if (!best || score > best.score) best = { id, score };
  }
  // Limiar baixo: no lote basta "provável", o count de episódios valida depois
  return best && best.score >= 0.4 ? { id: best.id, season: seasonHint } : null;
}

/**
 * Batch check availability for multiple anime (used in search results).
 * Returns a Set of AniList IDs that are available on the streaming provider.
 * Verifies episode count matches AniList data.
 */
export async function batchCheckAvailability(
  animes: { id: string; title: string; titleAlternative?: string; year?: number; episodes?: number; status?: string }[]
): Promise<Set<string>> {
  const available = new Set<string>();

  // Check in parallel, max 5 at a time to avoid rate limiting
  const batchSize = 5;
  for (let i = 0; i < animes.length; i += batchSize) {
    const batch = animes.slice(i, i + batchSize);
    await Promise.allSettled(
      batch.map(async (anime) => {
        const match = await findAnimeSlugQuick(anime.title, anime.titleAlternative, anime.year);
        if (match) {
          try {
            const all = await getEpisodes(match.id);
            if (all.length === 0) return;
            // Escopo por temporada quando resolvida; senão a entry inteira (combinada)
            const scoped = match.season ? all.filter((ep) => ep.season === match.season) : [];
            const episodes = scoped.length > 0 ? scoped : all;
            // Verify episode count
            const anilistEps = anime.episodes;
            if (anilistEps && episodes.length > 0) {
              const ratio = episodes.length / anilistEps;
              // Accept if ratio is within reasonable bounds
              // Temporada resolvida: comparação 1:1; entry combinada: tolera múltiplas temporadas
              const maxRatio = scoped.length > 0 ? 2 : 15;
              if (ratio >= 0.5 && ratio <= maxRatio) {
                available.add(anime.id);
              }
            } else {
              available.add(anime.id);
            }
          } catch {}
        }
      })
    );
  }

  return available;
}
