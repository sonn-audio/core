import { COVER_ART_NOW_PLAYING_SIZE, resizeCoverUrl } from '@/shared/coverArt';
import { sharesArtist } from '@/shared/sameSong';

/** An edition of an album in a shop, by the name it has there. */
type Offered = { name: string; artist: string; cover: string };

const TIMEOUT_MS = 6_000;
/** Said of any record, so none is told from another by it. */
const ANY = new Set(['the', 'a', 'an', 'of', 'and', 'on', 'lp', '2lp', 'vinyl', 'record', 'album', 'edition', 'version', 'pressing', 'release', 'limited']);

/**
 * The sleeve of one edition of an album: a mix or a reissue often has its own. Apple has what came out as music to
 * stream, and Bandcamp what a band or a small label sells itself. Null when neither has it by that name; rejects when
 * one of them did not answer and the other does not have it, as that says nothing.
 */
export async function findEditionCover(album: string, artist: string, edition: string): Promise<string | null> {
  const wanted = wordsOf(edition).filter((word) => !ANY.has(word));
  if (!wanted.length) return null;
  const term = [artist, album, edition].filter(Boolean).join(' ');
  const answers = await Promise.allSettled([atApple(term), atBandcamp(term)]);
  for (const answer of answers) {
    const found = answer.status === 'fulfilled' && answer.value.find((offered) => isEdition(offered, album, artist, wanted));
    if (found) return found.cover;
  }
  const failed = answers.find((answer) => answer.status === 'rejected');
  if (failed) throw failed.reason;
  return null;
}

function isEdition({ name, artist: by }: Offered, album: string, artist: string, wanted: string[]): boolean {
  const words = new Set(wordsOf(name));
  return (!artist || sharesArtist(by, artist)) && [...wordsOf(album), ...wanted].every((word) => words.has(word));
}

function wordsOf(text: string): string[] {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').replace(/['’]/g, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

async function atApple(term: string): Promise<Offered[]> {
  const { results } = await ask<{ results?: Array<{ collectionName?: string; artistName?: string; artworkUrl100?: string }> }>(
    `https://itunes.apple.com/search?${new URLSearchParams({ term, entity: 'album', limit: '25' })}`);
  return (results ?? []).flatMap(({ collectionName: name, artistName: artist, artworkUrl100: art }) =>
    name && artist && art ? [{ name, artist, cover: resizeCoverUrl(art, COVER_ART_NOW_PLAYING_SIZE) }] : []);
}

async function atBandcamp(term: string): Promise<Offered[]> {
  const { auto } = await ask<{ auto?: { results?: Array<{ name?: string; band_name?: string; art_id?: number }> } }>(
    'https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ search_text: term, search_filter: 'a', full_page: false, fan_id: null }) });
  // 16 is the size of 700 pixels.
  return (auto?.results ?? []).flatMap(({ name, band_name: artist, art_id: art }) =>
    name && artist && art ? [{ name, artist, cover: `https://f4.bcbits.com/img/a${String(art).padStart(10, '0')}_16.jpg` }] : []);
}

async function ask<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${new URL(url).hostname} answered ${response.status}`);
  return (await response.json()) as T;
}
