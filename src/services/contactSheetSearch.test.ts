import { describe, expect, it } from 'vitest';
import {
  buildContactSheetResultIndex,
  createContactSheetSearch,
  normalizeContactSheetPath,
  normalizeContactSheetQuery,
  searchContactSheetImages,
} from './contactSheetSearch';
import type { ImageFile } from '../types/image';

const images: ImageFile[] = [
  { path: 'one', file_name: 'Sunset.JPG', extension: 'jpg', size_bytes: 1, modified_at: '1' },
  { path: 'two', file_name: 'forest.png', extension: 'png', size_bytes: 2, modified_at: '2' },
  { path: 'three', file_name: 'notes.txt', extension: 'txt', size_bytes: 3, modified_at: '3' },
];

describe('searchContactSheetImages', () => {
  it('returns every image in original order for an empty query', () => {
    expect(searchContactSheetImages(images, '')).toEqual(
      images.map((image, sourceIndex) => ({ image, sourceIndex }))
    );
  });

  it('trims query edges, matches case-insensitively, and includes extensions', () => {
    expect(searchContactSheetImages(images, '  JPG  ')).toEqual([
      { image: images[0], sourceIndex: 0 },
    ]);
    expect(searchContactSheetImages(images, '.PNG')).toEqual([
      { image: images[1], sourceIndex: 1 },
    ]);
  });

  it('retains the source index of each result', () => {
    expect(searchContactSheetImages(images, 'o')).toEqual([
      { image: images[1], sourceIndex: 1 },
      { image: images[2], sourceIndex: 2 },
    ]);
  });

  it('normalizes query whitespace and casing', () => {
    expect(normalizeContactSheetQuery('  MiXeD  ')).toBe('mixed');
  });

  it('retains distinct issued paths in the result index', () => {
    const results = searchContactSheetImages(
      [
        { ...images[0], path: 'C:\\Photos\\Sunset.jpg' },
        { ...images[1], path: 'c:/photos/sunset.jpg' },
      ],
      ''
    );
    const index = buildContactSheetResultIndex(results);
    expect(normalizeContactSheetPath('C:\\Photos\\Sunset.jpg')).toBe('C:\\Photos\\Sunset.jpg');
    expect(index.get('C:\\Photos\\Sunset.jpg')).toBe(0);
    expect(index.get('c:/photos/sunset.jpg')).toBe(1);
    expect(index.size).toBe(2);
  });
});

it('does no filename work for empty search and allocates results only for matching rows', () => {
  let reads = 0;
  const catalog = [
    {
      ...images[0],
      get file_name() {
        reads += 1;
        return 'Photo.JPG';
      },
    },
    { ...images[1] },
  ];
  const all = searchContactSheetImages(catalog, '');
  expect(reads).toBe(0);
  expect(all.map(({ image }) => image)).toEqual(catalog);
  expect(searchContactSheetImages(catalog, 'jpg')).toEqual([{ image: catalog[0], sourceIndex: 0 }]);
  expect(searchContactSheetImages(catalog, 'photo')).toEqual([
    { image: catalog[0], sourceIndex: 0 },
  ]);
  expect(reads).toBe(2);
});

it('keeps the first duplicate path in the result index', () => {
  const catalog = [{ ...images[0] }, { ...images[1], path: images[0].path }];
  expect(
    buildContactSheetResultIndex(searchContactSheetImages(catalog, '')).get(images[0].path)
  ).toBe(0);
});

it('visits only prior matches on strict prefix extension and rescans on other edits', () => {
  const visited: string[] = [];
  const catalog = ['Map.JPG', 'Mars.JPG', 'Forest.PNG', 'Notes.TXT'].map((name, index) => ({
    ...images[0],
    path: String(index),
    get file_name() {
      visited.push(name);
      return name;
    },
  }));
  const search = createContactSheetSearch(catalog);
  const first = search('  MA  ');
  expect(visited).toEqual(['Map.JPG', 'Mars.JPG', 'Forest.PNG', 'Notes.TXT']);
  expect(first.map(({ sourceIndex }) => sourceIndex)).toEqual([0, 1]);
  visited.length = 0;
  const narrowed = search('map');
  expect(visited).toEqual(['Map.JPG', 'Mars.JPG']);
  expect(narrowed).toEqual([{ image: catalog[0], sourceIndex: 0 }]);
  visited.length = 0;
  expect(search(' MAP ')).toBe(narrowed);
  expect(visited).toEqual([]);
  search('ma');
  expect(visited).toHaveLength(4);
  visited.length = 0;
  search('forest');
  expect(visited).toHaveLength(4);
  visited.length = 0;
  search('');
  expect(visited).toEqual([]);
  search('notes');
  expect(visited).toHaveLength(4);
});

it('starts a fresh search observation for each immutable catalog', () => {
  let oldVisits = 0;
  let newVisits = 0;
  const oldCatalog = [
    {
      ...images[0],
      get file_name() {
        oldVisits += 1;
        return 'map.jpg';
      },
    },
  ];
  const newCatalog = [
    {
      ...images[1],
      get file_name() {
        newVisits += 1;
        return 'mars.jpg';
      },
    },
  ];
  const previous = createContactSheetSearch(oldCatalog);
  expect(previous('map')).toHaveLength(1);
  const next = createContactSheetSearch(newCatalog);
  expect(next('mars')).toEqual([{ image: newCatalog[0], sourceIndex: 0 }]);
  expect(oldVisits).toBe(1);
  expect(newVisits).toBe(1);
});
