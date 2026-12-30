/** Whether two names mean the same song or the same act, however each source writes them. */

/** Without what differs between releases: "(Remastered 2024)", "[feat. ...]", " - Single Version". */
export function plain(text: string): string {
  const short = text.replace(/\s*[([].*?[)\]]/g, '').replace(/\s+-\s.*$/, '').trim();
  return short || text.trim();
}

function key(text: string): string {
  const letters = plain(text).normalize('NFKD').toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]/gu, '');
  return letters || text.trim().toLowerCase();
}

export function sameTitle(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && key(a) === key(b);
}

/** One of them can name the guests as well. */
export function sameArtist(a: string, b: string): boolean {
  const [one, two] = [key(a), key(b)];
  return one.includes(two) || two.includes(one);
}

/** Stricter than {@link sameArtist}: one act has to be named in full by both, so Queen is not Queensrÿche. */
export function sharesArtist(a: string, b: string): boolean {
  const acts = (text: string): string[] =>
    [text, ...text.split(/\s*[,;/&+]\s*|\s+(?:and|und|en|x|vs\.?|feat\.?|ft\.?|featuring|with)\s+/i)]
      .map((act) => key(act.replace(/^\s*the\s+/i, '')))
      .filter(Boolean);
  const those = new Set(acts(b));
  return acts(a).some((act) => those.has(act));
}
