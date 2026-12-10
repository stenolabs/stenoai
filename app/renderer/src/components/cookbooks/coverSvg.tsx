import { renderToStaticMarkup } from 'react-dom/server';
import type { CookbookCategory } from '@/lib/cookbooks';
import { drawCoverArt, type CoverTone } from './CookbookCover';

/**
 * Light-mode cover colours, mirroring the --cover-<tone>-bg/fg tokens in
 * globals.css. A standalone SVG (the PDF export) has no stylesheet to read the
 * tokens from, so the values are restated here; cover-tones.test.ts fails if
 * the two drift apart.
 */
export const LIGHT_COVER_TONES: Record<CoverTone, { bg: string; fg: string }> = {
  ink: { bg: '#1B1B19', fg: '#FAF9F5' },
  stone: { bg: '#E5DFD1', fg: '#1B1B19' },
  paper: { bg: '#F1EEE5', fg: '#3D3D39' },
  sage: { bg: '#C9D3BF', fg: '#26301F' },
  clay: { bg: '#E2BFA8', fg: '#3B2116' },
  sky: { bg: '#BCCCDA', fg: '#1C2A38' },
  plum: { bg: '#D3C0D2', fg: '#33213A' },
  ochre: { bg: '#E6CF95', fg: '#3A2E0E' },
};

export interface CoverSvgOptions {
  seedId: string;
  category: CookbookCategory;
  tone: CoverTone;
  width: number;
  height: number;
}

/**
 * The cookbook cover art as a self-contained SVG string, for documents that
 * are not React trees (the designed PDF). Same generator as CookbookCover, so a
 * seed draws the same motif; colours are inlined (light theme always) and the
 * grain filter is left out, since a print render would rasterise it. Every
 * value in the output is a number or one of the fixed tone colours, so the
 * markup carries no user text.
 */
export function coverSvgMarkup({ seedId, category, tone, width, height }: CoverSvgOptions): string {
  const { bg, fg } = LIGHT_COVER_TONES[tone] ?? LIGHT_COVER_TONES.ink;
  const style = { color: fg, '--cover-bg': bg } as React.CSSProperties;
  return renderToStaticMarkup(
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
      style={style}
    >
      <rect width={width} height={height} fill={bg} />
      <g stroke="currentColor" fill="none">
        {drawCoverArt(seedId, category, width, height)}
      </g>
    </svg>,
  );
}
