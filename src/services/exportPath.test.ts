import { describe, expect, it } from 'vitest';
import { replaceFileNameInPath } from './exportPath';

describe('replaceFileNameInPath', () => {
  it('replaces only the trailing file name when a parent directory has the same name', () => {
    expect(replaceFileNameInPath('C:\\Photos\\cat.jpg\\cat.jpg', 'cat-cropped.jpg')).toBe(
      'C:\\Photos\\cat.jpg\\cat-cropped.jpg'
    );
    expect(replaceFileNameInPath('C:\\Photos\\cat.jpg\\cat.jpg', 'cat-scaled-800x600.jpg')).toBe(
      'C:\\Photos\\cat.jpg\\cat-scaled-800x600.jpg'
    );
  });

  it('preserves $& and other replacement-pattern sequences literally', () => {
    expect(replaceFileNameInPath('C:\\dir\\a$&b.png\\a$&b.png', 'a$&b-cropped.png')).toBe(
      'C:\\dir\\a$&b.png\\a$&b-cropped.png'
    );
  });

  it('handles UNC paths, forward-slash paths, and bare filenames', () => {
    expect(replaceFileNameInPath('\\\\server\\share\\cat.jpg\\cat.jpg', 'cat-cropped.jpg')).toBe(
      '\\\\server\\share\\cat.jpg\\cat-cropped.jpg'
    );
    expect(replaceFileNameInPath('/photos/cat.jpg/cat.jpg', 'cat-cropped.jpg')).toBe(
      '/photos/cat.jpg/cat-cropped.jpg'
    );
    expect(replaceFileNameInPath('cat.jpg', 'cat-cropped.jpg')).toBe('cat-cropped.jpg');
  });
});
