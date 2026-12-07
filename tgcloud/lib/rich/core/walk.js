/**
 * Single cycle-safe, depth-capped generic tree walker for canonical Bot API 10.5
 * `RichMessage` trees (`foldInline`, `foldBlocks`, `walkCaption`, `walkButton`).
 *
 * Mandatory zero-data-loss invariant:
 * - Unknown inline or block types NEVER return silent empty strings; they emit
 *   structured `warnings[]` and recursively extract known child subtrees plus all
 *   remaining primitive string and finite number leaves.
 * - Because callers only descend via the provided child recursion helpers, a node
 *   is never re-entered with itself already inside `state.ancestors`.
 */

import { MAX_WALK_DEPTH, getRichBlockSpec, getRichTextSpec } from '../spec/registry.js';
import { finiteNum, nonEmptyStr } from './textUtil.js';

const PRIORITY_STRUCTURAL_KEYS = Object.freeze([
  'summary',
  'text',
  'texts',
  'expression',
  'alternative_text',
  'blocks',
  'items',
  'cells',
  'buttons',
  'button',
  'caption',
  'credit',
]);

const PRIORITY_KEY_SET = new Set(PRIORITY_STRUCTURAL_KEYS);

function pushWarning(state, code, path, type, detail) {
  if (!state || !Array.isArray(state.warnings)) return;
  state.warnings.push({
    code,
    path,
    type: String(type ?? 'unknown'),
    detail: String(detail ?? ''),
  });
}

function trackDepth(state, depth) {
  if (state && typeof state.maxDepthSeen === 'number' && depth > state.maxDepthSeen) {
    state.maxDepthSeen = depth;
  }
}

/**
 * Creates a fresh mutable traversal state object passed through `foldBlocks` / `foldInline`.
 *
 * @param {object} [extra={}]
 * @returns {{ ancestors: Set<object>, warnings: Array<{ code: string, path: string, type: string, detail: string }>, maxDepthSeen: number, maxDepth: number }}
 */
export function createWalkState(extra = {}) {
  return {
    ancestors: new Set(),
    warnings: [],
    maxDepthSeen: 0,
    maxDepth: MAX_WALK_DEPTH,
    ...extra,
  };
}

function collectPrimitiveLeaves(value, keyPrefix, state, depth, out) {
  if (value === null || value === undefined || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    if (value.length > 0) out.push({ key: keyPrefix, value });
    return;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) out.push({ key: keyPrefix, value: String(value) });
    return;
  }
  if (typeof value !== 'object') return;
  if (depth > (state.maxDepth ?? MAX_WALK_DEPTH)) {
    pushWarning(
      state,
      'MAX_DEPTH_EXCEEDED',
      keyPrefix,
      Array.isArray(value) ? 'array' : value.type ?? 'object',
      `Stopped descending unknown value at depth ${depth}`
    );
    return;
  }
  if (state.ancestors.has(value)) {
    pushWarning(
      state,
      'CYCLE_DETECTED',
      keyPrefix,
      Array.isArray(value) ? 'array' : value.type ?? 'object',
      'Skipped cyclic reference inside unknown node'
    );
    return;
  }

  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        collectPrimitiveLeaves(value[i], `${keyPrefix}[${i}]`, state, depth + 1, out);
      }
      return;
    }
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      if (key === 'type' && typeof value[key] === 'string') continue;
      collectPrimitiveLeaves(value[key], keyPrefix ? `${keyPrefix}.${key}` : key, state, depth + 1, out);
    }
  } finally {
    state.ancestors.delete(value);
  }
}

/**
 * Recursively extracts all child text/blocks/scalars from an unknown inline or block node
 * so zero strings or numeric identifiers can ever vanish silently.
 *
 * @param {object} node
 * @param {object} state
 * @param {number} depth
 * @param {string} path
 * @param {{ renderInline?: Function, renderBlocks?: Function, renderCaption?: Function, renderButton?: Function }} [hooks={}]
 * @returns {{ renderedParts: Array<unknown>, extras: Array<{ key: string, value: string }> }}
 */
