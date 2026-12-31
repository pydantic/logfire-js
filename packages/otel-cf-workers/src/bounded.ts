interface Entry<T> {
  count: number
  item: T
  size: number
}

/** Items up to a total count and size. When there is no room, it gives up the newest ordinary items first. */
export class BoundedItems<T> {
  private readonly entries = new Map<number, Entry<T>>()
  private readonly ordinary: number[] = []
  private readonly maxCount: number
  private nextId = 0
  private count = 0
  private importantCount = 0
  private importantSize = 0
  size = 0

  constructor(maxCount: number) {
    this.maxCount = maxCount
  }

  /** Returns what does not fit: `item` itself, or the ordinary items that made room for an important one. */
  add(item: T, { count = 1, important, maxSize, size }: { count?: number; important: boolean; maxSize: number; size: number }): T[] {
    const fits = (heldCount: number, heldSize: number) => heldCount + count <= this.maxCount && heldSize + size <= maxSize
    const dropped: T[] = []
    if (this.entries.size > 0 && !fits(this.count, this.size)) {
      if (!important || (this.importantCount > 0 && !fits(this.importantCount, this.importantSize))) {
        return [item]
      }
      while (this.ordinary.length > 0 && !fits(this.count, this.size)) {
        dropped.push(this.removeNewestOrdinary())
      }
    }
    this.entries.set(this.nextId, { count, item, size })
    this.count += count
    this.size += size
    if (important) {
      this.importantCount += count
      this.importantSize += size
    } else {
      this.ordinary.push(this.nextId)
    }
    this.nextId += 1
    return dropped
  }

  items(): T[] {
    return Array.from(this.entries.values(), ({ item }) => item)
  }

  private removeNewestOrdinary(): T {
    const id = this.ordinary.pop() as number
    const entry = this.entries.get(id) as Entry<T>
    this.entries.delete(id)
    this.count -= entry.count
    this.size -= entry.size
    return entry.item
  }
}
