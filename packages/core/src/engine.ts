import type {
  MediaDataSource,
  MediaInfo,
  MpegtsConfig,
  MpegtsPlayerLike,
  PlayerEngine,
  PlayerEngineOptions,
  PlayerFactory,
  PlayerStatus,
  ReconnectConfig,
  StatisticsInfo,
} from './types'

import { mpegtsFactory } from './factory'

// Load-bearing low-latency defaults. `config` is shallow-merged over these
// ({ ...DEFAULT_CONFIG, ...config }) — passing `undefined` does not unset a
// default; omit the key.
const DEFAULT_CONFIG: MpegtsConfig = {
  // Transmux worker. Switched off per player in createPlayer() when the
  // dedicated MSE worker engine is available (one worker per player).
  enableWorker: true,
  // Chromium 108+: moves the whole MSE pipeline (MediaSource + SourceBuffer
  // appends) into the same worker as the transmuxer. Auto-detected and falls
  // back to the main-thread engine on other kernels, so it is safe by default.
  enableWorkerForMSE: true,
  reuseRedirectedURL: true,
  enableStashBuffer: false,
  // Latency control, tuned on a 24×720p wall (headless + host Chrome). With the
  // old 1.5/0.3 chaser + 0.7/0.3 liveSync every tile drifted past the thresholds
  // within a minute under load, so seeks fired continuously: 25-60 stalls/min
  // (rVFC gaps > 1s), ~6% dropped frames. Rate-based catch-up (liveSync) now
  // starts at 2s and converges to 1s; the seek-based chaser only rescues tiles
  // that are > 5s late: 0 stalls, ~2.8% drops, latency ≤ 5s. Sub-second
  // single-view users pass { liveSyncMaxLatency: 0.7, liveSyncTargetLatency: 0.3,
  // liveBufferLatencyMaxLatency: 1.5, liveBufferLatencyMinRemain: 0.3 }.
  liveBufferLatencyChasing: true,
  liveBufferLatencyChasingOnPaused: true,
  liveBufferLatencyMaxLatency: 5,
  liveBufferLatencyMinRemain: 2,
  liveSync: true,
  liveSyncMaxLatency: 2,
  liveSyncTargetLatency: 1,
  autoCleanupSourceBuffer: true,
  autoCleanupMaxBackwardDuration: 30,
  autoCleanupMinBackwardDuration: 10,
  fixAudioTimestampGap: true,
}

// mpegts.js createPlayer() routes these types to MSEPlayer (needs MediaSource);
// any other type (e.g. 'mp4') routes to NativePlayer (native <video>, no MSE).
// Only gate on isSupported() for the MSE-required set — otherwise we wrongly
// block native playback on MSE-less browsers (e.g. iOS Safari playing an mp4).
const MSE_REQUIRED_TYPES: string[] = ['mse', 'mpegts', 'm2ts', 'flv']

// mpegts.js auto-reconnects VOD internally but for live it throws
// UnrecoverableEarlyEof to the upper layer — so the engine owns live reconnect.
// These transient network error details are the ones worth retrying (not
// HttpStatusCodeInvalid, which is a permanent 4xx/5xx).
const RECONNECTABLE_ERRORS = new Set(['Exception', 'ConnectingTimeout', 'UnrecoverableEarlyEof'])

// mpegts.js Events values, kept local so the engine never imports mpegts.js
// at runtime (factory.ts holds the single runtime import).
const PLAYER_EVENTS = {
  ERROR: 'error',
  STATISTICS_INFO: 'statistics_info',
  MEDIA_INFO: 'media_info',
  RECOVERED_EARLY_EOF: 'recovered_early_eof',
  LOADING_COMPLETE: 'loading_complete',
} as const

interface Snapshot {
  url: string
  type: string
  isLive: boolean
  autoplay: boolean
  muted: boolean
  cors: boolean | undefined
  withCredentials: boolean | undefined
  hasAudio: boolean
  hasVideo: boolean
  duration: number | undefined
  filesize: number | undefined
  config: Partial<MpegtsConfig> | undefined
  autoReconnect: boolean
  reconnect: ReconnectConfig | undefined
  rebuild: { debounceMs?: number } | false | undefined
  autoPauseOnHidden: boolean | { delayMs?: number } | undefined
}

