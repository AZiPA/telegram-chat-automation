import { db } from 'sdk';
import { and, eq, sql } from 'sdk/db';
import { mediaBatches } from '../../schema.js';
import { RETENTION_DAYS, toTimestampMs, toUnixSeconds } from '../config.js';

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

function extractReturningRows(result, opLabel) {
  if (Array.isArray(result)) return result;
  if (result && typeof result === 'object' && Array.isArray(result.rows)) {
    console.warn('[mediaBatchRepo] Unexpected wrapped returning result', {
      op: opLabel,
      rowCount: result.rows.length,
    });
    return result.rows;
  }
  console.warn('[mediaBatchRepo] Non-array returning result', {
    op: opLabel,
    resultType: result === null ? 'null' : typeof result,
  });
  return [];
}

function normalizeMediaBatchRow(row, contextLabel) {
  if (!row || typeof row !== 'object') return null;
  if (Array.isArray(row.items)) return row;

  if (typeof row.items === 'string') {
    try {
      const parsed = JSON.parse(row.items);
      if (Array.isArray(parsed)) {
        console.warn('[mediaBatchRepo] Parsed stringified items JSON', {
          batchId: row.id ?? null,
          context: contextLabel,
          count: parsed.length,
        });
        return { ...row, items: parsed };
      }
      console.error('[mediaBatchRepo] Parsed items JSON is not an array', {
        batchId: row.id ?? null,
        context: contextLabel,
        parsedType: parsed === null ? 'null' : typeof parsed,
      });
      return { ...row, items: null };
    } catch (err) {
      console.error('[mediaBatchRepo] Failed to parse stringified items JSON', {
        batchId: row.id ?? null,
        context: contextLabel,
        errorName: err?.name ?? 'Error',
      });
      return { ...row, items: null };
    }
  }

  console.error('[mediaBatchRepo] Invalid batch items shape', {
    batchId: row.id ?? null,
    context: contextLabel,
    itemsType: row.items === null ? 'null' : typeof row.items,
  });
  return { ...row, items: null };
}

/**
 * Returns true if the given `media_batches` row is missing or past its `expiresAt` timestamp.
 * Supports `Date` (including cross-realm), unix seconds/ms numbers, numeric strings, and ISO strings,
 * and treats epoch `0` explicitly without falling back to `Date.now()`.
 *
 * @param {object|null|undefined} batch
 * @param {Date|number|string} [now=new Date()]
 * @returns {boolean}
 */
export function isMediaBatchExpired(batch, now = new Date()) {
  if (!batch || batch.expiresAt === null || batch.expiresAt === undefined) return true;
  const expiresMs = toTimestampMs(batch.expiresAt);
  if (expiresMs === null) return true;
  const parsedNowMs = now !== null && now !== undefined ? toTimestampMs(now) : Date.now();
  const effectiveNowMs = parsedNowMs !== null ? parsedNowMs : Date.now();
  return expiresMs <= effectiveNowMs;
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
    const result = await db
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

    const rows = extractReturningRows(result, 'createMediaBatch');
    const created = rows[0];
    if (created && typeof created.id === 'string' && created.id.length > 0) {
      return normalizeMediaBatchRow(created, 'create');
    }
    if (created) {
      console.warn('[mediaBatchRepo] Created row missing valid string id', {
        attempt,
        idType: created.id === null ? 'null' : typeof created.id,
      });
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
  const row = await db
    .select()
    .from(mediaBatches)
    .where(eq(mediaBatches.id, batchId))
    .get();
  return normalizeMediaBatchRow(row, 'find');
}

/**
 * Atomically claims a cursor range via compare-and-swap (`cursor === expectedCursor` and unexpired).
 * Compares `expires_at` (`mode: 'timestamp'`, unix seconds) against an explicit integer parameter
 * via `sql` so standalone operators never suffer `Date` serialization drift in SQLite.
 * Returns the normalized updated row on success, or `null` on CAS miss / expiry.
 *
 * @param {string} batchId
 * @param {number} expectedCursor
 * @param {number} nextCursor
 * @param {Date|number|string} [now=new Date()]
 * @returns {Promise<object|null>}
 */
export async function advanceMediaBatchCursor(
  batchId,
  expectedCursor,
  nextCursor,
  now = new Date()
) {
  const nowSec = toUnixSeconds(now);
  const result = await db
    .update(mediaBatches)
    .set({ cursor: nextCursor })
    .where(
      and(
        eq(mediaBatches.id, batchId),
        eq(mediaBatches.cursor, expectedCursor),
        sql`${mediaBatches.expiresAt} > ${nowSec}`
      )
    )
    .returning();

  const rows = extractReturningRows(result, 'advanceMediaBatchCursor');
  return rows[0] ? normalizeMediaBatchRow(rows[0], 'advance') : null;
}

/**
 * Conditionally rolls back `cursor` from `claimedCursor` to `previousCursor` after a
 * transient Telegram send failure (429/5xx/network) or unexpected error so the next tap
 * resumes without duplicates.
 *
 * @param {string} batchId
 * @param {number} claimedCursor
 * @param {number} previousCursor
 * @returns {Promise<boolean>}
 */
export async function rollbackMediaBatchCursor(batchId, claimedCursor, previousCursor) {
  const result = await db
    .update(mediaBatches)
    .set({ cursor: previousCursor })
    .where(and(eq(mediaBatches.id, batchId), eq(mediaBatches.cursor, claimedCursor)))
    .returning();

  const rows = extractReturningRows(result, 'rollbackMediaBatchCursor');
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
