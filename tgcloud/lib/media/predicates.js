/**
 * Returns true if an archived message row or extracted content represents an incoming
 * Telegram Rich Message — supporting both Phase 3B (`mediaType === 'rich_message'`)
 * and legacy pre-Phase-3B rows (`mediaType === 'text'` with `extra.isRichMessage === true`).
 *
 * @param {object|null|undefined} record
 * @returns {boolean}
 */
export function isRichMessageRow(record) {
  if (!record || typeof record !== 'object') return false;
  return record.mediaType === 'rich_message' || Boolean(record.extra?.isRichMessage);
}

/**
 * Returns true if a row or extracted content stores its primary body in `.text`
 * (plain text messages and flattened incoming Rich Messages).
 *
 * @param {object|null|undefined} record
 * @returns {boolean}
 */
export function isTextLikeRow(record) {
  if (!record || typeof record !== 'object') return false;
  return record.mediaType === 'text' || record.mediaType === 'rich_message';
}

/**
 * Normalizes legacy rich message rows (`'text'` + `extra.isRichMessage`) to `'rich_message'`
 * for consistent labeling and edit-type comparisons.
 *
 * @param {object|null|undefined} record
 * @returns {string|null}
 */
export function getEffectiveMediaType(record) {
  if (!record || typeof record !== 'object') return null;
  if (isRichMessageRow(record)) return 'rich_message';
  return record.mediaType ?? null;
}
