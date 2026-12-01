import { confirm } from '@tauri-apps/plugin-dialog';
import { normalizedToIntegerPixelRect, type NormalizedCropRect } from './cropMath';
import { getCropSourceDimensions } from './cropSourceDimensions';
import { getFileName, overwriteWithCrop } from './tauriCommands';

export interface CropSourceDimensions {
  width: number;
  height: number;
}

export async function confirmAndOverwriteCrop({
  targetPath,
  cropRect,
  rotationDegrees,
  dimensions,
}: {
  targetPath: string;
  cropRect: NormalizedCropRect;
  rotationDegrees: number;
  dimensions?: CropSourceDimensions;
}): Promise<boolean> {
  const fileName = getFileName(targetPath) || targetPath;
  const confirmed = await confirm(
    `Overwrite the original image with this crop?\n\n${fileName}\n\nThis modifies the source file.`,
    {
      title: 'Overwrite Cropped Image',
      kind: 'warning',
    }
  );
  if (!confirmed) {
    return false;
  }

  const resolvedDimensions = dimensions ?? (await getCropSourceDimensions(targetPath));
  if (!resolvedDimensions) {
    throw new Error('Unable to determine image dimensions for pending crop save.');
  }

  await overwriteWithCrop(
    targetPath,
    normalizedToIntegerPixelRect(cropRect, resolvedDimensions.width, resolvedDimensions.height),
    rotationDegrees
  );
  return true;
}
