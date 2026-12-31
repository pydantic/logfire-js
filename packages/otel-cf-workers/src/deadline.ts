export const EXPORT_DEADLINE_MS = 30_000

/** Waits until `promise` settles or the deadline passes. Returns whether it settled. */
export async function settledInTime(promise: Promise<unknown>, milliseconds: number = EXPORT_DEADLINE_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const settled = promise.then(
    () => true,
    () => true
  )
  const deadline = new Promise<boolean>((resolve) => {
    try {
      timer = setTimeout(() => {
        resolve(false)
      }, milliseconds)
    } catch {
      // The runtime limits active timers. An application at that limit loses the deadline, not its export.
    }
  })
  try {
    return await Promise.race([settled, deadline])
  } finally {
    clearTimeout(timer)
  }
}
