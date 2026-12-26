/**
 * The collection: what is the listener's own, across every service, as one list.
 *
 * Each service answers "your albums" for itself, and a house with three of them has three such
 * lists. This is the vocabulary for reading them as one: which kinds there are, when two rows
 * from two services are the same record, and what order a merged list stands in.
 *
 * Pure on purpose. Whether two rows are one record is a decision about names, and a decision
 * about names is worth being able to test without a service to ask.
 */
import type { ContentItemKind } from '@/domain/media/contentKind';

/** The kinds a collection is made of. A show or a folder is browsed, not collected. */
export const COLLECTION_KINDS = ['album', 'artist', 'playlist', 'track', 'radio'] as const;

export type CollectionKind = (typeof COLLECTION_KINDS)[number];

export function isCollectionKind(kind: string | undefined | null): kind is CollectionKind {
  return (COLLECTION_KINDS as readonly string[]).includes(kind ?? '');
}

/** The collection kind a content kind is filed under, or null when it is not collected. */
export function collectionKindOf(kind: ContentItemKind): CollectionKind | null {
  return isCollectionKind(kind) ? kind : null;
}

/** What it takes to decide where a row stands and what it is the same as. */
export type CollectionNames = {
  name: string;
  artist?: string;
  album?: string;
};

/**
 * A name reduced to what two services agree on.
 *
 * Services differ in everything that is not the words: `…And Out Of The Void Came Love` against
 * `...And Out of the Void Came Love`, a hyphen against a dash, `Beyoncé` against `Beyonce`,
 * `Simon & Garfunkel` against `Simon and Garfunkel`. Letters and digits are what is left.
 *
 * Deliberately no further: `(Deluxe Edition)` and `(2023 Remaster)` stay, because those are
 * different records and showing two as one hides one of them.
 */
export function foldName(text: string | undefined | null): string {
  return (text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * The key two rows share when they are the same thing, or null when a row is only ever itself.
 *
 * - An **album** is its title and its artist. Without an artist it is never merged: a title
 *   alone (`Greatest Hits`) is not a record.
 * - An **artist** is its name.
 * - A **track** is its title, artist and album — the same song on the album and on a
 *   compilation are two entries in a collection, as they are in every service's own.
 * - A **playlist** and a **station** are never merged. Two playlists called `Favourites` in two
 *   services are two lists, and a station is a stream address, not a name.
 */
export function mergeKey(kind: CollectionKind, names: CollectionNames): string | null {
  const name = foldName(names.name);
  if (!name) {
    return null;
  }
  switch (kind) {
    case 'album': {
      const artist = foldName(names.artist);
      return artist ? `album|${name}|${artist}` : null;
    }
    case 'artist':
      return `artist|${name}`;
    case 'track': {
      const artist = foldName(names.artist);
      return artist ? `track|${name}|${artist}|${foldName(names.album)}` : null;
    }
    default:
      return null;
  }
}

/** Punctuation at the head of a name: `…And`, `(What's the Story)`, `'Round Midnight`. */
const LEADING_MARKS = /^[^\p{L}\p{N}]+/u;

/**
 * The article a name is not filed under. Only where a word follows it: `A` and `The The` are
 * names, not an article with nothing behind it.
 *
 * English only, on purpose. `Los` and `Las` are articles too, and `Los Angeles` and `Las Vegas`
 * are not filed under A and V by anyone.
 */
const LEADING_ARTICLE = /^(?:the|an?)\s+(?=\S)/u;

/**
 * Where a name stands in an alphabetical list.
 *
 * As a rack files it: leading punctuation does not count (`…And Out of the Void` is under A), a
 * leading article does not either (`The National` is under N, `A Rush of Blood to the Head`
 * under R), and letters come before digits, so a list opens on A rather than on `1`, `10` and
 * `12 x 5`.
 */
export function sortKey(text: string | undefined | null): string {
  const folded = (text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(LEADING_MARKS, '')
    .replace(LEADING_ARTICLE, '')
    .replace(LEADING_MARKS, '')
    .trim();
  // `~` sorts after every letter in the comparison below, which is what puts digits last.
  return /^\p{N}/u.test(folded) ? `~${folded}` : folded;
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** Compare two sort keys; numeric, so `Volume 2` stands before `Volume 10`. */
export function compareSortKeys(a: string, b: string): number {
  const digitsA = a.startsWith('~');
  const digitsB = b.startsWith('~');
  if (digitsA !== digitsB) {
    return digitsA ? 1 : -1;
  }
  return collator.compare(a, b);
}

/** The card for everything that is not filed under a letter of the alphabet. */
export const OTHER_LETTER = '#';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz';

/**
 * The divider card a sort key stands behind: `A` to `Z`, or `#`.
 *
 * Decided by where the key stands among the letters in the order above, not by reading its
 * first character. That is what makes the cards of a sorted list runs: `Ærø` sorts between
 * `Aerosmith` and `Air`, so it is under A, where reading its first character would open a card
 * of its own in the middle of another. Digits, names with nothing to sort on and names in
 * another script all stand after Z in the list, and share the last card.
 */
export function letterOf(key: string): string {
  if (!key || key.startsWith('~')) {
    return OTHER_LETTER;
  }
  const head = key[0]!;
  if (head >= 'a' && head <= 'z') {
    return head.toUpperCase();
  }
  for (let at = ALPHABET.length - 1; at >= 0; at -= 1) {
    if (collator.compare(ALPHABET[at]!, key) <= 0) {
      // Past Z stand the last of the Latin letters, and then every other script.
      return at === ALPHABET.length - 1 && !/^\p{Script=Latin}/u.test(key)
        ? OTHER_LETTER
        : ALPHABET[at]!.toUpperCase();
    }
  }
  return 'A';
}

/** One divider card of a sorted list: its letter, where it starts and how many stand behind it. */
export type CollectionLetter = { letter: string; start: number; count: number };

/** The divider cards of a list of sort keys that is already in order. */
export function letterRuns(keys: readonly string[]): CollectionLetter[] {
  const runs: CollectionLetter[] = [];
  keys.forEach((key, at) => {
    const letter = letterOf(key);
    const last = runs.at(-1);
    if (last && last.letter === letter) {
      last.count += 1;
    } else {
      runs.push({ letter, start: at, count: 1 });
    }
  });
  return runs;
}
