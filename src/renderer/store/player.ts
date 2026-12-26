import { create } from 'zustand'
import {
  addToLibrary,
  applyRepeatMode,
  favoriteArtist,
  getFavoriteArtists,
  getMusicKit,
  getAutoplayTracks,
  loveSong,
  playAppleAutoplay,
  unfavoriteArtist,
  unloveSong,
} from '../utils/musickit-api'
import { smartShuffle } from '../utils/shuffle'
import { wasSkipped } from '../utils/taste'
import { toast } from './toast'

export interface NowPlayingItem {
  id: string
  title: string
  artistName: string
  /** Apple catalog artist id, if MusicKit surfaced one — drives the
   *  "tap artist name to open profile" links in the bar / full player. */
  artistId?: string
  albumName: string
  artworkUrl?: string
  durationMs: number
  /** "explicit" | "clean" | undefined. Lets us pause/skip the current
   *  track if the user toggles "Allow explicit content" off mid-playback. */
  contentRating?: string
}

/**
 * An entry in `playbackQueue`. `priority: true` marks a track the user
 * inserted via "Play Next" / "Add to Queue" — it survives shuffle toggles
 * (kept as a block right after the current track) and can't be wiped by
 * a re-shuffle of the source pool. `auto: true` marks an Autoplay (∞)
 * track; those always stay behind everything the user picked.
 * `pending: true` is only ever on index 0: queued while nothing was playing,
 * so it still has to be loaded instead of being treated as the current track.
 */
export interface QueueItem {
  id: string
  priority?: boolean
  auto?: boolean
  pending?: boolean
}

let navInFlight = false
let navLastAt = 0
const NAV_COOLDOWN_MS = 120

// Guards the radio continuation refill so overlapping triggers (track
// start + track end firing close together) can't double-fetch.
let extendInFlight = false
// Autoplay tracks surfaced in the current context. Outlives the queue
// entries themselves so skips and Previous still know where a track came from.
const autoplayIds = new Set<string>()
let autoplaySkipStreak = 0
// Where the current pass over the source starts inside `playedIds`
// (moves forward each time repeat-all loops).
let cycleStart = 0

const queueItem = (id: string): QueueItem => (autoplayIds.has(id) ? { id, auto: true } : { id })
// How many tracks should remain "up next" before we top the queue up with
// a same-vibe radio continuation. Keeping a small buffer ahead means the
// hand-off is seamless and we never hit genuine dead air at track-end.
const QUEUE_REFILL_THRESHOLD = 2
const AUTOPLAY_SEEDS = 5

// Rolling play-history cap. In-session state (playedIds) resets on every
// new context AND on app restart — this map persists across both and
// feeds the taste scorer's soft recency penalty (utils/taste.ts).
const RECENT_PLAYS_CAP = 600

// Bottom of the pause/play fade. Not 0: Chromium treats a zero-volume player
// as gone and removes it from the Windows media session, so pausing would
// make Çatalify vanish from the taskbar.
const FADE_FLOOR = 0.001

/**
 * Linear volume ramp for the pause/play fade. ~16ms steps (one frame).
 * Cheap and cancel-safe: a new fade simply overwrites mk.volume as it
 * runs; last writer wins, and the store's volume value is the truth the
 * next fade reads its target from.
 */
async function fadeVolume(mk: any, target: number, durationMs: number): Promise<void> {
  const start = typeof mk.volume === 'number' ? mk.volume : target
  if (Math.abs(start - target) < 0.01) { mk.volume = target; return }
  const steps = Math.max(1, Math.round(durationMs / 16))
  for (let i = 1; i <= steps; i++) {
    mk.volume = start + ((target - start) * i) / steps
    await new Promise((r) => setTimeout(r, 16))
  }
}

async function setQueueWithTimeout(mk: any, songId: string, timeoutMs = 5000): Promise<void> {
  // Back on our own queue — MusicKit's autoplay must not race it.
  try { if (mk.autoplayEnabled) mk.autoplayEnabled = false } catch {}
  await Promise.race([
    mk.setQueue({ song: songId }),
    new Promise<void>((_, reject) =>
      setTimeout(() => reject(new Error(`setQueue timeout after ${timeoutMs}ms`)), timeoutMs),
    ),
  ])
}

