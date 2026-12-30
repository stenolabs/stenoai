/**
 * The structured Standard note, decomposed into the fields the note exports
 * consume: Copy notes and Markdown (buildNotesMarkdown +
 * buildNotesClipboardHtml), the PDF (buildNotesHtml, notesPdf.ts), and the
 * Slack and email text (noteShareText.ts). One shared shape so they cannot
 * drift.
 */
export interface StructuredNoteSections {
  name: string;
  meta?: string;
  /** The language the note was written in; the export headings follow it. */
  outputLanguage?: string | null;
  summary?: string;
  discussionAreas: { title: string; analysis?: string }[];
  keyPoints: string[];
  actionItems: string[];
  participants: string[];
}
