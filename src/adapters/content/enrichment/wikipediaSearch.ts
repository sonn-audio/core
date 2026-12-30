/**
 * The Wikipedia article about an album or an act, found by its name.
 *
 * The other way there, by MusicBrainz and Wikidata, survives an article under a name nobody would guess. But it is
 * three requests, and MusicBrainz refuses many of them. An album is mostly under its own name, and Wikipedia says of
 * every article in a few words what it is: "2006 studio album by The Veils". That settles whether it is the one that
 * was meant, and an article that does not say so is not it.
 */
export type Article = {
  title: string;
  /** What it is about, in a few words. */
  description: string;
  /** The lead of it, as it was sent. */
  extract: string;
};

type Ask = (url: URL) => Promise<{ query?: { pages?: Record<string, { index?: number; title?: string; description?: string; extract?: string }> } } | null>;

const CANDIDATES = 5;
const ALBUM = /\b(albums?|ep|soundtrack|mixtape|compilation)\b/i;
const ACT = /\b(band|group|duo|trio|quartet|orchestra|ensemble|choir|singers?|musicians?|rappers?|songwriters?|composers?|pianist|guitarist|conductor|producer|dj|vocalist)\b/i;
/** How far into the lead the artist is named, for an article whose few words leave them out. */
const OPENING = 400;

/** Null when none is surely it. Without an artist only the one album of that name counts. */
export async function findAlbumArticle(album: string, artist: string | null, ask: Ask): Promise<Article | null> {
  const names = new Set([album, withoutNote(album)].map(letters).filter(Boolean));
  const found = (await search([withoutNote(album), artist, 'album'].filter(Boolean).join(' '), ask)).filter(
    ({ title, description }) => names.has(letters(withoutNote(title))) && ALBUM.test(description),
  );
  if (!artist?.trim()) {
    return found.length === 1 ? found[0]! : null;
  }
  const act = words(artist);
  return found.find(({ description, extract }) => words(`${description} ${extract.slice(0, OPENING)}`).includes(act)) ?? null;
}

export async function findArtistArticle(artist: string, ask: Ask): Promise<Article | null> {
  const name = letters(withoutThe(artist));
  if (!name) {
    return null;
  }
  const found = await search(`${artist} music`, ask);
  return found.find(({ title, description }) => letters(withoutThe(withoutNote(title))) === name && ACT.test(description)) ?? null;
}

/** The year an album came out, when its article begins with it. */
export function yearOf({ description }: Article): number | undefined {
  const year = /^(1[89]\d\d|20\d\d)\b/.exec(description)?.[1];
  return year ? Number(year) : undefined;
}

async function search(query: string, ask: Ask): Promise<Article[]> {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.search = new URLSearchParams({
    action: 'query',
    format: 'json',
    generator: 'search',
    gsrsearch: query,
    gsrlimit: String(CANDIDATES),
    prop: 'extracts|description',
    exintro: '1',
    explaintext: '1',
    exlimit: String(CANDIDATES),
  }).toString();
  const pages = Object.values((await ask(url))?.query?.pages ?? {});
  return pages
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .flatMap(({ title, description = '', extract = '' }) => (title && extract.trim() ? [{ title, description, extract }] : []));
}

/** Without what is said behind the name: "Greatest Hits (Lenny Kravitz album)", "Nux Vomica (Benelux Edition)". */
function withoutNote(name: string): string {
  return name.replace(/(\s*[([][^)\]]*[)\]])+\s*$/, '').trim() || name;
}

function withoutThe(name: string): string {
  return name.replace(/^the\s+/i, '');
}

function letters(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]/gu, '');
}

/** A text as words between spaces, so a name is found whole and "Low" not in "following". */
function words(text: string): string {
  return ` ${(withoutThe(text).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, 'and').match(/[\p{L}\p{N}]+/gu) ?? []).join(' ')} `;
}
