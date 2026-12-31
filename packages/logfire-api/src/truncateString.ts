/**
 * Truncates a string that exceeds `maxLength`, keeping both ends around a middle ellipsis the
 * way Python's `truncate_string` does. The tail is usually what tells two long values apart — a
 * URL's asset hash, an ID at the end of a path — so cutting only the head turned distinguishable
 * values into identical ones. Both cuts respect surrogate pairs.
 */
export function truncateString(str: string, maxLength: number): string {
  if (str.length <= maxLength) {
    return str
  }

  const half = Math.floor((maxLength - 3) / 2)
  return `${str.slice(0, floorCodePointBoundary(str, half))}...${str.slice(ceilCodePointBoundary(str, str.length - half))}`
}

/**
 * Largest index at or below `index` that does not fall between the halves of a
 * surrogate pair. Slicing counts UTF-16 code units, so an unadjusted cut can keep
 * only the high half of an astral character, and a lone surrogate has no UTF-8
 * encoding once the value is serialized. Use for `str.slice(0, index)`.
 */
export function floorCodePointBoundary(str: string, index: number): number {
  const code = str.charCodeAt(index - 1)
  return code >= 0xd800 && code <= 0xdbff ? index - 1 : index
}

/**
 * Smallest index at or above `index` that does not fall between the halves of a
 * surrogate pair. The mirror of `floorCodePointBoundary`, for `str.slice(index)`,
 * whose start can land on the low half of a pair.
 */
export function ceilCodePointBoundary(str: string, index: number): number {
  const code = str.charCodeAt(index)
  return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index
}