function resolve(o: PlayerEngineOptions): Snapshot {
  return {
    url: o.url,
    type: o.type ?? 'mse',
    isLive: o.isLive ?? true,
    autoplay: o.autoplay ?? true,
    muted: o.muted ?? true,
    cors: o.cors,
    withCredentials: o.withCredentials,
    hasAudio: o.hasAudio ?? true,
    hasVideo: o.hasVideo ?? true,
    duration: o.duration,
    filesize: o.filesize,
    config: o.config,
    autoReconnect: o.autoReconnect ?? true,
    reconnect: o.reconnect,
    rebuild: o.rebuild,
    autoPauseOnHidden: o.autoPauseOnHidden,
  }
}

/**
 * The canonical create signature: every key that forces a rebuild when it
 * changes. Adding a create-affecting option = one Snapshot field + one line
 * here, inherited by both framework adapters.
 */
function sourceEqual(a: Snapshot, b: Snapshot): boolean {
  if (
    a.url !== b.url ||
    a.type !== b.type ||
    a.isLive !== b.isLive ||
    a.cors !== b.cors ||
    a.withCredentials !== b.withCredentials ||
    a.hasAudio !== b.hasAudio ||
    a.hasVideo !== b.hasVideo ||
    a.duration !== b.duration ||
    a.filesize !== b.filesize
  ) {
    return false
  }
  // config is shallow-merged at create time → compare per key.
  const ac: Partial<MpegtsConfig> = a.config ?? {}
  const bc: Partial<MpegtsConfig> = b.config ?? {}
  const aKeys = Object.keys(ac) as Array<keyof MpegtsConfig>
  const bKeys = Object.keys(bc) as Array<keyof MpegtsConfig>
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((key) => bc[key] === ac[key])
}

