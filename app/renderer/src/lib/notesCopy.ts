/**
 * The structured Standard note, decomposed into the fields the note exports
 * consume: Copy notes (buildNotesMarkdown + buildNotesClipboardHtml), the PDF
 * (buildNotesHtml, notesPdf.ts) and the email text. One shared shape so they
 * cannot drift.
 */
export interface StructuredNoteSections {
  name: string;
  meta?: string;
  summary?: string;
  discussionAreas: { title: string; analysis?: string }[];
  keyPoints: string[];
  actionItems: string[];
  participants: string[];
}