export function extractUnknownNodeValues(node, state, depth, path, hooks = {}) {
  const renderedParts = [];
  const extras = [];
  if (!node || typeof node !== 'object') return { renderedParts, extras };

  const pushRendered = (val) => {
    if (val === null || val === undefined) return;
    if (typeof val === 'string' && val.length === 0) return;
    renderedParts.push(val);
  };

  for (const key of PRIORITY_STRUCTURAL_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(node, key) || node[key] === undefined || node[key] === null) {
      continue;
    }
    const val = node[key];
    const childPath = `${path}.${key}`;
    if (
      (key === 'summary' ||
        key === 'text' ||
        key === 'texts' ||
        key === 'credit' ||
        key === 'expression' ||
        key === 'alternative_text') &&
      typeof hooks.renderInline === 'function'
    ) {
      pushRendered(hooks.renderInline(val, depth + 1, childPath));
    } else if (key === 'blocks' && Array.isArray(val) && typeof hooks.renderBlocks === 'function') {
      pushRendered(hooks.renderBlocks(val, depth + 1, childPath));
    } else if (key === 'caption' && typeof hooks.renderCaption === 'function') {
      pushRendered(hooks.renderCaption(val, depth + 1, childPath));
    } else if (key === 'button' && val && typeof val === 'object' && typeof hooks.renderButton === 'function') {
      pushRendered(hooks.renderButton(val, depth + 1, childPath));
    } else if (key === 'buttons' && Array.isArray(val) && typeof hooks.renderButton === 'function') {
      for (let i = 0; i < val.length; i += 1) {
        if (val[i] && typeof val[i] === 'object') {
          pushRendered(hooks.renderButton(val[i], depth + 1, `${childPath}[${i}]`));
        }
      }
    } else if (key === 'items' && Array.isArray(val)) {
      for (let i = 0; i < val.length; i += 1) {
        const item = val[i];
        if (item && typeof item === 'object' && Array.isArray(item.blocks) && typeof hooks.renderBlocks === 'function') {
          pushRendered(hooks.renderBlocks(item.blocks, depth + 1, `${childPath}[${i}].blocks`));
          for (const ik of Object.keys(item).sort()) {
            if (ik === 'blocks' || ik === 'type') continue;
            collectPrimitiveLeaves(item[ik], `items[${i}].${ik}`, state, depth + 1, extras);
          }
        } else {
          collectPrimitiveLeaves(item, `items[${i}]`, state, depth + 1, extras);
        }
      }
    } else {
      collectPrimitiveLeaves(val, key, state, depth + 1, extras);
    }
  }

  const extraKeys = Object.keys(node)
    .filter((k) => k !== 'type' && !PRIORITY_KEY_SET.has(k))
    .sort();
  for (const key of extraKeys) {
    collectPrimitiveLeaves(node[key], key, state, depth + 1, extras);
  }

  return { renderedParts, extras };
}

/**
 * Walks a `RichMessageButton` safely with cycle and depth protection.
 *
 * @param {unknown} button
 * @param {object} visitor
 * @param {object} state
 * @param {number} [depth=0]
 * @param {string} [path='button']
 * @returns {unknown}
 */
export function walkButton(button, visitor, state, depth = 0, path = 'button') {
  const empty = typeof visitor.empty === 'function' ? visitor.empty() : '';
  if (!button || typeof button !== 'object') return empty;
  if (depth > (state.maxDepth ?? MAX_WALK_DEPTH)) {
    pushWarning(state, 'MAX_DEPTH_EXCEEDED', path, 'button', `Button exceeded max walk depth ${state.maxDepth ?? MAX_WALK_DEPTH}`);
    return empty;
  }
  if (state.ancestors.has(button)) {
    pushWarning(state, 'CYCLE_DETECTED', path, 'button', 'Skipped cyclic RichMessageButton reference');
    return empty;
  }

  state.ancestors.add(button);
  try {
    const label = foldInline(button.text, visitor, state, depth + 1, `${path}.text`);
    if (typeof visitor.onButton === 'function') {
      return visitor.onButton(button, { label, state, depth, path });
    }
    return label;
  } finally {
    state.ancestors.delete(button);
  }
}

