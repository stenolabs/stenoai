import type { Segment } from '@/lib/transcriptSegments';

// Chat answers about a meeting cite transcript turns by their time, as
// `[12:34]` (CITATION_INSTRUCTIONS in src/chat_query.py). These helpers find
// those times in an answer and the turn each one names.

const TIME = String.raw`\d{1,3}:[0-5]\d(?::[0-5]\d)?`;
/** `[12:34]`, and the lists and ranges models write: `[12:34, 1:02:03]`. */
const CITATION_RE = new RegExp(String.raw`\[${TIME}(?:\s*[,;–-]\s*${TIME})*\]`, 'g');

function toSeconds(time: string): number {
  return time.split(':').reduce((total, part) => total * 60 + Math.floor(Number(part)), 0);
}

/**
 * The index of the turn that starts at each second. A second is left out when
 * it does not name one passage: a resumed recording counts from 00:00 again,
 * so the same time can stand for two different moments. Neighbouring turns in
 * the same second are one passage, and its first turn is used.
 */
export function turnIndexBySecond(segments: readonly Segment[]): Map<number, number> {
  const first = new Map<number, number>();
  const last = new Map<number, number>();
  const ambiguous = new Set<number>();
  segments.forEach((segment, index) => {
    if (!segment.timestamp) return;
    const seconds = toSeconds(segment.timestamp);
    if (!first.has(seconds)) first.set(seconds, index);
    else if (last.get(seconds) !== index - 1) ambiguous.add(seconds);
    last.set(seconds, index);
  });
  ambiguous.forEach((seconds) => first.delete(seconds));
  return first;
}

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName: string; hProperties: Record<string, string> };
}

function splitCitations(value: string): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  let cursor = 0;
  const textUpTo = (end: number) => {
    if (end > cursor) nodes.push({ type: 'text', value: value.slice(cursor, end) });
  };
  for (const citation of value.matchAll(CITATION_RE)) {
    for (const time of citation[0].matchAll(new RegExp(TIME, 'g'))) {
      const start = citation.index + time.index;
      textUpTo(start);
      cursor = start + time[0].length;
      nodes.push({
        type: 'citation',
        // Rendered by CitationButton (lib/markdown.tsx).
        data: { hName: 'button', hProperties: { value: String(toSeconds(time[0])) } },
        children: [{ type: 'text', value: time[0] }],
      });
    }
  }
  textUpTo(value.length);
  return nodes;
}

/** Remark plugin: mark the cited times in running text. Code has no text
 *  nodes, and a link already leads somewhere, so both stay as they are. */
export function remarkCitations() {
  const visit = (node: MarkdownNode) => {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return;
    node.children = node.children.flatMap((child) => {
      if (child.type === 'text' && child.value) return splitCitations(child.value);
      visit(child);
      return [child];
    });
  };
  return (tree: unknown) => visit(tree as MarkdownNode);
}
