import { imageMetadataIdentity } from './folderSession';
import { getImageMetadata } from './tauriCommands';
import { imageWorkScheduler, IMAGE_WORK_PRIORITY } from './imageWorkScheduler';
import type { MediaWorkContext } from './nativeMedia';
import type { ImageMetadata } from '../types/image';

let mutationRevision = 0;
let unscopedRequest = 0;

export function invalidateImageMetadata(): void {
  mutationRevision += 1;
}

export async function getSharedImageMetadata(
  path: string,
  context?: MediaWorkContext
): Promise<ImageMetadata> {
  const identity = imageMetadataIdentity(path);
  const revision = mutationRevision;
  const key = JSON.stringify([identity ?? ++unscopedRequest, revision]);
  return imageWorkScheduler.schedule({
    key: 'metadata::' + key,
    sourcePath: path,
    priority: IMAGE_WORK_PRIORITY.currentMetadata,
    signal: context?.signal,
    generationToken: key,
    // Only concurrent callers share an observation. A later visit must revalidate the
    // source even when no watcher/catalog revision or application edit was observed.
    run: (workContext) => getImageMetadata(path, workContext),
  }).promise;
}
