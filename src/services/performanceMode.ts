import type { PerformanceMode } from '../types/settings';
import { NAVIGATION_CACHE_MAX_FULL_ASSET_ENTRIES } from './navigationCacheConfig';

const MB = 1024 * 1024;

export type PerformanceModeProfile = {
  nativeMediaCapacity: number;
  previewCacheBudgetBytes: number;
  thumbnailCacheBudgetBytes: number;
  fullAssetCacheBudgetBytes: number;
  maxFullAssetEntries: number;
  maxRetainedPreviewImages: number;
  maxVisibleTiles: number;
  adjacentPreviousImages: number;
  adjacentNextImages: number;
};

export const PERFORMANCE_MODE_LABELS: Record<PerformanceMode, string> = {
  fast: 'Fast',
  balanced: 'Balanced',
  lowMemory: 'Low Memory',
};

const PERFORMANCE_MODE_PROFILES: Record<PerformanceMode, PerformanceModeProfile> = {
  fast: {
    nativeMediaCapacity: 4,
    previewCacheBudgetBytes: 256 * MB,
    thumbnailCacheBudgetBytes: 160 * MB,
    fullAssetCacheBudgetBytes: 512 * MB,
    maxFullAssetEntries: 16,
    maxRetainedPreviewImages: 4,
    maxVisibleTiles: 96,
    adjacentPreviousImages: 3,
    adjacentNextImages: 4,
  },
  balanced: {
    nativeMediaCapacity: 3,
    previewCacheBudgetBytes: 192 * MB,
    thumbnailCacheBudgetBytes: 104 * MB,
    fullAssetCacheBudgetBytes: 320 * MB,
    maxFullAssetEntries: NAVIGATION_CACHE_MAX_FULL_ASSET_ENTRIES,
    maxRetainedPreviewImages: 3,
    maxVisibleTiles: 64,
    adjacentPreviousImages: 2,
    adjacentNextImages: 3,
  },
  lowMemory: {
    nativeMediaCapacity: 2,
    previewCacheBudgetBytes: 64 * MB,
    thumbnailCacheBudgetBytes: 32 * MB,
    fullAssetCacheBudgetBytes: 96 * MB,
    maxFullAssetEntries: 3,
    maxRetainedPreviewImages: 1,
    maxVisibleTiles: 24,
    adjacentPreviousImages: 1,
    adjacentNextImages: 1,
  },
};

export function isPerformanceMode(value: unknown): value is PerformanceMode {
  return value === 'fast' || value === 'balanced' || value === 'lowMemory';
}

export function getPerformanceModeProfile(mode: PerformanceMode): PerformanceModeProfile {
  return PERFORMANCE_MODE_PROFILES[mode];
}