interface PlayerState {
  isReady: boolean
  isAuthorized: boolean
  isPlaying: boolean
  isBuffering: boolean
  nowPlaying: NowPlayingItem | null
  progressMs: number
  durationMs: number
  volume: number
  shuffle: boolean
  repeat: 'none' | 'one' | 'all'
  /**
   * The untouched source order of the current playback context (album /
   * playlist / library list). Never mutated after seed — shuffle-off
   * rebuilds `playbackQueue` from this so we can un-shuffle coherently.
   */
  originalPlaylist: string[]
  /**
   * The live queue. `playbackQueue[0]` is the currently playing track;
   * `playbackQueue[1..]` is what the user sees as "Up next". Entries
   * flagged `priority: true` are user-added (Play Next / Add to Queue)
   * and are preserved across shuffle toggles.
   */
  playbackQueue: QueueItem[]
  /**
   * Chronological history of track IDs the user has finished listening
   * to (tail = most recent). Drives the Previous button.
   */
  playedIds: string[]
  /**
   * Optional id → artistName map for the current source. Fed by
   * playAlbum / playPlaylist when the MusicKit response gives us artist
   * names for free. Used by `smartShuffle` to avoid artist clustering.
   */
  sourceArtists: Record<string, string>
  /**
   * Persistent id → lastPlayedAt(ms) map of everything that has started
   * playing, capped at RECENT_PLAYS_CAP entries. Unlike `playedIds` it
   * survives context re-seeds and app restarts; radio continuations
   * exclude anything played within RECENT_PLAY_EXCLUDE_MS.
   */
  recentPlays: Record<string, number>
  sleepTimerMs: number | null
  likedIds: Record<string, boolean>
  /**
   * "Allow explicit content" preference. When false, every list in
   * the app filters tracks/albums whose Apple `contentRating` is
   * `'explicit'`, and the queue won't pick them up either. Persists
   * under `settings.allowExplicit`.
   */
  allowExplicit: boolean
  /**
   * Catalog IDs of albums / artists / playlists the user has saved into
   * their Apple Music library from inside Çatalify. Synced TO Apple via
   * `addToLibrary()` and FROM Apple on every Library page load. Lets us
   * render "Saved" / "Added" state instantly without re-fetching the
   * library on every Album / Artist visit.
   */
  librarySaved: { albums: Record<string, boolean>; artists: Record<string, boolean> }

  setReady: (v: boolean) => void
  setAuthorized: (v: boolean) => void
  setNowPlaying: (item: NowPlayingItem | null) => void
  setProgress: (ms: number) => void
  setDuration: (ms: number) => void
  setPlaying: (v: boolean) => void
  setBuffering: (v: boolean) => void
  setVolume: (v: number) => void
  setShuffle: (v: boolean) => void
  setRepeat: (v: 'none' | 'one' | 'all') => void
  setSleepTimer: (minutes: number | null) => void
  toggleLike: (id: string) => void
  setLiked: (map: Record<string, boolean>) => void
  /**
   * Import Apple-side loves for these catalog ids into likedIds (additive
   * only). Call when a track list renders so hearts reflect favorites
   * made on other devices, not just clicks made in Çatalify.
   */
  syncLovedFor: (ids: string[]) => Promise<void>
  setAllowExplicit: (v: boolean) => void
  /**
   * Save / unsave a catalog item from the user's Apple Music library.
   * Optimistic — local state flips immediately, the network call runs
   * after; on failure the state is rolled back via the toast.
   */
  toggleLibraryAlbum: (id: string, albumSnapshot?: any) => Promise<void>
  toggleLibraryArtist: (id: string) => Promise<void>
  setLibrarySaved: (kind: 'albums' | 'artists', map: Record<string, boolean>) => void
  /**
   * Reconcile the followed-artists set from the user's actual Apple Music
   * library artists. Local favorites alone are fragile (a fresh install or
   * an old build leaves them empty); pulling /v1/me/library/artists makes
   * "Following" durable and self-healing. Best-effort + additive — it only
   * UNIONS new ids in, never removes a local favorite.
   */
  syncLibraryArtists: () => Promise<void>
  /**
   * Seed a fresh playback context after a MusicKit setQueue. `startId`
   * becomes `playbackQueue[0]`; the rest of the queue is derived from
   * `originalPlaylist` respecting the current shuffle flag. `artistMap`
   * is optional — present for album/playlist, absent for ad-hoc lists.
   */
  seedQueue: (originalPlaylist: string[], startId: string, artistMap?: Record<string, string>) => void
  /**
   * Reconcile store with an external nowPlaying change (MusicKit autoplay,
   * manual jump in Queue drawer, etc). Cheap no-op when the optimistic
   * update already aligned things.
   */
  advanceToTrack: (newId: string) => void
  /** Stamp a track as played-now in the persistent history (see recentPlays). */
  recordPlay: (id: string) => void
  /**
   * React to how a track ended. Skipping an Autoplay track drops that artist
   * from the rest of the Autoplay block; two in a row means the direction
   * is wrong, so the block is thrown away and refetched.
   */
  noteListen: (id: string, skipped: boolean, artistName?: string) => void
  /**
   * "Keep the flow going" — when the explicit queue is about to run dry,
   * top it up with Autoplay tracks seeded off what the user has actually
   * been listening to (see getAutoplayTracks).
   * Cheap no-op while enough tracks are still queued, while repeat is on,
   * or while a refill is already in flight.
   */
  extendQueue: () => Promise<void>

