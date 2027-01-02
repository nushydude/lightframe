import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  releaseRetainedDecodedImage,
  retainDecodedImage,
  type RetainedImageHandle,
} from './retainedImage';

describe('retainedImage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sets crossOrigin="anonymous" before assigning src in retainDecodedImage', () => {
    const events: string[] = [];
    const decodeMock = vi.fn().mockResolvedValue(undefined);
    class FakeImage {
      private _crossOrigin: string | null = null;
      private _src = '';
      decoding = '';
      decode = decodeMock;

      get crossOrigin() {
        return this._crossOrigin;
      }
      set crossOrigin(value: string | null) {
        this._crossOrigin = value;
        events.push(`crossOrigin=${value}`);
      }
      get src() {
        return this._src;
      }
      set src(value: string) {
        this._src = value;
        events.push(`src=${value}`);
      }
    }

    vi.stubGlobal('Image', FakeImage);
    const handle = retainDecodedImage('lightframe-media://localhost/session/s/image/i');

    expect(handle).toBeDefined();
    expect(handle?.crossOrigin).toBe('anonymous');
    expect(events).toEqual([
      'crossOrigin=anonymous',
      'src=lightframe-media://localhost/session/s/image/i',
    ]);
  });

  it('releases image handles without assigning an empty URL', () => {
    const srcAssignments: string[] = [];
    const image = {
      onload: vi.fn(),
      onerror: vi.fn(),
      removeAttribute: vi.fn(),
      set src(value: string) {
        srcAssignments.push(value);
      },
    } as unknown as RetainedImageHandle;

    releaseRetainedDecodedImage(image);

    expect(image.onload).toBeNull();
    expect(image.onerror).toBeNull();
    expect(image.removeAttribute).toHaveBeenCalledWith('src');
    expect(srcAssignments).toEqual([]);
  });
});
