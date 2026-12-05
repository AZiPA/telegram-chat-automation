import { HEADERS, LABELS, MAX_TEXT_LENGTH, formatHtmlTimestamp, getMediaTypeLabel } from '../config.js';
import { escapeHtml } from './formatting.js';
import { getEffectiveMediaType, isTextLikeRow } from './predicates.js';

/** Extracts display text and entity list from an archived or newly edited record. */
export function getDisplayTextAndEntities(record) {
  if (isTextLikeRow(record)) {
    const hasText = typeof record.text === 'string' && record.text.length > 0;
    return {
      text: hasText ? record.text : LABELS.emptyText,
      entities: hasText ? record.entities ?? null : null,
    };
  }
  if (typeof record.caption === 'string' && record.caption.length > 0) {
    return { text: record.caption, entities: record.captionEntities ?? null };
  }
  if (record.extra?.summary) {
    return { text: record.extra.summary, entities: null };
  }
  return { text: LABELS.emptyText, entities: null };
}

/** Builds HTML header lines for an edit notification. */
export function buildEditHeaderLines(
  storedRow,
  newContent,
  senderRaw,
  chatRaw,
  editedAt,
  mediaChanged,
  mediaSummary = null
) {
  const lines = [
    HEADERS.editedMessage,
    `${LABELS.sender}: ${escapeHtml(senderRaw || storedRow.senderName || 'Unknown')}`,
    `${LABELS.chat}: ${escapeHtml(chatRaw)}`,
    `${LABELS.editedAt}: ${formatHtmlTimestamp(editedAt)}`,
  ];
  if (mediaChanged) {
    const oldType = getEffectiveMediaType(storedRow);
    const newType = getEffectiveMediaType(newContent);
    lines.push(
      `${LABELS.mediaType}: ${escapeHtml(getMediaTypeLabel(oldType))} → ${escapeHtml(getMediaTypeLabel(newType))}`
    );
  }
  const forwardOrigin = newContent.extra?.forwardOrigin || storedRow.extra?.forwardOrigin;
  if (forwardOrigin) {
    lines.push(`${LABELS.forwardOrigin}: ${escapeHtml(forwardOrigin)}`);
  }
  if (typeof mediaSummary === 'string' && mediaSummary.length > 0) {
    lines.push(escapeHtml(mediaSummary));
  }
  return lines;
}

/** Builds HTML header for an edit to a previously unarchived message. */
export function buildUnarchivedHeaderHtml(record, senderRaw, chatRaw, editedAt) {
  const lines = [
    HEADERS.editedUnarchivedMessage,
    `${LABELS.sender}: ${escapeHtml(senderRaw)}`,
    `${LABELS.chat}: ${escapeHtml(chatRaw)}`,
    `${LABELS.mediaType}: ${escapeHtml(getMediaTypeLabel(getEffectiveMediaType(record)))}`,
    `${LABELS.editedAt}: ${formatHtmlTimestamp(editedAt)}`,
  ];
  if (record.extra?.forwardOrigin) {
    lines.push(`${LABELS.forwardOrigin}: ${escapeHtml(record.extra.forwardOrigin)}`);
  }
  lines.push(LABELS.divider);
  return lines.join('\n');
}

/** Returns a single-message expandable HTML diff for plain short text edits, or null otherwise. */
export function tryBuildCompactEditHtml(headerLines, storedRow, newContent) {
  const oldEntitiesLen = Array.isArray(storedRow.entities) ? storedRow.entities.length : 0;
  const newEntitiesLen = Array.isArray(newContent.entities) ? newContent.entities.length : 0;
  const oldText = typeof storedRow.text === 'string' ? storedRow.text : '';
  const newText = typeof newContent.text === 'string' ? newContent.text : '';

  if (
    !isTextLikeRow(storedRow) ||
    !isTextLikeRow(newContent) ||
    oldEntitiesLen > 0 ||
    newEntitiesLen > 0 ||
    oldText.length + newText.length > 3000
  ) {
    return null;
  }

  const oldDisplay = oldText.length > 0 ? oldText : LABELS.emptyText;
  const newDisplay = newText.length > 0 ? newText : LABELS.emptyText;
  const html = [
    headerLines.join('\n'),
    '',
    `<blockquote expandable>🔴 <b>Before:</b>\n<s>${escapeHtml(oldDisplay)}</s>\n\n🟢 <b>After:</b>\n<b>${escapeHtml(newDisplay)}</b></blockquote>`,
  ].join('\n');

  return html.length <= MAX_TEXT_LENGTH ? html : null;
}
