import { describe, expect, it } from 'vitest';
import { BoundedPathMetadataCache } from './pathMetadataCache';

describe('BoundedPathMetadataCache', () => {
  it('retains exact issued keys and evicts oldest entries at the hard ceiling', () => {
    const cache = new BoundedPathMetadataCache<number>(2);
    cache.set('C:\\Images\\one.jpg', 1);
    cache.set('c:/images/two.jpg', 2);
    cache.set('C:/images/three.jpg', 3);

    expect(cache.get('c:/images/one.jpg')).toBeUndefined();
    expect(cache.get('c:/images/two.jpg')).toBe(2);
    expect(cache.size).toBe(2);
  });

  it('releases entries outside the active retention window', () => {
    const cache = new BoundedPathMetadataCache<number>();
    cache.set('one', 1);
    cache.set('two', 2);
    cache.retain(['two']);

    expect(cache.get('one')).toBeUndefined();
    expect(cache.get('two')).toBe(2);
    expect(cache.size).toBe(1);
  });

  it('keeps case-distinct and literal-backslash metadata separate', () => {
    const cache = new BoundedPathMetadataCache<number>();
    const paths = [
      '/photos/A.png',
      '/photos/a.png',
      '/photos/album\\photo.png',
      '/photos/album/photo.png',
    ];
    paths.forEach((path, index) => cache.set(path, index));
    expect(paths.map((path) => cache.get(path))).toEqual([0, 1, 2, 3]);
    cache.retain(paths.slice(1));
    expect(cache.get(paths[0])).toBeUndefined();
    expect(cache.size).toBe(3);
  });
});