/**
 * Walks a `RichBlockCaption` (`{ text, credit }`) or inline `RichText` caption safely.
 *
 * @param {unknown} caption
 * @param {object} visitor
 * @param {object} state
 * @param {number} [depth=0]
 * @param {string} [path='caption']
 * @returns {{ text: unknown, credit: unknown }|null}
 */
export function walkCaption(caption, visitor, state, depth = 0, path = 'caption') {
  if (caption === null || caption === undefined) return null;
  const empty = typeof visitor.empty === 'function' ? visitor.empty() : '';

  if (typeof caption === 'string' || Array.isArray(caption)) {
    return {
      text: foldInline(caption, visitor, state, depth + 1, path),
      credit: empty,
    };
  }
  if (typeof caption !== 'object') return null;
  if (typeof caption.type === 'string') {
    return {
      text: foldInline(caption, visitor, state, depth + 1, path),
      credit: empty,
    };
  }

  if (depth > (state.maxDepth ?? MAX_WALK_DEPTH)) {
    pushWarning(state, 'MAX_DEPTH_EXCEEDED', path, 'caption', `Caption exceeded max walk depth ${state.maxDepth ?? MAX_WALK_DEPTH}`);
    return null;
  }
  if (state.ancestors.has(caption)) {
    pushWarning(state, 'CYCLE_DETECTED', path, 'caption', 'Skipped cyclic caption reference');
    return null;
  }

  state.ancestors.add(caption);
  try {
    const text =
      caption.text !== undefined
        ? foldInline(caption.text, visitor, state, depth + 1, `${path}.text`)
        : empty;
    const credit =
      caption.credit !== undefined
        ? foldInline(caption.credit, visitor, state, depth + 1, `${path}.credit`)
        : empty;
    return { text, credit };
  } finally {
    state.ancestors.delete(caption);
  }
}

/**
 * Generic, cycle-safe, depth-capped inline `RichText` folder.
 *
 * @param {unknown} node
 * @param {object} visitor
 * @param {object} state
 * @param {number} [depth=0]
 * @param {string} [path='text']
 * @returns {unknown}
 */
