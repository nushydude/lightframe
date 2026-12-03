export type CompareLayoutMode = '2-up' | '4-up' | 'wipe' | 'flicker';

export function clampWipePercent(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.max(0, Math.min(100, value));
}

export function resolveQuadCompareIndices(
  primaryIndex: number,
  secondaryIndex: number,
  totalCount: number
): number[] {
  if (totalCount <= 0) return [];

  const maxSlots = Math.min(4, totalCount);
  const selected: number[] = [];
  const seen = new Set<number>();

  const tryAdd = (index: number) => {
    if (selected.length >= maxSlots) return;
    if (index >= 0 && index < totalCount && !seen.has(index)) {
      seen.add(index);
      selected.push(index);
    }
  };

  tryAdd(primaryIndex);
  tryAdd(secondaryIndex);

  const start =
    secondaryIndex >= 0 && secondaryIndex < totalCount
      ? secondaryIndex + 1
      : primaryIndex >= 0 && primaryIndex < totalCount
        ? primaryIndex + 1
        : 0;

  for (let offset = 0; offset < totalCount && selected.length < maxSlots; offset += 1) {
    tryAdd((start + offset) % totalCount);
  }

  return selected;
}
