import { isMac } from '@/lib/utils';

/**
 * Below this much memory a Mac cannot hold the NVFP4 builds of the summary
 * models (macOS gives the graphics chip only part of it). Apple Silicon Macs
 * come with 8 GB or 16 GB and more; the backend uses the same figure
 * (src/config.py LOW_MEMORY_GIB).
 */
export const LOW_MEMORY_GIB = 12;

/** The summary model such a Mac downloads instead: its GGUF build. */
export const LOW_MEMORY_SUMMARY_MODEL_SIZE = '4.3 GB';

/** Unknown memory counts as enough, which is how it behaved before. */
export function isLowMemoryMac(mac: boolean, totalGb: number | null | undefined): boolean {
  return mac && typeof totalGb === 'number' && totalGb > 0 && totalGb < LOW_MEMORY_GIB;
}

/** The figure to show, as the Mac is sold: 8.0 GiB reads "8". */
export function memoryLabelGb(totalGb: number): number {
  return Math.round(totalGb);
}

export const lowMemoryMac = (totalGb: number | null | undefined) => isLowMemoryMac(isMac, totalGb);
