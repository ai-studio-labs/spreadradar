import type { AnyTickRecord, Dissemination, StoredSignal } from './types.js'

/**
 * Persistence for the scanner. Implementations: LocalJsonlTickStore (dev,
 * default), S3 + DynamoDB (M2 AWS deploy) — callers never know the difference.
 */
export interface TickStore {
  /** Append a batch of ticks to the immutable history. */
  appendTicks(records: AnyTickRecord[]): Promise<void>

  /**
   * Persist a signal write-once. Returns true if this signalId is new
   * (caller should alert), false if it was already stored (dedupe).
   */
  writeSignal(signal: StoredSignal): Promise<boolean>

  /** Whether a signalId has already been stored. */
  hasSignal(signalId: string): Promise<boolean>

  /** All stored signals (the alerter's work queue). */
  listSignals(): Promise<StoredSignal[]>

  /** Merge dissemination timestamps into a stored signal after alerts go out. */
  updateDissemination(signalId: string, update: Partial<Dissemination>): Promise<void>
}
