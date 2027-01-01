import Mpegts from 'mpegts.js'

import type { MediaDataSource, MpegtsConfig, MpegtsPlayerLike, PlayerFactory } from './types'

/**
 * The only module that imports mpegts.js at runtime. Keep it that way: the
 * client-only constraint ("mpegts.js touches `window` at module load") has
 * exactly one home, and tests can swap the whole thing via
 * createPlayerEngine's second parameter.
 */
// Mirrors mpegts.js PlayerEngineDedicatedThread.isSupported() (not exported).
function mseWorkerSupported(): boolean {
  if (typeof Worker === 'undefined') return false
  const scope = globalThis as {
    MediaSource?: { canConstructInDedicatedWorker?: boolean }
    ManagedMediaSource?: { canConstructInDedicatedWorker?: boolean }
  }
  return scope.MediaSource?.canConstructInDedicatedWorker === true || scope.ManagedMediaSource?.canConstructInDedicatedWorker === true
}

export const mpegtsFactory: PlayerFactory = {
  isSupported: () => Mpegts.isSupported(),
  mseWorkerSupported,
  createPlayer: (source: MediaDataSource, config: MpegtsConfig) =>
    Mpegts.createPlayer(source, config) as unknown as MpegtsPlayerLike,
}
