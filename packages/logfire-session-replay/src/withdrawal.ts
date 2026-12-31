import { RECORDING_STORAGE_KEY } from './recordingIdentity'
import { safeSessionStorage } from './session'
import { uuidv7 } from './uuid'

// The browser package writes this key too, when replay is stopped before this package has loaded. It
// checks the recording key first, so neither name can change alone, and any new value is a withdrawal.
const WITHDRAWAL_STORAGE_KEY = 'lf_session_replay_withdrawn'

/** The mark of the last withdrawal in this tab. It holds no recorded content. */
export function readWithdrawal(): string | null {
  try {
    return safeSessionStorage()?.getItem(WITHDRAWAL_STORAGE_KEY) ?? null
  } catch {
    return null
  }
}

/**
 * Leave a mark for the other pages of this tab. The browser can keep an earlier page in memory and
 * restore it on Back, with its recorder state from before the withdrawal and without running the
 * application's consent check again.
 */
export function markWithdrawal(now: () => number, hasRecorded = false): void {
  try {
    const storage = safeSessionStorage()
    // A tab that never recorded has no page to warn, and nothing is stored about it. The application
    // can clear the storage before it stops replay, so a running replay does not depend on the key.
    if (storage !== null && (hasRecorded || storage.getItem(RECORDING_STORAGE_KEY) !== null)) {
      storage.setItem(WITHDRAWAL_STORAGE_KEY, uuidv7(now))
    }
  } catch {
    // Without storage, the application has to stop each page itself.
  }
}
