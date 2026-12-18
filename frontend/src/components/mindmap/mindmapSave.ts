// Coordinate remounts (split ↔ modal) without sharing revisions across editors.
type Commit = { revision: number }
const writes = new Map<string, { owner: object; result: Promise<Commit> }>()

export function waitForMindmapSave(key: string) {
  return writes.get(key)?.result
}

export function queueMindmapSave<T extends Commit>(
  key: string, owner: object, expected: number | undefined,
  save: (revision: number | undefined) => Promise<T>,
): Promise<T> {
  const previous = writes.get(key)
  const result = (async () => {
    const prior = await previous?.result.catch(() => undefined)
    // Only advance the revision for a newer edit from the same editor.
    return save(expected !== undefined && prior && previous?.owner === owner
      ? Math.max(expected, prior.revision) : expected)
  })()
  writes.set(key, { owner, result })
  const clear = () => {
    if (writes.get(key)?.result === result) writes.delete(key)
  }
  void result.then(clear, clear)
  return result
}
