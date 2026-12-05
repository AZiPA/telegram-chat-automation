import { db } from 'sdk';
import { and, eq, gt } from 'sdk/db';
import { mediaBatches } from '../../schema.js';
import { RETENTION_DAYS } from '../config.js';

const BASE64URL_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const ID_BYTE_LEN = 9; // 72 bits -> 12 base64url chars -> "mc:<id>" is 15 UTF-8 bytes (< 24)
const MAX_CREATE_ATTEMPTS = 3;

function encodeBase64Url9Bytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += BASE64URL_CHARS[(n >>> 18) & 63];
    out += BASE64URL_CHARS[(n >>> 12) & 63];
    out += BASE64URL_CHARS[(n >>> 6) & 63];
    out += BASE64URL_CHARS[n & 63];
  }
  return out;
}

/**
 * Generates a 12-character URL-safe batch ID (`mc:<id>` = 15 UTF-8 bytes).
 *
 * @returns {string}
 */
export function generateMediaBatchId() {
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(ID_BYTE_LEN);
    globalThis.crypto.getRandomValues(bytes);
    return encodeBase64Url9Bytes(bytes);
  }

  let out = '';
  const ts = Date.now().toString(36).slice(-4);
  out += ts;
  while (out.length < 12) {
    out += BASE64URL_CHARS[Math.floor(Math.random() * BASE64URL_CHARS.length)];
  }
  return out.slice(0, 12);
}

function toTimestampMs(value) {
  if (value instanceof Date) return value.getTime();
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return num > 1e12 ? num : num * 1000;
}

/**
 * Returns true if the given `media_batches` row is missing or past its `expiresAt` timestamp.
 *
 * @param {object|null|undefined} batch
 * @param {Date} [now=new Date()]
 * @returns {boolean}
 */
export function isMediaBatchExpired(batch, now = new Date()) {
  if (!batch || batch.expiresAt == null) return true;
  return toTimestampMs(batch.expiresAt) <= now.getTime();
}

/**
 * Persists a new chunked media batch with default TTL `RETENTION_DAYS` and short URL-safe ID.
 *
 * @param {{
 *   peerChatId: number,
 *   topicId?: number|null,
 *   sourceType: string,
 *   items: Array<object>,
 *   cursor?: number,
 *   ttlDays?: number,
 * }} params
 * @returns {Promise<object>}
 */
export async function createMediaBatch({
  peerChatId,
  topicId = null,
  sourceType,
  items,
  cursor = 0,
  ttlDays = RETENTION_DAYS,
}) {
  const now = new Date();
  const safeTtlDays =
    typeof ttlDays === 'number' && Number.isFinite(ttlDays) && ttlDays > 0
      ? ttlDays
      : RETENTION_DAYS;
  const expiresAt = new Date(now.getTime() + safeTtlDays * 86400_000);
  const safeItems = Array.isArray(items) ? items : [];
  const safeCursor = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;

  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
    const id = generateMediaBatchId();
    const rows = await db
      .insert(mediaBatches)
      .values({
        id,
        peerChatId,
        topicId: typeof topicId === 'number' && topicId !== 0 ? topicId : null,
        sourceType: String(sourceType || 'rich_delete'),
        items: safeItems,
        cursor: safeCursor,
        createdAt: now,
        expiresAt,
      })
      .onConflictDoNothing()
      .returning();

    if (rows[0]) {
      return rows[0];
    }
  }

  throw new Error('Failed to allocate unique media_batches ID');
}

/**
 * Finds a `media_batches` row by its short primary key ID.
 *
 * @param {string} batchId
 * @returns {Promise<object|null>}
 */
export async function findMediaBatch(batchId) {
  if (typeof batchId !== 'string' || batchId.length === 0) return null;
  return await db
    .select()
    .from(mediaBatches)
    .where(eq(mediaBatches.id, batchId))
    .get();
}

/**
 * Atomically claims a cursor range via compare-and-swap (`cursor === expectedCursor` and unexpired).
 * Returns the updated row on success, or `null` on CAS miss / expiry.
 *
 * @param {string} batchId
 * @param {number} expectedCursor
 * @param {number} nextCursor
 * @param {Date} [now=new Date()]
 * @returns {Promise<object|null>}
 */
export async function advanceMediaBatchCursor(
  batchId,
  expectedCursor,
  nextCursor,
  now = new Date()
) {
  const rows = await db
    .update(mediaBatches)
    .set({ cursor: nextCursor })
    .where(
      and(
        eq(mediaBatches.id, batchId),
        eq(mediaBatches.cursor, expectedCursor),
        gt(mediaBatches.expiresAt, now)
      )
    )
    .returning();

  return rows[0] ?? null;
}

/**
 * Conditionally rolls back `cursor` from `claimedCursor` to `previousCursor` after a
 * transient Telegram send failure (429/5xx/network) so the next tap resumes without duplicates.
 *
 * @param {string} batchId
 * @param {number} claimedCursor
 * @param {number} previousCursor
 * @returns {Promise<boolean>}
 */
export async function rollbackMediaBatchCursor(batchId, claimedCursor, previousCursor) {
  const rows = await db
    .update(mediaBatches)
    .set({ cursor: previousCursor })
    .where(and(eq(mediaBatches.id, batchId), eq(mediaBatches.cursor, claimedCursor)))
    .returning();

  return rows.length > 0;
}

/**
 * Deletes a `media_batches` row by ID (on completion, expiry cleanup, or report failure rollback).
 *
 * @param {string} batchId
 * @returns {Promise<void>}
 */
export async function deleteMediaBatch(batchId) {
  if (typeof batchId !== 'string' || batchId.length === 0) return;
  await db.delete(mediaBatches).where(eq(mediaBatches.id, batchId)).run();
}
