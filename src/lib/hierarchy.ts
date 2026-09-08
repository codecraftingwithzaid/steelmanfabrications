/**
 * Shared line-item hierarchy engine.
 *
 * A document's items are stored/passed as a FLAT array where every row knows
 * only its direct parent (`parentKey`, null = root). The displayed numbering
 * ("1", "1.1", "1.2.1" …) is NEVER stored — it is derived here from the
 * parent/child relationship plus sibling ordering (the array order).
 *
 * This is the single source of truth used by the editor, the live preview,
 * the print template and the PDF, so numbering + ordering are always identical
 * everywhere. It is intentionally UI-agnostic and pure (no React, no DOM).
 */

/** Minimal shape every hierarchy operation needs. */
export interface HierarchyItem {
  key: string;
  parentKey: string | null;
}

/** A flattened, numbered node in document (pre-order) reading order. */
export interface HierarchyNode<T extends HierarchyItem> {
  item: T;
  /** Dotted display number, e.g. "1", "1.2", "1.2.1". */
  number: string;
  /** Numeric segments of `number` (useful for formatting). */
  segments: number[];
  /** Depth from root (root = 0). */
  depth: number;
  /** True when this node has at least one child. */
  hasChildren: boolean;
}

/**
 * Group items by their parentKey, preserving the incoming array order for
 * siblings. Runs in O(n) — no repeated scans of the array.
 */
function childrenByParent<T extends HierarchyItem>(
  items: T[],
): Map<string | null, T[]> {
  const map = new Map<string | null, T[]>();
  for (const item of items) {
    const pk = item.parentKey ?? null;
    const bucket = map.get(pk);
    if (bucket) bucket.push(item);
    else map.set(pk, [item]);
  }
  return map;
}

/**
 * Turn the flat item list into a numbered, depth-first (pre-order) node list.
 *
 * The output order is the correct "reading order" for the editor table, the
 * preview and the PDF: a parent immediately followed by its full subtree, then
 * the next sibling. Numbering is computed during the same traversal.
 *
 * Robust against malformed input: items whose parent is missing or whose
 * parentKey forms a cycle are treated as roots so nothing is ever dropped.
 */
export function buildHierarchy<T extends HierarchyItem>(
  items: T[],
): HierarchyNode<T>[] {
  if (items.length === 0) return [];

  const byKey = new Map<string, T>();
  for (const it of items) byKey.set(it.key, it);

  const children = childrenByParent(items);

  // Determine effective roots: parentKey null, OR parent missing, OR the
  // parentKey chain does not resolve to a real ancestor (orphan / cycle guard).
  const isRoot = (it: T): boolean => {
    const pk = it.parentKey ?? null;
    if (pk === null) return true;
    if (!byKey.has(pk)) return true; // dangling parent -> treat as root
    // Walk up; if we loop back to this item, it's part of a cycle -> root.
    let cur: string | null | undefined = pk;
    const seen = new Set<string>([it.key]);
    let guard = 0;
    while (cur != null) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      const parent = byKey.get(cur);
      if (!parent) return false; // resolves to a real (missing) ancestor tree
      cur = parent.parentKey ?? null;
      if (++guard > items.length + 1) return true;
    }
    return false;
  };

  const out: HierarchyNode<T>[] = [];
  const visited = new Set<string>();

  const walk = (item: T, prefix: number[], depth: number) => {
    if (visited.has(item.key)) return; // extra cycle safety
    visited.add(item.key);
    const kids = children.get(item.key) ?? [];
    out.push({
      item,
      number: prefix.join("."),
      segments: prefix,
      depth,
      hasChildren: kids.length > 0,
    });
    kids.forEach((child, i) => walk(child, [...prefix, i + 1], depth + 1));
  };

  const roots = items.filter(isRoot);
  roots.forEach((root, i) => walk(root, [i + 1], 0));

  // Safety net: append any item not reached (shouldn't happen) as a root so
  // the collection is never silently truncated.
  if (visited.size < items.length) {
    let n = roots.length;
    for (const it of items) {
      if (!visited.has(it.key)) walk(it, [++n], 0);
    }
  }

  return out;
}

/** Keys of every descendant of `key` (not including `key` itself). */
export function getDescendantKeys<T extends HierarchyItem>(
  items: T[],
  key: string,
): Set<string> {
  const children = childrenByParent(items);
  const result = new Set<string>();
  const stack = [...(children.get(key) ?? [])];
  while (stack.length) {
    const node = stack.pop()!;
    if (result.has(node.key)) continue;
    result.add(node.key);
    stack.push(...(children.get(node.key) ?? []));
  }
  return result;
}

/** True when `maybeAncestorKey` is `key` itself or one of its ancestors. */
function isSelfOrAncestor<T extends HierarchyItem>(
  items: T[],
  key: string,
  maybeAncestorKey: string,
): boolean {
  if (key === maybeAncestorKey) return true;
  const byKey = new Map(items.map((i) => [i.key, i] as const));
  let cur: string | null | undefined = byKey.get(key)?.parentKey ?? null;
  let guard = 0;
  while (cur != null) {
    if (cur === maybeAncestorKey) return true;
    cur = byKey.get(cur)?.parentKey ?? null;
    if (++guard > items.length + 1) break;
  }
  return false;
}

/**
 * Return `[startIndex, endIndexExclusive)` covering an item and its whole
 * subtree as a contiguous block, assuming `items` is in pre-order (which every
 * mutation here preserves). Falls back to just the item if not contiguous.
 */
