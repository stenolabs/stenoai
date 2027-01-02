'use strict';

// Extracted from main.js (RFC #327 phase 1). Pure: no electron, fs or module state.
const path = require('path');
const { normalizeMarkdownForParsing, userNotesLine } = require('./note-sections');
const { splitFrontmatter } = require('./frontmatter');

// Mirrors simple_recorder._parse_meeting_markdown so the detail page (get-meeting)
// can render .md meetings without a Python round-trip. The two parsers MUST stay
// byte-for-byte equivalent on everything they surface into session_info / the
// meeting dict — they drift silently otherwise (see #346, and #313 for a prior
// drift). Any change here has to land in _parse_meeting_markdown too.
// ' ' or one of \t \n \v \f \r (U+0009..U+000D).
const isAsciiSpace = (code) => code === 32 || (code >= 9 && code <= 13);
function trimAscii(text) {
  // Index scan instead of /^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g: that regex retried
  // its trailing alternative at every position of an inner whitespace run,
  // which is quadratic in the run length.
  let start = 0;
  let end = text.length;
  while (start < end && isAsciiSpace(text.charCodeAt(start))) start++;
  while (end > start && isAsciiSpace(text.charCodeAt(end - 1))) end--;
  return text.slice(start, end);
}

function parseMeetingMarkdown(content, mdPath) {
  // Python's read_text normalises CRLF and bare CR before parsing; the
  // helper does the same, and it is the one the note writers use, so list,
  // detail and edit paths all agree on where frontmatter ends (#613 follow-up).
  const meta = {};
  const split = splitFrontmatter(content);
  let body = split.body;
  if (split.frontmatter !== null) {
    const fmText = split.frontmatter.trim();
    // ASCII whitespace only, as Python's strip(' \t\n\r\f\v') does: String#trim
    // also removes a BOM or NBSP, which Python keeps, and a BOM before the
    // first heading would then be a heading here and body text there.
    body = trimAscii(body);
    for (const line of fmText.split('\n')) {
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      const key = line.slice(0, colon).trim();
      let value = line.slice(colon + 1).trim();
      if (value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1).replace(/\\(.)/g, '$1');
      } else if (value.startsWith('[')) {
        try {
          value = JSON.parse(value);
        } catch (_) {
          value = [];
        }
      } else if (value === 'null') {
        value = null;
      } else if (value === 'true') {
        value = true;
      } else if (value === 'false') {
        value = false;
      } else if (/^-?\d+$/.test(value)) {
        value = parseInt(value, 10);
      }
      meta[key] = value;
    }
  }

  body = normalizeMarkdownForParsing(body);

  // Parse markdown body into sections keyed by lowercased `## ` heading.
  const sections = {};
  let currentSection = null;
  let currentLines = [];
  const lines = body.split('\n');
  const notesAt = userNotesLine(lines);
  for (const [i, line] of lines.entries()) {
    if (line.startsWith('## ') && (notesAt === -1 || i <= notesAt)) {
      if (currentSection) sections[currentSection] = currentLines.join('\n').trim();
      currentSection = line.slice(3).trim().toLowerCase();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  if (currentSection) sections[currentSection] = currentLines.join('\n').trim();

  const participants = sections.participants
    ? sections.participants.split(',').map((p) => p.trim()).filter(Boolean)
    : [];

  const keyPoints = [];
  if (sections['key points']) {
    for (let line of sections['key points'].split('\n')) {
      line = line.trim();
      if (line.startsWith('- ')) keyPoints.push(line.slice(2));
    }
  }

  const actionItems = [];
  if (sections['action items']) {
    for (let line of sections['action items'].split('\n')) {
      line = line.trim();
      if (line.startsWith('- ')) actionItems.push(line.slice(2).replace('[ ] ', '').replace('[x] ', ''));
    }
  }

  const discussionAreas = [];
  if (sections['key topics']) {
    let currentTopic = null;
    let topicLines = [];
    for (const line of sections['key topics'].split('\n')) {
      if (line.startsWith('### ')) {
        if (currentTopic) {
          discussionAreas.push({ title: currentTopic, analysis: topicLines.join('\n').trim() });
        }
        currentTopic = line.slice(4).trim();
        topicLines = [];
      } else {
        topicLines.push(line);
      }
    }
    if (currentTopic) {
      discussionAreas.push({ title: currentTopic, analysis: topicLines.join('\n').trim() });
    }
  }

  const stem = path.basename(mdPath).replace(/\.md$/, '');
  const sessionInfo = {
    name: meta.title || stem,
    processed_at: meta.date || '',
    duration_seconds: meta.duration_seconds ?? null,
    summary_file: mdPath,
    output_language: meta.language ?? null,
    configured_language: meta.configured_language ?? null,
    detected_language: meta.detected_language ?? null,
  };
  if (meta.transcription_failed) {
    sessionInfo.transcription_failed = true;
    sessionInfo.reprocessable = Boolean(meta.reprocessable);
    if (meta.audio_file) sessionInfo.audio_file = meta.audio_file;
    if (meta.error) sessionInfo.error = meta.error;
  }
  if (meta.notes_generated === false) {
    sessionInfo.notes_generated = false;
  }
  // Mirror the Python list parser (_parse_meeting_markdown): the detail page
  // needs these markers too, or its Generate-notes CTA / processing affordance
  // never fires. notes_stale drives the floating "Generate notes" CTA after a
  // continue-recording append; is_live_transcript flags a live-sourced note;
  // processing is the instant-stop "finishing up" placeholder state.
  if (meta.notes_stale) {
    sessionInfo.notes_stale = true;
  }
  if (meta.is_live_transcript) {
    sessionInfo.is_live_transcript = true;
  }
  // The transcript misses part of the audio, and the recording was kept.
  if (meta.transcript_gaps) {
    sessionInfo.transcript_gaps = true;
  }
  if (meta.processing) {
    sessionInfo.processing = true;
  }
  // Early note (instant transcript): notes written from the live transcript
  // while the batch pass refines the transcript and notes in the background.
  if (meta.refining) {
    sessionInfo.refining = true;
  }

  return {
    session_info: sessionInfo,
    summary: sections.summary || '',
    participants,
    discussion_areas: discussionAreas,
    key_points: keyPoints,
    action_items: actionItems,
    transcript: sections.transcript || '',
    is_diarised: meta.is_diarised || false,
    diarised_text: meta.is_diarised ? sections.transcript || '' : null,
    user_notes: sections['user notes'] ?? null,
    folders: meta.folders || [],
    continued_recordings: Array.isArray(meta.continued_recordings) ? meta.continued_recordings : [],
  };
}

module.exports = { parseMeetingMarkdown, trimAscii };