export function foldInline(node, visitor, state, depth = 0, path = 'text') {
  const empty = typeof visitor.empty === 'function' ? visitor.empty() : '';
  const joinInline =
    typeof visitor.joinInline === 'function'
      ? visitor.joinInline
      : (parts) => parts.join('');

  if (node === null || node === undefined) return empty;
  if (typeof node === 'string') {
    trackDepth(state, depth);
    return typeof visitor.onString === 'function'
      ? visitor.onString(node, { state, depth, path })
      : node;
  }
  if (typeof node === 'number') {
    if (!Number.isFinite(node)) return empty;
    const str = String(node);
    return typeof visitor.onString === 'function'
      ? visitor.onString(str, { state, depth, path })
      : str;
  }
  if (typeof node !== 'object') return empty;

  const limit = state.maxDepth ?? MAX_WALK_DEPTH;
  if (depth > limit) {
    pushWarning(
      state,
      'MAX_DEPTH_EXCEEDED',
      path,
      Array.isArray(node) ? 'array' : node.type ?? 'inline',
      `Inline RichText exceeded max walk depth (${limit})`
    );
    return empty;
  }

  if (state.ancestors.has(node)) {
    pushWarning(
      state,
      'CYCLE_DETECTED',
      path,
      Array.isArray(node) ? 'array' : node.type ?? 'inline',
      'Skipped cyclic RichText reference'
    );
    return empty;
  }

  state.ancestors.add(node);
  try {
    if (Array.isArray(node)) {
      const parts = [];
      for (let i = 0; i < node.length; i += 1) {
        const child = node[i];
        const childDepth = Array.isArray(child) ? depth + 1 : depth;
        parts.push(foldInline(child, visitor, state, childDepth, `${path}[${i}]`));
      }
      return joinInline(parts, { state, depth, path });
    }

    const nextDepth = depth + 1;
    trackDepth(state, nextDepth);
    const spec = getRichTextSpec(node.type);

    const ctx = {
      spec,
      state,
      depth: nextDepth,
      path,
      recurseInline: (child, childKey = 'text') =>
        foldInline(child, visitor, state, nextDepth, `${path}.${childKey}`),
      recurseButton: (btn, childKey = 'button') =>
        walkButton(btn, visitor, state, nextDepth, `${path}.${childKey}`),
    };

    if (spec) {
      if (typeof visitor.onInline === 'function') {
        return visitor.onInline(node, ctx);
      }
      if (spec.childField && node[spec.childField] !== undefined) {
        return ctx.recurseInline(node[spec.childField], spec.childField);
      }
      if (node.type === 'button' && node.button) {
        return ctx.recurseButton(node.button, 'button');
      }
      if (spec.displayField) {
        const display =
          nonEmptyStr(node[spec.displayField]) ??
          (spec.fallbackDisplayField ? nonEmptyStr(node[spec.fallbackDisplayField]) : null);
        if (display) return foldInline(display, visitor, state, nextDepth, `${path}.${spec.displayField}`);
      }
      return empty;
    }

    const unknownType = nonEmptyStr(node.type) ?? '(missing)';
    const extracted = extractUnknownNodeValues(node, state, nextDepth, path, {
      renderInline: (val, d, p) => foldInline(val, visitor, state, d, p),
      renderCaption: (val, d, p) => {
        const cap = walkCaption(val, visitor, state, d, p);
        if (!cap) return empty;
        return joinInline([cap.text, cap.credit].filter(Boolean), { state, depth: d, path: p });
      },
      renderButton: (btn, d, p) => walkButton(btn, visitor, state, d, p),
    });

    const extraSummary =
      extracted.extras.length > 0
        ? ` (extra fields: ${extracted.extras.map((e) => `${e.key}=${e.value}`).join(', ')})`
        : '';
    pushWarning(
      state,
      'UNKNOWN_INLINE_TYPE',
      path,
      unknownType,
      `Unrecognized RichText type "${unknownType}" preserved via fallback walker${extraSummary}`
    );

    if (typeof visitor.onUnknownInline === 'function') {
      return visitor.onUnknownInline(node, { ...ctx, extracted });
    }

    const fallbackTokens = [...extracted.renderedParts, ...extracted.extras.map((e) => e.value)];
    return joinInline(fallbackTokens, { state, depth: nextDepth, path });
  } finally {
    state.ancestors.delete(node);
  }
}

/**
 * Generic, cycle-safe, depth-capped `RichBlock[]` folder.
 *
 * @param {unknown} blocks
 * @param {object} visitor
 * @param {object} state
 * @param {number} [depth=0]
 * @param {string} [path='blocks']
 * @returns {unknown}
 */
