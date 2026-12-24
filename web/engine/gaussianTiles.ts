import type { GaussianRasterTiles } from './gaussian.ts';

const MAX_BITSET_ID = 1_048_576;

/**
 * Return a per-index uniqueness guard for `ids`, using a compact bitset for dense
 * uint32 ranges and falling back to a `Set` when an ID exceeds `MAX_BITSET_ID`.
 */
export function createUniqueIdChecker(ids: Uint32Array, errorMessage: string): (index: number) => void {
  if (ids.length === 0) return () => {};
  let maxId = 0;
  let useBitset = ids instanceof Uint32Array;
  if (useBitset) {
    for (let index = 0; index < ids.length; index++) {
      const id = ids[index];
      if (id > maxId) {
        maxId = id;
        if (maxId > MAX_BITSET_ID) {
          useBitset = false;
          break;
        }
      }
    }
  }
  if (useBitset) {
    const seen = new Uint32Array((maxId >>> 5) + 1);
    return (index: number) => {
      const id = ids[index];
      const word = id >>> 5;
      const mask = 1 << (id & 31);
      if ((seen[word] & mask) !== 0) throw new Error(errorMessage);
      seen[word] |= mask;
    };
  }
  const seen = new Set<number>();
  return (index: number) => {
    const id = ids[index];
    if (seen.has(id)) throw new Error(errorMessage);
    seen.add(id);
  };
}

/** Copy checked tile references without changing their stored compositing order. */
export function copyGaussianRasterTiles(tiles: GaussianRasterTiles, recordCount: number): GaussianRasterTiles {
  const { tileSize, columns, rows, packed } = tiles;
  if (!Number.isSafeInteger(tileSize) || tileSize <= 0
    || !Number.isSafeInteger(columns) || columns <= 0
    || !Number.isSafeInteger(rows) || rows <= 0) {
    throw new Error('Gaussian tile metadata must use positive safe integers');
  }
  const tileCount = columns * rows;
  if (!Number.isSafeInteger(tileCount) || packed.length < tileCount + 1 || packed[0] !== 0) {
    throw new Error('Gaussian tile offsets are malformed');
  }
  const referenceStart = tileCount + 1;
  const referenceCount = packed.length - referenceStart;
  if (packed[tileCount] !== referenceCount) throw new Error('Gaussian tile offsets must end at the reference count');
  for (let tile = 0; tile < tileCount; tile++) {
    if (packed[tile] > packed[tile + 1]) throw new Error('Gaussian tile offsets must be monotonic');
  }
  if (referenceCount > 0) {
    const seen = new Uint32Array(recordCount);
    const isUint32 = packed instanceof Uint32Array;
    let marker = 1;
    for (let tile = 0; tile < tileCount; tile++) {
      const begin = packed[tile], end = packed[tile + 1];
      if (begin === end) continue;
      for (let reference = begin; reference < end; reference++) {
        const id = packed[referenceStart + reference];
        if (id >= recordCount || (!isUint32 && (id >>> 0) !== id)) {
          throw new Error('Gaussian tile reference is out of range');
        }
        if (seen[id] === marker) throw new Error(`duplicate Gaussian tile reference at tile ${tile}`);
        seen[id] = marker;
      }
      marker++;
      if (marker === 0x100000000) {
        seen.fill(0);
        marker = 1;
      }
    }
  }
  return { tileSize, columns, rows, packed: packed.slice() };
}
