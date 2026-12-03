/**
 * Diff do catálogo Keiyoushi (upstream) × manifest local.
 * - atualizações: extensões cuja versão upstream é maior que a do port
 * - novas: extensões PT-BR do catálogo que ainda não portamos
 * - removidas: ports sem correspondente upstream (informativo)
 *
 * Uso: npx tsx scripts/check-keiyoushi.ts   (npm run sources:check)
 */
import { KEIYOUSHI_ENTRIES } from '../ui/src/manga/sources/keiyoushi/manifest';
import { KEIYOUSHI_CUSTOM_ENTRIES } from '../ui/src/manga/sources/keiyoushi/custom';

const INDEX_URL = 'https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.json';

interface UpstreamExt {
  name: string;
  packageName: string;
  versionName: string;
  contentWarning: string;
  sources?: Array<{ language?: string; homeUrl?: string }>;
  resources?: { iconUrl?: string };
}

/** "eu.kanade.tachiyomi.extension.pt.<pkg>" → "<pkg>" (e ".all." idem) */
function suffixOf(pkg: string): string {
  const m = pkg.match(/^eu\.kanade\.tachiyomi\.extension\.[^.]+\.(.+)$/);
  return m ? m[1] : pkg;
}

/** Extensão PT-BR (packageName na árvore src/pt) */
function isPt(e: UpstreamExt): boolean {
  return /^eu\.kanade\.tachiyomi\.extension\.pt\./.test(e.packageName);
}

function cmpVersion(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Sufixo do port que não aparece como pendente no check (fora do catálogo). */
const EXCLUDED_PKGS = new Set(['manganyx']);

const res = await fetch(INDEX_URL);
if (!res.ok) throw new Error(`Índice upstream: HTTP ${res.status}`);
const payload = await res.json();
// Formatos: array puro (Mihon clássico) ou { extensionList: { extensions } } (Keiyoushi atual)
const upstream: UpstreamExt[] = Array.isArray(payload)
  ? payload
  : (payload?.extensionList?.extensions ?? []);

const ours = new Map<string, string>();
for (const e of KEIYOUSHI_ENTRIES) ours.set(e.pkg, e.version);
for (const e of KEIYOUSHI_CUSTOM_ENTRIES) ours.set(e.pkg, e.version);

const upstreamBySuffix = new Map<string, UpstreamExt>();
for (const e of upstream) {
  const suffix = suffixOf(e.packageName);
  const prev = upstreamBySuffix.get(suffix);
  // Em empate de sufixo, prefira o do idioma do port (pt) — all/pt podem coexistir
  if (!prev || (!isPt(prev) && isPt(e))) upstreamBySuffix.set(suffix, e);
}

const updates: Array<{ pkg: string; ours: string; theirs: string; name: string }> = [];
for (const [pkg, ourVersion] of ours) {
  const up = upstreamBySuffix.get(pkg);
  if (up && cmpVersion(up.versionName, ourVersion) > 0) {
    updates.push({ pkg, ours: ourVersion, theirs: up.versionName, name: up.name });
  }
}

const added = upstream
  .filter((e) => isPt(e) && !ours.has(suffixOf(e.packageName)) && !EXCLUDED_PKGS.has(suffixOf(e.packageName)))
  .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));

const removed = [...ours.keys()].filter((p) => !upstreamBySuffix.has(p));

console.log(`catálogo upstream: ${upstream.length} extensões | ports locais: ${ours.size}`);
console.log(`\n== ATUALIZAÇÕES (${updates.length}) ==`);
for (const u of updates.sort((a, b) => a.pkg.localeCompare(b.pkg))) {
  console.log(`  ${u.pkg}: v${u.ours} -> v${u.theirs} (${u.name})`);
}
console.log(`\n== NOVAS PT-BR NO CATÁLOGO (${added.length}) ==`);
for (const e of added) {
  const base = e.sources?.[0]?.homeUrl ?? '?';
  const nsfw = e.contentWarning !== 'CONTENT_WARNING_SAFE';
  console.log(`  ${suffixOf(e.packageName)} | v${e.versionName} | nsfw=${nsfw} | ${e.name} | ${base}`);
}
console.log(`\n== SEM CORRESPONDÊNCIA UPSTREAM (${removed.length}) ==`);
for (const p of removed) console.log(`  ${p}`);