export function foldBlocks(blocks, visitor, state, depth = 0, path = 'blocks') {
  const empty = typeof visitor.emptyBlock === 'function'
    ? visitor.emptyBlock()
    : typeof visitor.empty === 'function'
      ? visitor.empty()
      : '';
  const joinBlocks =
    typeof visitor.joinBlocks === 'function'
      ? visitor.joinBlocks
      : (parts) => parts.filter(Boolean).join('\n\n');

  if (!Array.isArray(blocks) || blocks.length === 0) return empty;

  const limit = state.maxDepth ?? MAX_WALK_DEPTH;
  if (depth > limit) {
    pushWarning(
      state,
      'MAX_DEPTH_EXCEEDED',
      path,
      'blocks',
      `Block array exceeded max walk depth (${limit})`
    );
    return empty;
  }

  if (state.ancestors.has(blocks)) {
    pushWarning(state, 'CYCLE_DETECTED', path, 'blocks', 'Skipped cyclic block array reference');
    return empty;
  }

  state.ancestors.add(blocks);
  try {
    const rendered = [];
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      const itemPath = `${path}[${i}]`;
      if (!block || typeof block !== 'object') continue;

      if (state.ancestors.has(block)) {
        pushWarning(
          state,
          'CYCLE_DETECTED',
          itemPath,
          nonEmptyStr(block.type) ?? 'block',
          'Skipped cyclic RichBlock reference'
        );
        continue;
      }

      const nextDepth = depth + 1;
      if (nextDepth > limit) {
        pushWarning(
          state,
          'MAX_DEPTH_EXCEEDED',
          itemPath,
          nonEmptyStr(block.type) ?? 'block',
          `RichBlock exceeded max walk depth (${limit})`
        );
        continue;
      }

      trackDepth(state, nextDepth);
      state.ancestors.add(block);
      try {
        const spec = getRichBlockSpec(block.type);
        const ctx = {
          spec,
          index: i,
          state,
          depth: nextDepth,
          path: itemPath,
          recurseInline: (child, childKey = 'text') =>
            foldInline(child, visitor, state, nextDepth, `${itemPath}.${childKey}`),
          recurseBlocks: (childBlocks, childKey = 'blocks', depthOffset = 0) =>
            foldBlocks(childBlocks, visitor, state, nextDepth + depthOffset, `${itemPath}.${childKey}`),
          recurseCaption: (caption, childKey = 'caption') =>
            walkCaption(caption, visitor, state, nextDepth, `${itemPath}.${childKey}`),
          recurseButton: (btn, childKey = 'button') =>
            walkButton(btn, visitor, state, nextDepth, `${itemPath}.${childKey}`),
        };

        if (spec) {
          const out =
            typeof visitor.onBlock === 'function' ? visitor.onBlock(block, ctx) : empty;
          if (out !== null && out !== undefined && out !== '') {
            rendered.push(out);
          }
          continue;
        }

        const unknownType = nonEmptyStr(block.type) ?? '(missing)';
        const extracted = extractUnknownNodeValues(block, state, nextDepth, itemPath, {
          renderInline: (val, d, p) => foldInline(val, visitor, state, d, p),
          renderBlocks: (val, d, p) => foldBlocks(val, visitor, state, d, p),
          renderCaption: (val, d, p) => {
            const cap = walkCaption(val, visitor, state, d, p);
            if (!cap) return empty;
            const joinIn =
              typeof visitor.joinInline === 'function'
                ? visitor.joinInline
                : (parts) => parts.filter(Boolean).join(' — ');
            return joinIn([cap.text, cap.credit].filter(Boolean), { state, depth: d, path: p });
          },
          renderButton: (btn, d, p) => walkButton(btn, visitor, state, d, p),
        });

        const extraSummary =
          extracted.extras.length > 0
            ? ` (extra fields: ${extracted.extras.map((e) => `${e.key}=${e.value}`).join(', ')})`
            : '';
        pushWarning(
          state,
          'UNKNOWN_BLOCK_TYPE',
          itemPath,
          unknownType,
          `Unrecognized RichBlock type "${unknownType}" preserved via fallback walker${extraSummary}`
        );

        if (typeof visitor.onUnknownBlock === 'function') {
          const out = visitor.onUnknownBlock(block, { ...ctx, extracted });
          if (out !== null && out !== undefined && out !== '') rendered.push(out);
        } else {
          const parts = [
            ...extracted.renderedParts,
            ...extracted.extras.map((e) => `${e.key}: ${e.value}`),
          ];
          const joined = joinBlocks(parts, { state, depth: nextDepth, path: itemPath });
          if (joined !== null && joined !== undefined && joined !== '') rendered.push(joined);
        }
      } finally {
        state.ancestors.delete(block);
      }
    }
    return joinBlocks(rendered, { state, depth, path });
  } finally {
    state.ancestors.delete(blocks);
  }
}

/**
 * Helper validating non-negative integer counts (e.g. `colspan` / `rowspan`).
 *
 * @param {unknown} value
 * @returns {number}
 */
export function positiveSpanOrOne(value) {
  const n = finiteNum(value);
  return n !== null && n >= 1 ? Math.floor(n) : 1;
}
