import assert from 'node:assert/strict';
import { test } from './testHarness';
import { findAlbumArticle, findArtistArticle, yearOf } from '../src/adapters/content/enrichment/wikipediaSearch';

const answering = (...pages: Array<{ title: string; description?: string; extract?: string }>) => async () => ({
  query: { pages: Object.fromEntries(pages.map((page, index) => [String(index), { index, extract: `${page.title} is…`, ...page }])) },
});

test('wikipedia: an album is the article of that name that says it is an album by that artist', async () => {
  const ask = answering(
    { title: 'The Veils', description: 'English/New Zealand rock band' },
    { title: 'Nux vomica', description: 'Species of plant' },
    { title: 'Nux Vomica', description: '2006 studio album by The Veils' },
  );
  const found = await findAlbumArticle('Nux Vomica (Benelux Edition)', 'The Veils', ask);
  assert.equal(found?.title, 'Nux Vomica');
  assert.equal(found && yearOf(found), 2006);
  assert.equal(await findAlbumArticle('Nux Vomica', 'Low', ask), null, 'by somebody else');
});

test('wikipedia: what stands behind a name does not make it another album', async () => {
  const ask = answering(
    { title: 'Greatest Hits (Queen album)', description: '1981 greatest hits album by Queen' },
    { title: 'Greatest Hits (Lenny Kravitz album)', description: '2000 greatest hits album by Lenny Kravitz' },
  );
  assert.equal((await findAlbumArticle('Greatest Hits', 'Lenny Kravitz', ask))?.title, 'Greatest Hits (Lenny Kravitz album)');
  assert.equal(await findAlbumArticle('Greatest Hits', null, ask), null, 'without an artist it could be either');
});

test('wikipedia: an artist is found whole, not as a part of a word', async () => {
  const ask = answering({ title: 'Secret Name', description: '1999 studio album', extract: 'An album in the following of others.' });
  assert.equal(await findAlbumArticle('Secret Name', 'Low', ask), null);
});

test('wikipedia: an act is an article that says it makes music', async () => {
  const ask = answering({ title: 'Prodigy', description: 'Child with a rare talent' }, { title: 'The Prodigy', description: 'English electronic band' });
  assert.equal((await findArtistArticle('Prodigy', ask))?.title, 'The Prodigy');
});