  play: () => Promise<void>
  pause: () => Promise<void>
  toggle: () => Promise<void>
  next: () => Promise<void>
  previous: () => Promise<void>
  seek: (ms: number) => Promise<void>
  cycleRepeat: () => void
  toggleShuffle: () => void
}

/**
 * Rebuild `playbackQueue` around a fixed current track, following the
 * shuffle flag. Order: current → user-added → source → Autoplay.
 * `playedIds` = already heard in this pass; shuffling never brings those
 * back before the rest of the list has had its turn.
 */
function buildQueue(opts: {
  originalPlaylist: string[]
  currentId: string | null
  shuffle: boolean
  priorityItems?: QueueItem[]
  autoItems?: QueueItem[]
  playedIds?: string[]
  artistMap?: Record<string, string>
  recentPlays?: Record<string, number>
}): QueueItem[] {
  const {
    originalPlaylist, currentId, shuffle, artistMap, recentPlays,
    priorityItems = [], autoItems = [], playedIds = [],
  } = opts
  const head: QueueItem[] = currentId ? [{ id: currentId }] : []
  const priorityIds = new Set(priorityItems.map((p) => p.id))
  const played = new Set(playedIds)
  const idx = currentId ? originalPlaylist.indexOf(currentId) : -1
  // In order and inside the source: carry on from the current position.
  // Otherwise (shuffling, or on a track from outside the source): whatever
  // hasn't been heard yet.
  const tail = !shuffle && idx >= 0
    ? originalPlaylist.slice(idx + 1).filter((id) => !priorityIds.has(id))
    : originalPlaylist.filter((id) => id !== currentId && !priorityIds.has(id) && !played.has(id))
  const ordered = shuffle
    ? smartShuffle(tail, { artistMap, recentPlays, previousId: currentId })
    : tail
  return [...head, ...priorityItems, ...ordered.map((id) => ({ id })), ...autoItems]
}