function subtreeRange<T extends HierarchyItem>(
  items: T[],
  key: string,
): [number, number] {
  const start = items.findIndex((i) => i.key === key);
  if (start < 0) return [-1, -1];
  const descendants = getDescendantKeys(items, key);
  let end = start + 1;
  while (end < items.length && descendants.has(items[end].key)) end++;
  return [start, end];
}

/**
 * Insert a freshly-created child directly after its parent's existing subtree
 * (so it becomes the parent's last child) while keeping the array in pre-order.
 * When `parentKey` is null the new root is appended at the very end.
 */
export function insertChild<T extends HierarchyItem>(
  items: T[],
  parentKey: string | null,
  newItem: T,
): T[] {
  const child = { ...newItem, parentKey } as T;
  if (parentKey === null) return [...items, child];
  const [, end] = subtreeRange(items, parentKey);
  if (end < 0) return [...items, child];
  const next = [...items];
  next.splice(end, 0, child);
  return next;
}

/**
 * Remove an item and its entire subtree. Returns the remaining items plus the
 * removed block (in order) so callers can offer an exact undo.
 */
export function removeSubtree<T extends HierarchyItem>(
  items: T[],
  key: string,
): { items: T[]; removed: T[]; removedAt: number } {
  const [start, end] = subtreeRange(items, key);
  if (start < 0) return { items, removed: [], removedAt: -1 };
  const removed = items.slice(start, end);
  const next = [...items.slice(0, start), ...items.slice(end)];
  return { items: next, removed, removedAt: start };
}

/**
 * Duplicate an item and its whole subtree with brand-new keys (parent links
 * remapped), inserted immediately after the original block. `makeKey` supplies
 * fresh unique keys.
 */
export function duplicateSubtree<T extends HierarchyItem>(
  items: T[],
  key: string,
  makeKey: () => string,
): T[] {
  const [start, end] = subtreeRange(items, key);
  if (start < 0) return items;
  const block = items.slice(start, end);
  const keyMap = new Map<string, string>();
  for (const it of block) keyMap.set(it.key, makeKey());
  const clones = block.map((it) => ({
    ...it,
    key: keyMap.get(it.key)!,
    // Root of the block keeps its original parent; inner links are remapped.
    parentKey:
      it.key === key
        ? it.parentKey
        : keyMap.get(it.parentKey as string) ?? it.parentKey,
  })) as T[];
  const next = [...items];
  next.splice(end, 0, ...clones);
  return next;
}

/**
 * Move a dragged item (with its subtree) so it becomes a sibling of `overKey`,
 * placed directly after `overKey`'s subtree. Guards against dropping an item
 * into its own descendant (which would create a cycle). Keeps pre-order.
 */
export function moveSubtreeRelativeTo<T extends HierarchyItem>(
  items: T[],
  activeKey: string,
  overKey: string,
): T[] {
  if (activeKey === overKey) return items;
  // Cannot drop a node inside its own subtree.
  if (isSelfOrAncestor(items, overKey, activeKey)) return items;

  const [start, end] = subtreeRange(items, activeKey);
  if (start < 0) return items;
  const block = items.slice(start, end);
  const rest = [...items.slice(0, start), ...items.slice(end)];

  const over = items.find((i) => i.key === overKey);
  const targetParent = over ? over.parentKey ?? null : null;

  // Re-parent the moved subtree's root to sit beside the drop target.
  block[0] = { ...block[0], parentKey: targetParent } as T;

  // Insert after the drop target's full subtree within `rest`.
  const [, overEnd] = subtreeRange(rest, overKey);
  const insertAt = overEnd < 0 ? rest.length : overEnd;
  rest.splice(insertAt, 0, ...block);
  return rest;
}

/**
 * Nest an item under its immediate previous sibling (Tab / indent). No-op when
 * there is no previous sibling. Keeps pre-order.
 */
export function indentItem<T extends HierarchyItem>(
  items: T[],
  key: string,
): T[] {
  const nodes = buildHierarchy(items);
  const target = nodes.find((n) => n.item.key === key);
  if (!target) return items;
  const siblings = items.filter(
    (i) => (i.parentKey ?? null) === (target.item.parentKey ?? null),
  );
  const pos = siblings.findIndex((s) => s.key === key);
  if (pos <= 0) return items; // no previous sibling
  const newParentKey = siblings[pos - 1].key;

  const [start, end] = subtreeRange(items, key);
  const block = items.slice(start, end);
  const rest = [...items.slice(0, start), ...items.slice(end)];
  block[0] = { ...block[0], parentKey: newParentKey } as T;
  const [, np] = subtreeRange(rest, newParentKey);
  rest.splice(np, 0, ...block);
  return rest;
}

/**
 * Promote an item one level up so it becomes a sibling of its current parent
 * (Shift+Tab / outdent), placed directly after the parent's subtree. No-op for
 * root items. Keeps pre-order.
 */
export function outdentItem<T extends HierarchyItem>(
  items: T[],
  key: string,
): T[] {
  const self = items.find((i) => i.key === key);
  if (!self || self.parentKey == null) return items;
  const parent = items.find((i) => i.key === self.parentKey);
  const newParentKey = parent ? parent.parentKey ?? null : null;

  const [start, end] = subtreeRange(items, key);
  const block = items.slice(start, end);
  const rest = [...items.slice(0, start), ...items.slice(end)];
  block[0] = { ...block[0], parentKey: newParentKey } as T;
  const [, pEnd] = subtreeRange(rest, self.parentKey);
  const insertAt = pEnd < 0 ? rest.length : pEnd;
  rest.splice(insertAt, 0, ...block);
  return rest;
}