export function createPlayerEngine(
  options: PlayerEngineOptions,
  playerFactory: PlayerFactory = mpegtsFactory,
): PlayerEngine {
  const video = options.video
  let opts = resolve(options)
  // Always read by reference at dispatch time — update() swaps it wholesale,
  // so adapters pass fresh closures without ref juggling.
  let handlers = options.handlers

  let player: MpegtsPlayerLike | null = null
  // Generation guard: bumped on every destroy so in-flight autoplay promise
  // callbacks bail instead of resurrecting a dead player or leaking status.
  let gen = 0
  // Whether the first create happened. Never reset: url teardown→restore goes
  // back through the debounced rebuild (Vue watcher parity).
  let created = false
  let recreateTimer: number | undefined
  let reconnectAttempts = 0
  let reconnectTimer: number | undefined
  let detachVideoEnded: (() => void) | undefined
  let destroyed = false
  let autoPaused = false
  let autoPauseTimer: number | undefined
  let autoPauseObserver: IntersectionObserver | undefined
  let autoPauseListening = false
  let intersecting = true
  let autoPauseDelayMs: number | null = null
  let resumeAutoplay = true

  function markPlaying() {
    reconnectAttempts = 0
    handlers?.onStatus?.('playing')
  }

  function destroyPlayer(silent = false) {
    gen++
    if (recreateTimer) {
      clearTimeout(recreateTimer)
      recreateTimer = undefined
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    detachVideoEnded?.()
    detachVideoEnded = undefined
    if (!player) return
    const p = player
    player = null
    const steps: Array<() => void> = [
      () => p.pause(),
      () => p.unload(),
      () => p.detachMediaElement(),
      () => p.destroy(),
    ]
    for (const step of steps) {
      try {
        step()
      } catch {
        // ignore cleanup errors: one failing step must not leak the rest
      }
    }
    if (!silent) handlers?.onStatus?.('nosignal')
  }

  function autoPauseDelay(): number | null {
    const v = opts.autoPauseOnHidden
    if (!v) return null
    return typeof v === 'object' ? (v.delayMs ?? 2000) : 2000
  }

  function isHidden(): boolean {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return true
    return !intersecting
  }

  function clearAutoPauseTimer() {
    if (autoPauseTimer !== undefined) {
      clearTimeout(autoPauseTimer)
      autoPauseTimer = undefined
    }
  }

  function suspendForHidden() {
    autoPauseTimer = undefined
    if (destroyed || autoPaused || !player || !isHidden()) return
    autoPaused = true
    // Resume honours user intent: a player the user had paused comes back paused.
    resumeAutoplay = opts.autoplay && !(video && video.paused)
    destroyPlayer(true)
    handlers?.onStatus?.('stopped')
  }

  function scheduleAutoSuspend(delayMs: number) {
    if (autoPauseTimer !== undefined || autoPaused || !player) return
    autoPauseTimer = window.setTimeout(suspendForHidden, delayMs)
  }

  function resumeAutoPaused() {
    if (!autoPaused) return
    autoPaused = false
    // Fresh-mount semantics: full reconnect budget, first retry at minDelay.
    reconnectAttempts = 0
    if (opts.url && video) createPlayer(resumeAutoplay)
  }

  function syncAutoPause() {
    if (destroyed || autoPauseDelayMs === null) return
    if (isHidden()) {
      scheduleAutoSuspend(autoPauseDelayMs)
    } else {
      clearAutoPauseTimer()
      resumeAutoPaused()
    }
  }

  function onVisibilityChange() {
    syncAutoPause()
  }

  function detachAutoPause() {
    if (typeof document !== 'undefined' && autoPauseListening) {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      autoPauseListening = false
    }
    autoPauseObserver?.disconnect()
    autoPauseObserver = undefined
  }

  function configureAutoPause() {
    const delay = autoPauseDelay()
    if (delay === null) {
      autoPauseDelayMs = null
      detachAutoPause()
      clearAutoPauseTimer()
      resumeAutoPaused()
      return
    }
    if (autoPauseDelayMs === null) {
      autoPauseDelayMs = delay
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityChange)
        autoPauseListening = true
      }
      if (typeof IntersectionObserver !== 'undefined' && video) {
        intersecting = true
        autoPauseObserver = new IntersectionObserver(
          (entries) => {
            const entry = entries[entries.length - 1]
            if (!entry) return
            intersecting = entry.isIntersecting
            syncAutoPause()
          },
          { threshold: 0 },
        )
        autoPauseObserver.observe(video)
      } else {
        intersecting = true
      }
      syncAutoPause()
      return
    }
    if (autoPauseDelayMs !== delay) {
      autoPauseDelayMs = delay
      if (autoPauseTimer !== undefined) {
        clearAutoPauseTimer()
        syncAutoPause()
      }
    }
  }

  function buildSource(): MediaDataSource {
    const source: MediaDataSource = {
      type: opts.type,
      isLive: opts.isLive,
      url: opts.url,
    }
    if (opts.cors !== undefined) source.cors = opts.cors
    if (opts.withCredentials !== undefined) source.withCredentials = opts.withCredentials
    // 默认 hasAudio/hasVideo: true，避免某些 FLV 流（如 ZLMediaKit）
    // 的 header flag 未标记音/视频导致对应包被丢弃（表现为黑屏/无声）
    source.hasAudio = opts.hasAudio
    source.hasVideo = opts.hasVideo
    if (opts.duration !== undefined) source.duration = opts.duration
    if (opts.filesize !== undefined) source.filesize = opts.filesize
    return source
  }

  // Live 重连: exponential backoff, capped; the burst resets on successful
  // playback (markPlaying). Retries are unlimited by default — a live source
  // that comes back hours later still recovers — capped by the 16s delay, and
  // the caller can bound it with `reconnect: { retries: 5 }`.
  function scheduleReconnect(): boolean {
    if (reconnectTimer !== undefined) return true
    const { retries = Infinity, minDelay = 1000, maxDelay = 16000 } = opts.reconnect ?? {}
    if (reconnectAttempts >= retries) return false
    const delay = Math.min(maxDelay, minDelay * 2 ** reconnectAttempts)
    reconnectAttempts++
    handlers?.onStatus?.('reconnecting')
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined
      createPlayer()
    }, delay)
    return true
  }

  // Shared by public play() and the autoplay flow. onFail runs only for the
  // current generation when the play promise rejects.
  function playOnce(onFail: () => void) {
    if (!player) return
    const myGen = gen
    // Re-sync muted on every play (pause() intentionally leaves it untouched).
    video.muted = opts.muted
    const result = player.play()
    if (result instanceof Promise) {
      result.then(
        () => {
          if (myGen !== gen) return
          markPlaying()
        },
        () => {
          if (myGen !== gen) return
          onFail()
        },
      )
    } else {
      markPlaying()
    }
  }

  function createPlayer(autoplayOverride = opts.autoplay) {
    // Consume the cold start on entry — even when the url/video guard or the
    // MSE gate bails below, later update()s must flow through the diff +
    // debounce path instead of re-entering createPlayer (and re-emitting
    // NotSupportedError) on every single call.
    created = true
    autoPaused = false
    destroyPlayer(true)
    const myGen = gen

    if (!opts.url || !video) return
    if (MSE_REQUIRED_TYPES.includes(opts.type) && !playerFactory.isSupported()) {
      handlers?.onError?.('NotSupportedError', 'MediaSource Extensions (MSE) are not supported by this browser', { type: opts.type })
      handlers?.onStatus?.('error')
      return
    }

    handlers?.onStatus?.('connecting')

    const mergedConfig: MpegtsConfig = { ...DEFAULT_CONFIG, ...opts.config }
    // One worker per player: with the MSE pipeline already in the dedicated
    // worker, the nested transmux worker only adds a thread and heap per player
    // (24×720p measured: 48→24 workers, −11% RSS, −57% worker heap, same
    // main-thread cost). Only when that engine is actually available; elsewhere
    // the transmux worker stays on so demuxing never lands on the main thread.
    if (mergedConfig.enableWorkerForMSE && opts.config?.enableWorker === undefined && playerFactory.mseWorkerSupported?.()) {
      mergedConfig.enableWorker = false
    }
    const source = buildSource()

    player = playerFactory.createPlayer(source, mergedConfig)
    player.attachMediaElement(video)

    let completeHandled = false
    const handleStreamComplete = (): void => {
      if (myGen !== gen || completeHandled) return
      completeHandled = true
      handlers?.onEnded?.()
      // A live stream closed by the server arrives here as a clean completion
      // with no error (mpegts.js never errors on ws close) — without a retry the
      // picture freezes on the last frame forever. VOD ends normally, so only
      // live streams reconnect.
      if (opts.autoReconnect && opts.isLive) scheduleReconnect()
    }
    // mpegts.js 1.8.2 的 dedicated-thread 引擎（enableWorkerForMSE=true）在 worker
    // 收到 LOADING_COMPLETE 后发出的 player_event 不带 extraData，主线程转发时会被
    // `'extraData' in packet` 分支丢弃；此时 MSE endOfStream 会让 <video> 触发 ended，
    // 用 video ended 兜底触发同一套自愈（主线程模式两者都到，completeHandled 去重）。
    const onVideoEnded = (): void => {
      if (myGen !== gen) return
      handleStreamComplete()
    }
    if (video) {
      video.addEventListener('ended', onVideoEnded)
      detachVideoEnded = () => video.removeEventListener('ended', onVideoEnded)
    }

    player.on(PLAYER_EVENTS.ERROR, (errorType: string, errorDetail: string, errorInfo: unknown) => {
      if (myGen !== gen) return
      handlers?.onError?.(errorType, errorDetail, errorInfo)
      if (
        opts.autoReconnect &&
        errorType === 'NetworkError' &&
        RECONNECTABLE_ERRORS.has(errorDetail) &&
        scheduleReconnect()
      ) {
        return // reconnect scheduled — not a terminal error
      }
      handlers?.onStatus?.('error')
    })

    player.on(PLAYER_EVENTS.STATISTICS_INFO, (info: StatisticsInfo) => {
      if (myGen !== gen) return
      handlers?.onStatistics?.(info)
    })
    player.on(PLAYER_EVENTS.MEDIA_INFO, (info: MediaInfo) => {
      if (myGen !== gen) return
      handlers?.onMediaInfo?.(info)
    })
    player.on(PLAYER_EVENTS.RECOVERED_EARLY_EOF, () => {
      if (myGen !== gen) return
      handlers?.onRecovered?.()
    })
    player.on(PLAYER_EVENTS.LOADING_COMPLETE, handleStreamComplete)

    player.load()

    if (autoplayOverride) {
      playOnce(() => {
        // 浏览器自动播放策略拦截了带声音的播放，降级为静音重试
        // （与 video.js 的 manualAutoplay_("any") 行为保持一致）
        if (!opts.muted && player) {
          video.muted = true
          const fallback = player.play()
          if (fallback instanceof Promise) {
            fallback.then(
              () => {
                if (myGen !== gen) return
                markPlaying()
              },
              () => {
                if (myGen !== gen) return
                handlers?.onStatus?.('stopped')
              },
            )
          } else {
            markPlaying()
          }
        } else {
          handlers?.onStatus?.('stopped')
        }
      })
    }
    syncAutoPause()
  }

  function update(next: PlayerEngineOptions) {
    const prev = opts
    handlers = next.handlers
    opts = resolve(next)

    if (!opts.url) {
      // Vue url-watcher parity: clearing the url tears down (nosignal only
      // when a player actually existed — destroyPlayer handles that).
      clearAutoPauseTimer()
      autoPaused = false
      destroyPlayer()
      configureAutoPause()
      return
    }
    configureAutoPause()
    if (!created) {
      // Cold start: engine constructed without url (or url arrived late).
      createPlayer()
      return
    }
    if (opts.muted !== prev.muted) {
      video.muted = opts.muted
    }
    if (!sourceEqual(prev, opts)) {
      // Suspended and still hidden: do not open a connection just to tear it
      // down again — resume recreates from the current opts.
      if (autoPaused && isHidden()) return
      // 重建: debounce collapsing rapid prop mutations (e.g. config slider)
      // into a single rebuild. `rebuild: false` rebuilds immediately.
      clearTimeout(recreateTimer)
      if (opts.rebuild === false) {
        createPlayer()
      } else {
        recreateTimer = window.setTimeout(() => {
          recreateTimer = undefined
          createPlayer()
        }, opts.rebuild?.debounceMs ?? 300)
      }
    }
  }

  function destroy(silent = false) {
    destroyed = true
    clearAutoPauseTimer()
    detachAutoPause()
    autoPauseDelayMs = null
    autoPaused = false
    destroyPlayer(silent)
  }

  // Mount parity: constructing with a url creates immediately (the adapters
  // used to call createPlayer() right in onMounted / first effect).
  configureAutoPause()
  if (opts.url && video) createPlayer()

  return {
    update,
    destroy,
    play: () => playOnce(() => handlers?.onStatus?.('stopped')),
    pause: () => {
      if (!player) return
      player.pause()
      handlers?.onStatus?.('stopped')
    },
    reload: () => createPlayer(),
    setMuted: (muted: boolean) => {
      video.muted = muted
    },
    getPlayer: () => player,
    getVolume: () => video.volume,
    setVolume: (volume: number) => {
      video.volume = volume
    },
    seek: (seconds: number) => {
      // player.currentTime routes through mpegts.js (range-load), not a bare
      // <video> assign which would bypass segment loading for VOD.
      if (player) player.currentTime = seconds
    },
    getCurrentTime: () => video.currentTime,
    getBufferedRanges: () => video.buffered ?? null,
    getStatistics: () => (player?.statisticsInfo as StatisticsInfo | undefined) ?? null,
  }
}