export const usePlayer = create<PlayerState>((set, get) => ({
  isReady: false,
  isAuthorized: false,
  isPlaying: false,
  isBuffering: false,
  nowPlaying: null,
  progressMs: 0,
  durationMs: 0,
  volume: 0.8,
  shuffle: false,
  repeat: 'none',
  originalPlaylist: [],
  playbackQueue: [],
  playedIds: [],
  sourceArtists: {},
  recentPlays: {},
  sleepTimerMs: null,
  likedIds: {},
  librarySaved: { albums: {}, artists: {} },
  allowExplicit: true,

  setReady: (v) => set({ isReady: v }),
  setAuthorized: (v) => set({ isAuthorized: v }),
  setNowPlaying: (item) => set({ nowPlaying: item }),
  setProgress: (ms) => {
    set({ progressMs: ms })
    const s = get().sleepTimerMs
    if (s && Date.now() >= s) {
      try { getMusicKit().pause() } catch {}
      set({ sleepTimerMs: null })
    }
  },
  setDuration: (ms) => set({ durationMs: ms }),
  setPlaying: (v) => set({ isPlaying: v }),
  setBuffering: (v) => set({ isBuffering: v }),
  setVolume: (v) => {
    set({ volume: v })
    try {
      getMusicKit().volume = v
    } catch {}
    window.bombo.store.set('volume', v)
  },
  setShuffle: (v) => {
    const current = get()
    if (current.shuffle === v) return
    set({ shuffle: v })
    // MusicKit's own shuffleMode stays off — we manage everything
    // client-side so "click song → play that exact song" never gets
    // re-rolled by MusicKit after setQueue.
    try {
      const mk = getMusicKit()
      mk.shuffleMode = 0
    } catch {}
    const currentId = current.playbackQueue[0]?.id ?? current.nowPlaying?.id ?? null
    if (current.originalPlaylist.length === 0) {
      // No source tracked (station / single-song radio) — nothing to
      // re-sequence. Leave the queue alone.
      window.bombo.store.set('shuffle', v)
      return
    }
    const priorityItems = current.playbackQueue.slice(1).filter((it) => it.priority)
    const nextQueue = buildQueue({
      originalPlaylist: current.originalPlaylist,
      currentId,
      shuffle: v,
      priorityItems,
      autoItems: current.playbackQueue.slice(1).filter((it) => it.auto),
      playedIds: current.playedIds.slice(cycleStart),
      artistMap: current.sourceArtists,
      recentPlays: current.recentPlays,
    })
    set({ playbackQueue: nextQueue })
    window.bombo.store.set('shuffle', v)
  },
  setRepeat: (v) => {
    set({ repeat: v })
    applyRepeatMode(v)
    window.bombo.store.set('repeat', v)
    if (v === 'none') {
      get().extendQueue().catch(() => {})
    } else {
      // Looping and Autoplay are mutually exclusive (same as Apple Music).
      const q = get().playbackQueue
      if (q.some((it, i) => i > 0 && it.auto)) {
        set({ playbackQueue: q.filter((it, i) => i === 0 || !it.auto) })
      }
    }
  },
  seedQueue: (originalPlaylist, startId, artistMap) => {
    const shuffle = get().shuffle
    const queue = buildQueue({
      originalPlaylist,
      currentId: startId,
      shuffle,
      artistMap,
      recentPlays: get().recentPlays,
    })
    autoplayIds.clear()
    autoplaySkipStreak = 0
    cycleStart = 0
    set({
      originalPlaylist,
      playbackQueue: queue,
      playedIds: [],
      sourceArtists: artistMap ?? {},
    })
    // Playback starts before the queue is seeded, so the now-playing
    // trigger was too early for this context. Fill short queues now.
    get().extendQueue().catch(() => {})
  },
  advanceToTrack: (newId) => {
    const state = get()
    const { playbackQueue, playedIds } = state
    // Optimistic path hit: next()/previous() already reshuffled the
    // queue before calling setQueue. Nothing to do here.
    if (playbackQueue[0]?.id === newId) {
      if (playbackQueue[0].pending) {
        set({ playbackQueue: [{ ...playbackQueue[0], pending: undefined }, ...playbackQueue.slice(1)] })
      }
      return
    }

    // Track appears downstream in the queue — user skipped ahead
    // (or Apple autoplay jumped forward). Move everything between
    // index 0 and newId into playedIds.
    const forwardIdx = playbackQueue.findIndex((it, i) => i > 0 && it.id === newId)
    if (forwardIdx > 0) {
      const consumed = playbackQueue.slice(0, forwardIdx).map((it) => it.id)
      set({
        playbackQueue: playbackQueue.slice(forwardIdx),
        playedIds: [...playedIds, ...consumed],
      })
      return
    }

    // Track is in history — user went backwards through something we
    // didn't route through previous(). Pop history back onto the queue.
    const historyIdx = playedIds.lastIndexOf(newId)
    if (historyIdx >= 0) {
      const reinsert = playedIds.slice(historyIdx + 1).reverse()
      const nextQueue: QueueItem[] = [
        { id: newId },
        ...reinsert.map(queueItem),
        ...playbackQueue,
      ]
      set({
        playbackQueue: nextQueue,
        playedIds: playedIds.slice(0, historyIdx),
      })
      return
    }

    // External jump (station autoplay surfacing a brand-new track,
    // search → play of something not in our context). Demote the old
    // head to played, install newId as the new head.
    const oldHead = playbackQueue[0]
    if (oldHead?.pending) {
      // Never played — it's still up next, not history.
      set({
        playbackQueue: [{ id: newId }, { ...oldHead, pending: undefined }, ...playbackQueue.slice(1)],
      })
      return
    }
    set({
      playbackQueue: [{ id: newId }, ...playbackQueue.slice(1)],
      playedIds: oldHead ? [...playedIds, oldHead.id] : playedIds,
    })
  },

  recordPlay: (id) => {
    if (!id) return
    const next = { ...get().recentPlays, [id]: Date.now() }
    const keys = Object.keys(next)
    if (keys.length > RECENT_PLAYS_CAP) {
      keys
        .sort((a, b) => next[a] - next[b])
        .slice(0, keys.length - RECENT_PLAYS_CAP)
        .forEach((k) => delete next[k])
    }
    set({ recentPlays: next })
    window.bombo.store.set('recentPlays', next)
  },

  extendQueue: async () => {
    if (extendInFlight) return
    const state = get()
    const { playbackQueue, repeat, originalPlaylist, playedIds, nowPlaying, recentPlays, likedIds } = state
    // Don't radio-continue while looping — repeat 'all' re-seeds the source
    // and repeat 'one' replays the track; both own "what plays next".
    if (repeat !== 'none') return
    // No tracked source pool means a MusicKit station/radio is driving
    // playback (playStation clears originalPlaylist). Leave it alone — the
    // station streams its own continuation; injecting ours would hijack it.
    if (originalPlaylist.length === 0) return
    // Enough already queued ahead of the current track — nothing to do.
    const upNext = playbackQueue.length - 1
    if (upNext > QUEUE_REFILL_THRESHOLD) return
    const currentId = playbackQueue[0]?.id ?? nowPlaying?.id ?? null
    if (!currentId || /^i\./i.test(currentId)) return

    // Seed off the last few tracks the user let play, newest first, so one
    // odd track can't drag the session somewhere else. Skipped ones don't count.
    const seeds = [currentId]
    for (let i = playedIds.length - 1; i >= 0 && seeds.length < AUTOPLAY_SEEDS; i--) {
      const id = playedIds[i]
      if (!seeds.includes(id) && !wasSkipped(id)) seeds.push(id)
    }
    if (seeds.length > 1 && wasSkipped(currentId)) seeds.shift()

    extendInFlight = true
    let stale = false
    try {
      const { ids, artistNames } = await getAutoplayTracks(
        seeds,
        new Set<string>([...playbackQueue.map((it) => it.id), ...playedIds, ...originalPlaylist]),
        { likedIds, recentPlays },
      )
      const cur = get()
      // The user started something else (or turned repeat on) mid-fetch.
      stale = cur.originalPlaylist !== originalPlaylist
      if (stale || cur.repeat !== 'none') return
      const have = new Set([...cur.playbackQueue.map((it) => it.id), ...cur.playedIds])
      const fresh = ids.filter((id) => !have.has(id))
      if (fresh.length === 0) return
      fresh.forEach((id) => autoplayIds.add(id))
      set({
        playbackQueue: [...cur.playbackQueue, ...fresh.map(queueItem)],
        sourceArtists: { ...cur.sourceArtists, ...artistNames },
      })
    } catch (err) {
      console.warn('[extendQueue] failed', err)
    } finally {
      extendInFlight = false
      if (stale) get().extendQueue().catch(() => {})
    }
  },

  noteListen: (id, skipped, artistName) => {
    if (!autoplayIds.has(id)) return
    if (!skipped) {
      autoplaySkipStreak = 0
      return
    }
    autoplaySkipStreak += 1
    const { playbackQueue, sourceArtists } = get()
    const dropAll = autoplaySkipStreak >= 2
    const artist = artistName ?? sourceArtists[id]
    if (dropAll) autoplaySkipStreak = 0
    // Index 0 is the track being started — leave it alone. extendQueue
    // runs once it's playing and refills.
    set({
      playbackQueue: playbackQueue.filter(
        (it, i) => i === 0 || !it.auto || (!dropAll && (!artist || sourceArtists[it.id] !== artist)),
      ),
    })
  },

  setSleepTimer: (minutes) => {
    const at = minutes ? Date.now() + minutes * 60_000 : null
    set({ sleepTimerMs: at })
  },

  toggleLike: (id) => {
    const next = { ...get().likedIds }
    const wasLiked = !!next[id]
    if (wasLiked) delete next[id]
    else next[id] = true
    set({ likedIds: next })
    window.bombo.store.set('likedIds', next)
    ;(wasLiked ? unloveSong(id) : loveSong(id)).catch((err) =>
      console.warn('Love sync failed for', id, err)
    )
  },
  setLiked: (map) => set({ likedIds: map }),
  syncLovedFor: async (ids) => {
    try {
      const { getLovedSongIds } = await import('../utils/musickit-api')
      const loved = await getLovedSongIds(ids)
      if (loved.length === 0) return
      const cur = get().likedIds
      const fresh = loved.filter((id) => !cur[id])
      if (fresh.length === 0) return
      const next = { ...cur }
      for (const id of fresh) next[id] = true
      set({ likedIds: next })
      window.bombo.store.set('likedIds', next)
    } catch (err) {
      console.warn('[syncLovedFor] failed', err)
    }
  },
  setAllowExplicit: (v) => {
    set({ allowExplicit: v })
    window.bombo.store.set('settings.allowExplicit', v)
    // If the user just turned the filter OFF and the currently playing
    // track is explicit, stop it. We pause rather than auto-skip — the
    // queue beneath might be all explicit too, and silently chaining
    // skips through 10 tracks would feel like the player broke. The
    // toast tells them what happened so they can pick something else.
    if (!v) {
      const np = get().nowPlaying
      if (np?.contentRating === 'explicit') {
        try {
          getMusicKit().pause()
        } catch {}
        toast.info(
          'Paused',
          `"${np.title}" is marked explicit. Pick another track or turn the setting back on.`,
        )
      }
    }
  },

  toggleLibraryAlbum: async (id, albumSnapshot) => {
    const current = get().librarySaved
    if (current.albums[id]) {
      // Removal needs the library-side ID (Apple's DELETE endpoint takes
      // l.xxxxxxxx, not the catalog id) which means another round-trip
      // we haven't wired yet. Tell the user where to do it for now.
      toast.info(
        'Already in library',
        'Remove it from the official Apple Music app — direct removal isn\'t wired here yet.',
      )
      return
    }
    // Optimistic flip + persist
    const next = {
      ...current,
      albums: { ...current.albums, [id]: true },
    }
    set({ librarySaved: next })
    window.bombo.store.set('librarySaved', next)
    try {
      await addToLibrary('albums', id)
      // Apple's /v1/me/library/albums response can lag 5–15 minutes
      // behind a successful POST while their CDN cache reindexes. To
      // bridge that window we stash the album snapshot locally; the
      // Library page merges it on top of Apple's response, then Library
      // dedupes once Apple finally surfaces the same id on its side.
      if (albumSnapshot) {
        const existing = (await window.bombo.store.get<any[]>(
          'optimisticLibraryAlbums',
        )) || []
        const dedupe = existing.filter(
          (a) => (a?.attributes?.playParams?.catalogId || a?.id) !== id,
        )
        const stamped = {
          ...albumSnapshot,
          attributes: {
            ...albumSnapshot.attributes,
            // Mark dateAdded NOW so the "Recent" sort puts it on top.
            dateAdded: new Date().toISOString(),
          },
        }
        window.bombo.store.set('optimisticLibraryAlbums', [stamped, ...dedupe])
      }
      toast.info('Added to library')
    } catch (err) {
      console.warn('addToLibrary albums failed', id, err)
      // Roll back on failure
      const rollback = { ...current }
      set({ librarySaved: rollback })
      window.bombo.store.set('librarySaved', rollback)
      toast.error('Couldn\'t add to library', String((err as any)?.message ?? err))
    }
  },

  toggleLibraryArtist: async (id) => {
    const current = get().librarySaved
    const wasFollowing = !!current.artists[id]
    // Optimistic toggle — flip first, sync to Apple after. Apple's
    // favorites endpoint is best-effort: if it fails we keep the local
    // state anyway so the user's Profile / Following grid stay coherent
    // with what they clicked. We only roll back on follow (not unfollow)
    // failures since those are rarer and the user expectation is binary.
    const nextArtists = { ...current.artists }
    if (wasFollowing) delete nextArtists[id]
    else nextArtists[id] = true
    const next = { ...current, artists: nextArtists }
    set({ librarySaved: next })
    window.bombo.store.set('librarySaved', next)
    try {
      if (wasFollowing) await unfavoriteArtist(id)
      else await favoriteArtist(id)
      toast.info(wasFollowing ? 'Unfollowed artist' : 'Following artist')
    } catch (err) {
      // Best-effort: keep local state, just warn. The server might 404
      // /v1/me/favorites on certain storefronts; we'd rather a user see
      // their UI react than block on Apple's intermittent endpoint.
      console.warn('[favorites] artist toggle failed (kept local state)', id, err)
      toast.info(
        wasFollowing ? 'Unfollowed (local only)' : 'Following (local only)',
        'Apple sync skipped — this storefront may not support artist favorites.',
      )
    }
  },

  setLibrarySaved: (kind, map) =>
    set({ librarySaved: { ...get().librarySaved, [kind]: map } }),

  syncLibraryArtists: async () => {
    try {
      // Source of truth = Apple FAVORITES (deliberate follows), NOT
      // /v1/me/library/artists. The old union from library artists put
      // every artist with ONE saved song into "Following" (users saw
      // 291 "followed" artists they never followed), polluting New
      // releases / My Mix / Blend taste.
      //   favorites readable → REPLACE the set with them (even if empty).
      //   favorites unreadable (null) → one-time purge to {} (flagged),
      //   because the polluted set is worse than an empty one; follows
      //   made in-app keep accumulating locally afterwards.
      const favIds = await getFavoriteArtists(200)
      const purged = await window.bombo.store.get<boolean>('followsPurgeV2')
      const cur = get().librarySaved
      let artists: Record<string, boolean>
      if (!purged) {
        // One-time cleanup: REBUILD from favorites alone (or empty when
        // favorites is unreadable) — flushes the old library pollution.
        artists = {}
        for (const id of favIds ?? []) artists[id] = true
        window.bombo.store.set('followsPurgeV2', true)
      } else if (favIds !== null) {
        // Post-purge: UNION favorites into local. Local entries are all
        // deliberate now, and some may be "local only" (storefronts where
        // the favorites POST fails) — never wipe those.
        artists = { ...cur.artists }
        for (const id of favIds) artists[id] = true
      } else {
        return
      }
      const curKeys = Object.keys(cur.artists)
      const nextKeys = Object.keys(artists)
      if (curKeys.length === nextKeys.length && curKeys.every((k) => artists[k])) return
      const next = { ...cur, artists }
      set({ librarySaved: next })
      window.bombo.store.set('librarySaved', next)
    } catch (err) {
      console.warn('[syncLibraryArtists] failed', err)
    }
  },

  play: async () => {
    try {
      const mk = getMusicKit()
      // Songs were queued while nothing was playing: load the first one.
      const head = get().playbackQueue[0]
      if (head?.pending) await setQueueWithTimeout(mk, head.id, 6000)
      // Fade-in: start silent, ramp to the user's volume. Reads as
      // "smooth" instead of the hard attack MusicKit gives by default.
      const target = get().volume
      mk.volume = FADE_FLOOR
      await mk.play()
      await fadeVolume(mk, target, 220)
    } catch (e) { console.error(e) }
  },
  pause: async () => {
    try {
      const mk = getMusicKit()
      const prev = get().volume
      await fadeVolume(mk, FADE_FLOOR, 180)
      await mk.pause()
      // Restore immediately post-pause so external play paths (media
      // keys, mini-player) that don't run our fade still get full volume.
      mk.volume = prev
    } catch (e) { console.error(e) }
  },
  toggle: async () => {
    const { isPlaying } = get()
    if (isPlaying) await get().pause()
    else await get().play()
  },
  next: async () => {
    const now = Date.now()
    if (navInFlight || now - navLastAt < NAV_COOLDOWN_MS) return
    navInFlight = true
    navLastAt = now
    try {
      const state = get()
      const { playbackQueue, playedIds, originalPlaylist, repeat, shuffle, sourceArtists } = state
      const mk = getMusicKit()

      // Head was queued while nothing was playing — it IS the next song.
      if (playbackQueue[0]?.pending) {
        await setQueueWithTimeout(mk, playbackQueue[0].id, 6000)
        await mk.play().catch(() => {})
        return
      }

      if (playbackQueue.length > 1) {
        // Optimistic advance — mutate store BEFORE setQueue so a second
        // rapid next() call can't re-use the same head and restart
        // the song we already advanced past.
        const [oldHead, ...rest] = playbackQueue
        const nextHead = rest[0]
        set({
          playbackQueue: rest,
          playedIds: oldHead ? [...playedIds, oldHead.id] : playedIds,
        })
        await setQueueWithTimeout(mk, nextHead.id, 6000)
        await mk.play().catch(() => {})
        return
      }

      // End of the list with repeat=all: start another pass. Shuffled
      // passes get a new order, and never reopen with the song that just ended.
      if (playbackQueue.length === 1 && repeat === 'all' && originalPlaylist.length > 0) {
        const lastId = playbackQueue[0].id
        const others = originalPlaylist.filter((id) => id !== lastId)
        const head = shuffle && others.length > 0
          ? smartShuffle(others, { artistMap: sourceArtists, recentPlays: state.recentPlays, previousId: lastId })[0]
          : originalPlaylist[0]
        const queue = buildQueue({
          originalPlaylist,
          currentId: head,
          shuffle,
          artistMap: sourceArtists,
          recentPlays: state.recentPlays,
        })
        cycleStart = playedIds.length + 1
        set({
          playbackQueue: queue,
          playedIds: [...playedIds, playbackQueue[0].id],
        })
        await setQueueWithTimeout(mk, head, 6000)
        await mk.play().catch(() => {})
        return
      }

      // Single-item queue, no loop — pull in Autoplay tracks.
      if (playbackQueue.length <= 1 && repeat === 'none') {
        await get().extendQueue()
        const q = get().playbackQueue
        if (q.length > 1) {
          const [oldHead, ...rest] = q
          const nextHead = rest[0]
          set({
            playbackQueue: rest,
            playedIds: oldHead ? [...get().playedIds, oldHead.id] : get().playedIds,
          })
          await setQueueWithTimeout(mk, nextHead.id, 6000)
          await mk.play().catch(() => {})
          return
        }
      }

      // Station: MusicKit owns the queue. Otherwise our Autoplay came back
      // empty and MusicKit's own is the last resort.
      if (originalPlaylist.length === 0) await mk.skipToNextItem()
      else await playAppleAutoplay()
    } catch (e) {
      console.error('[next] failed', e)
    } finally {
      navInFlight = false
    }
  },
  previous: async () => {
    const now = Date.now()
    if (navInFlight || now - navLastAt < NAV_COOLDOWN_MS) return
    navInFlight = true
    navLastAt = now
    try {
      const { progressMs, playedIds, playbackQueue } = get()
      const mk = getMusicKit()
      if (progressMs > 3000) {
        await mk.seekToTime(0).catch(() => {})
        return
      }
      if (playedIds.length > 0) {
        const prevId = playedIds[playedIds.length - 1]
        set({
          playbackQueue: [queueItem(prevId), ...playbackQueue],
          playedIds: playedIds.slice(0, -1),
        })
        await setQueueWithTimeout(mk, prevId, 6000)
        await mk.play().catch(() => {})
        return
      }
      if (typeof mk.skipToPreviousItem === 'function') {
        await mk.skipToPreviousItem()
      }
    } catch (e) {
      console.error('[previous] failed', e)
    } finally {
      navInFlight = false
    }
  },
  seek: async (ms) => {
    try {
      await getMusicKit().seekToTime(ms / 1000)
      set({ progressMs: ms })
    } catch (e) {
      console.error(e)
    }
  },
  cycleRepeat: () => {
    const order: Array<'none' | 'one' | 'all'> = ['none', 'all', 'one']
    const current = get().repeat
    const next = order[(order.indexOf(current) + 1) % order.length]
    get().setRepeat(next)
  },
  toggleShuffle: () => get().setShuffle(!get().shuffle),
}))
