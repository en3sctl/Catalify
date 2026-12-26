/**
 * Typed helpers around the MusicKit JS global.
 * All network calls use music.api which auto-attaches developer + user tokens.
 */

export type MKInstance = any

let instance: MKInstance | null = null
let devToken: string | null = null
let readyPromise: Promise<MKInstance> | null = null
let lastMediaLicenseRecoveryAt = 0

export function getMusicKit(): MKInstance {
  if (!instance) throw new Error('MusicKit not configured yet')
  return instance
}

export function getDeveloperToken(): string | null {
  return devToken
}

/**
 * Waits for the global MusicKit script to load, then configures it with a fresh
 * developer token from the Electron main process.
 */
export function configureMusicKit(): Promise<MKInstance> {
  if (readyPromise) return readyPromise
  readyPromise = (async () => {
    devToken = await window.bombo.getDeveloperToken()
    // Optional override — only used as an initial hint. MusicKit will replace
    // this with the user's real subscription storefront after authorize().
    let envStorefront: string | null = null;
    try {
        envStorefront = await window.bombo.getStorefront();
    } catch (e) {
        envStorefront = null;
    }
    
    await waitForMusicKitGlobal();
    
    const config: any = {
      developerToken: devToken,
      app: { name: 'Catalify', build: '0.1.0' },
      suppressErrorDialog: true,
    }
    if (envStorefront && /^[a-z]{2}$/.test(envStorefront)) {
      config.storefrontId = envStorefront;
    }
    
    await window.MusicKit.configure(config);

    instance = window.MusicKit.getInstance();
    // MusicKit's `authorize()` internally calls `unauthorize()` first to wipe
    // any prior session. On a fresh Electron install there's no login cookie,
    // so Apple's `webPlayerLogout` / `unauthenticate` endpoints return 403,
    // which the library propagates as AUTHORIZATION_ERROR — killing the whole
    // login flow before the popup even opens. Replace the internal method
    // with a no-op so the cleanup step can't fail; a real logout is triggered
    // separately via our own `unauthorize()` helper when the user clicks
    // Sign Out, and at that point the session cookie exists so it succeeds.
    const originalUnauthorize = instance.unauthorize?.bind(instance)
    ;(instance as any).__realUnauthorize = originalUnauthorize
    instance.unauthorize = async () => {
      // no-op during authorize()-driven cleanup; real sign-out goes through
      // `unauthorize()` in this module which calls `__realUnauthorize`.
    }
    // Prefer standard bitrate first; some Electron/Widevine setups fail license
    // negotiation at higher variants and recover only after a manual downgrade.
    try { instance.bitrate = window.MusicKit.PlaybackBitrate?.STANDARD ?? 128 } catch {}
    // MusicKit's built-in autoplay stays OFF: its queue only ever holds one
    // song, so it would start its own pick at every track end and race our
    // queue. We ask the same Apple endpoint ourselves (getAutoplayTracks);
    // playAppleAutoplay() turns this on as a last resort.
    try { instance.autoplayEnabled = false } catch {}
    console.log(`[MusicKit] configured — initial storefront: ${instance.storefrontId}, authorized: ${instance.isAuthorized}`);

    // After auth, MusicKit updates storefrontId from the user's token.
    // Log the final resolved value so CONTENT_EQUIVALENT errors are easier to debug.
    instance.addEventListener('authorizationStatusDidChange', () => {
      console.log(`[MusicKit] post-auth storefront: ${instance.storefrontId}, authorized: ${instance.isAuthorized}`)
    })

    // Install a fetch interceptor to capture DRM license request/response bodies.
    // The server returns HTTP 200 but the JSON body may contain error details.
    const originalFetch = window.fetch
    window.fetch = async function (...args: any[]) {
      const [input, init] = args
      const url = typeof input === 'string' ? input : input?.url || ''
      const isLicense = url.includes('acquireWebPlaybackLicense') || url.includes('webPlayback')
      if (isLicense) {
        console.log('[DRM-fetch] →', init?.method || 'GET', url.slice(0, 120))
        if (init?.body) {
          try {
            const bodyStr = typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body as ArrayBuffer)
            // Log first 500 chars of the body to avoid flooding
            console.log('[DRM-fetch] request body:', bodyStr.slice(0, 500))
          } catch {}
        }
      }
      const response = await originalFetch.apply(window, args as any)
      if (isLicense) {
        // Clone the response so we can read the body without consuming it
        const clone = response.clone()
        clone.text().then((body: string) => {
          console.log('[DRM-fetch] ←', response.status, url.slice(0, 80))
          console.log('[DRM-fetch] response body:', body.slice(0, 1000))
        }).catch(() => {})
      }
      return response
    }

    return instance
  })()
  return readyPromise
}

function waitForMusicKitGlobal(timeoutMs = 10000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.MusicKit) return resolve()
    const start = Date.now()
    const tick = () => {
      if (window.MusicKit) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error('MusicKit JS failed to load'))
      setTimeout(tick, 100)
    }
    document.addEventListener('musickitloaded', () => resolve(), { once: true })
    tick()
  })
}

export async function authorize(): Promise<string> {
  const mk = getMusicKit()
  const token = await mk.authorize()
  return token
}

export async function unauthorize(): Promise<void> {
  const mk = getMusicKit()
  // Call the real MusicKit unauthorize stashed in configureMusicKit.
  // We swapped `mk.unauthorize` with a no-op so that authorize() can't
  // self-destruct on fresh installs (see that comment for the full story).
  const real = (mk as any).__realUnauthorize
  if (typeof real === 'function') {
    try { await real() } catch (err) { console.warn('[unauthorize] real call failed', err) }
  }
  await window.bombo.store.delete('userToken')
  await window.bombo.store.delete('apple_loved_ids')
}

export function isAuthorized(): boolean {
  return !!instance?.isAuthorized
}

export async function storefront(): Promise<string> {
  const mk = getMusicKit()
  return mk.storefrontId || 'us'
}

// ——— Catalog helpers ———

export async function search(term: string, types = ['songs', 'albums', 'artists', 'playlists'], limit = 20) {
  const mk = getMusicKit()
  const sf = await storefront()
  const res = await mk.api.music(`/v1/catalog/${sf}/search`, {
    term,
    types: types.join(','),
    limit,
  })
  return res.data.results
}

export async function getAlbum(id: string) {
  const mk = getMusicKit()
  const sf = await storefront()
  const res = await mk.api.music(`/v1/catalog/${sf}/albums/${id}`, {
    include: 'tracks,artists',
  })
  return res.data.data[0]
}

export async function getPlaylist(id: string) {
  const mk = getMusicKit()
  const sf = await storefront()
  const res = await mk.api.music(`/v1/catalog/${sf}/playlists/${id}`, {
    include: 'tracks',
  })
  return res.data.data[0]
}

/**
 * Apple Music library item IDs follow conventions distinct from catalog IDs:
 *   - Library playlists: "p.xxxxxxxx" or "pl.u-xxxxxxxx" (user-created)
 *   - Library albums:    "l.xxxxxxxx"
 *   - Library songs:     "i.xxxxxxxx"
 *   - Catalog items:     numeric IDs ("1234567890") or "pl.<editorial>"
 *
 * The `/v1/catalog/...` endpoints 404 on library IDs, so detection is the
 * cheapest way to route to the right endpoint without a try/retry.
 */
export function isLibraryId(id: string): boolean {
  if (!id) return false
  return /^[ipl]\./i.test(id) || /^pl\.u-/i.test(id)
}

export async function getLibraryPlaylist(id: string) {
  const mk = getMusicKit()
  // `extend[library-songs]=catalogId` is REQUIRED: without it Apple omits
  // playParams.catalogId from the track relationship, leaving us only the
  // un-streamable library ids (i.xxx). With it, each track carries its
  // streamable catalog id so playback resolves. (See playLibraryCollection.)
  const res = await mk.api.music(`/v1/me/library/playlists/${id}`, {
    include: 'tracks',
    'extend[library-songs]': 'catalogId',
  } as any)
  return res.data.data[0]
}

export async function getLibraryAlbum(id: string) {
  const mk = getMusicKit()
  const res = await mk.api.music(`/v1/me/library/albums/${id}`, {
    include: 'tracks,artists',
    'extend[library-songs]': 'catalogId',
  } as any)
  return res.data.data[0]
}

export async function getArtist(id: string) {
  const mk = getMusicKit()
  const sf = await storefront()
  const res = await mk.api.music(`/v1/catalog/${sf}/artists/${id}`, {
    views: 'top-songs,featured-albums,full-albums,appears-on-albums,similar-artists',
    include: 'albums',
  })
  return res.data.data[0]
}

/**
 * Apple Music catalog charts — top songs / albums / playlists for the
 * user's storefront. Apple updates these throughout the day, so it's the
 * cheapest way to give Home some "today vs yesterday" variety without
 * needing the listening-history APIs (which require pro tokens).
 *
 * The `/charts` endpoint itself does NOT return relationships, which
 * means TrackRow / MediaCard can't link artist or album names from the
 * raw response. We re-hydrate songs + albums via `/v1/catalog/.../songs`
 * and `/v1/catalog/.../albums` with `include=artists,albums` so the
 * resulting items carry `relationships.artists.data[0].id` etc — which
 * is what the link-resolution fallback chain in TrackRow / MediaCard
 * looks for first.
 *
 * Returns `{ songs, albums, playlists }` where each is an array of items.
 */
export async function getCharts(
  types: Array<'songs' | 'albums' | 'playlists'> = ['songs', 'albums', 'playlists'],
  limit = 20,
) {
  const mk = getMusicKit()
  const sf = await storefront()
  try {
    const res = await mk.api.music(`/v1/catalog/${sf}/charts`, {
      types: types.join(','),
      limit,
    })
    const groups = res.data?.results ?? {}
    const pick = (key: string) => groups[key]?.[0]?.data ?? []
    let songs = pick('songs') as any[]
    let albums = pick('albums') as any[]
    const playlists = pick('playlists') as any[]

    // Enrich songs with artist/album relationships in a single batch call.
    if (songs.length > 0) {
      try {
        const ids = songs.map((s) => s.id).filter(Boolean)
        const detail = await mk.api.music(`/v1/catalog/${sf}/songs`, {
          ids: ids.join(','),
          include: 'artists,albums',
        })
        const map = new Map<string, any>()
        for (const s of detail.data?.data ?? []) map.set(s.id, s)
        songs = songs.map((s) => map.get(s.id) ?? s)
      } catch (err) {
        console.warn('[charts] song enrichment failed', err)
      }
    }

    // Same trick for albums so MediaCard's "artist subtitle as link" works.
    if (albums.length > 0) {
      try {
        const ids = albums.map((a) => a.id).filter(Boolean)
        const detail = await mk.api.music(`/v1/catalog/${sf}/albums`, {
          ids: ids.join(','),
          include: 'artists',
        })
        const map = new Map<string, any>()
        for (const a of detail.data?.data ?? []) map.set(a.id, a)
        albums = albums.map((a) => map.get(a.id) ?? a)
      } catch (err) {
        console.warn('[charts] album enrichment failed', err)
      }
    }

    return { songs, albums, playlists }
  } catch (err: any) {
    console.warn('[MusicKit] /v1/catalog/charts unavailable', err?.message || err)
    return { songs: [], albums: [], playlists: [] }
  }
}

/**
 * Editorial groupings Apple curates per storefront — "New Music",
 * "Today's Hits", genre showcases. The exact slugs vary by region so we
 * accept whatever is returned. Useful as a "Browse" rail.
 */
export async function getEditorialGroupings(limit = 12) {
  const mk = getMusicKit()
  const sf = await storefront()
  try {
    const res = await mk.api.music(`/v1/editorial/${sf}/groupings`, { limit })
    return (res.data?.data as any[]) ?? []
  } catch (err: any) {
    console.warn('[MusicKit] /v1/editorial/groupings unavailable', err?.message || err)
    return []
  }
}

/**
 * Tries `/v1/me/recommendations` again with a `groupId` filter to get
 * fresher/different cards than the default landing rail. Apple rotates
 * groupIds throughout the day so the result drifts naturally.
 */
export async function getRotatingRecommendations(limit = 12) {
  const mk = getMusicKit()
  try {
    // Cache-bust by appending a coarse hour-bucket — Apple's response
    // varies modestly across hours, but more importantly this skips any
    // local HTTP cache MusicKit might have layered in.
    const bucket = Math.floor(Date.now() / (1000 * 60 * 30)).toString()
    const res = await mk.api.music('/v1/me/recommendations', {
      limit,
      // Pass the bucket as a benign param — Apple ignores unknown query
      // keys but the URL changes, defeating any in-memory cache.
      _t: bucket,
    } as any)
    return res.data?.data ?? []
  } catch (err: any) {
    console.warn('[MusicKit] rotating recommendations unavailable', err?.message || err)
    return []
  }
}

export async function getStations(limit = 20) {
  const mk = getMusicKit()
  const sf = await storefront()
  const res = await mk.api.music(`/v1/catalog/${sf}/stations`, {
    filter: { featured: 'apple-music-hits' } as any,
    limit,
  }).catch(async () => {
    // Fallback to plain search for stations if featured filter fails
    const s = await mk.api.music(`/v1/catalog/${sf}/search`, {
      term: 'radio',
      types: 'stations',
      limit,
    })
    return { data: { data: s.data.results?.stations?.data ?? [] } }
  })
  return res.data.data ?? []
}

export async function getPersonalStation() {
  const mk = getMusicKit()
  try {
    const res = await mk.api.music(`/v1/me/recommendations`, { limit: 1, types: 'personal-stations' })
    return res.data.data
  } catch {
    return []
  }
}

// ——— Library (requires user auth) ———

/**
 * Apple's /v1/me/library/<type> endpoints cap a single page at 100 items
 * regardless of whatever `limit` we pass. A user with 200+ albums hit
 * the cap and newly-added items often live past the first page (Apple
 * doesn't always sort by dateAdded desc), so they were invisible to us
 * even though the POST that added them succeeded. We page-walk until
 * we either fill the requested limit or hit a short page = end-of-list.
 */
async function paginateLibrary(path: string, limit: number): Promise<any[]> {
  const mk = getMusicKit()
  const PAGE = 100
  const out: any[] = []
  let offset = 0
  while (out.length < limit) {
    const ask = Math.min(PAGE, limit - out.length)
    const res = await mk.api.music(path, { limit: ask, offset })
    const batch: any[] = res.data?.data ?? []
    out.push(...batch)
    if (batch.length < ask) break
    offset += batch.length
    if (offset > 5000) break // safety cap; nobody legitimately needs this many
  }
  return out
}

export async function getLibraryPlaylists(limit = 200) {
  return paginateLibrary('/v1/me/library/playlists', limit)
}

/**
 * Artists in the user's library (the "Artists" tab in Apple Music). We
 * request `include=catalog` so each library artist carries its catalog
 * equivalent — that's the id we link to (/artist/:id) and reconcile against
 * locally-favorited artists. Library-only artists with no catalog match are
 * skipped by callers. Best-effort: returns [] on any failure.
 */
export async function getLibraryArtists(limit = 300): Promise<any[]> {
  const mk = getMusicKit()
  const PAGE = 100
  const out: any[] = []
  let offset = 0
  try {
    while (out.length < limit) {
      const ask = Math.min(PAGE, limit - out.length)
      const res = await mk.api.music('/v1/me/library/artists', {
        limit: ask,
        offset,
        include: 'catalog',
      } as any)
      const batch: any[] = res?.data?.data ?? []
      out.push(...batch)
      if (batch.length < ask) break
      offset += batch.length
      if (offset > 2000) break
    }
  } catch (err: any) {
    console.warn('[MusicKit] /v1/me/library/artists unavailable', err?.message || err)
  }
  return out
}

/** Pull the linkable catalog id from a library-artist object, if any. */
export function libraryArtistCatalogId(a: any): string | undefined {
  const cat = a?.relationships?.catalog?.data?.[0]
  const id = cat?.id || a?.attributes?.playParams?.catalogId
  return id ? String(id) : undefined
}

export async function getLibraryAlbums(limit = 500) {
  return paginateLibrary('/v1/me/library/albums', limit)
}

export async function getLibrarySongs(limit = 500) {
  return paginateLibrary('/v1/me/library/songs', limit)
}

export async function getRecentlyPlayed(limit = 20) {
  const mk = getMusicKit()
  try {
    const res = await mk.api.music('/v1/me/recent/played', { limit })
    return res.data.data ?? []
  } catch (err: any) {
    console.warn('[MusicKit] /v1/me/recent/played unavailable', err?.message || err)
    return []
  }
}

export async function getHeavyRotation(limit = 10) {
  const mk = getMusicKit()
  try {
    const res = await mk.api.music('/v1/me/history/heavy-rotation', { limit })
    return res.data.data ?? []
  } catch (err: any) {
    console.warn('[MusicKit] /v1/me/history/heavy-rotation unavailable', err?.message || err)
    return []
  }
}

export async function getRecommendations(limit = 10) {
  const mk = getMusicKit()
  try {
    const res = await mk.api.music('/v1/me/recommendations', { limit })
    return res.data.data ?? []
  } catch (err: any) {
    console.warn('[MusicKit] /v1/me/recommendations unavailable', err?.message || err)
    return []
  }
}

export async function getLibraryRecentlyAdded(limit = 20) {
  const mk = getMusicKit()
  const res = await mk.api.music('/v1/me/library/recently-added', { limit })
  return res.data.data
}

export async function getCatalogSongsByIds(ids: string[]) {
  if (ids.length === 0) return []
  const mk = getMusicKit()
  const sf = await storefront()
  const batch = ids.slice(0, 300)
  const res = await mk.api.music(`/v1/catalog/${sf}/songs`, { ids: batch.join(',') })
  return res.data.data
}

/**
 * Resolve {albumId, artistId} for a single catalog song. The context-menu
 * "Go to album" / "Go to artist" links need these IDs, but Apple omits
 * relationships from a lot of endpoints (search rows, library tracks,
 * un-enriched chart results), leaving the row data without them. Calling
 * this on demand keeps the row payload small while still letting both
 * buttons work everywhere.
 */
export async function resolveTrackTargets(
  catalogSongId: string,
): Promise<{ albumId?: string; artistId?: string }> {
  if (!catalogSongId || /^i\./i.test(catalogSongId)) return {}
  try {
    const mk = getMusicKit()
    const sf = await storefront()
    const res = await mk.api.music(`/v1/catalog/${sf}/songs/${catalogSongId}`, {
      include: 'artists,albums',
    })
    const song = res.data?.data?.[0]
    const albumId =
      song?.relationships?.albums?.data?.[0]?.id ||
      song?.attributes?.playParams?.albumId
    const artistId = song?.relationships?.artists?.data?.[0]?.id
    return {
      albumId: albumId ? String(albumId) : undefined,
      artistId: artistId ? String(artistId) : undefined,
    }
  } catch (err) {
    console.warn('[resolveTrackTargets] failed', err)
    return {}
  }
}

export async function getCatalogArtistsByIds(ids: string[]): Promise<any[]> {
  if (ids.length === 0) return []
  const mk = getMusicKit()
  const sf = await storefront()
  const batch = ids.slice(0, 100)
  try {
    const res = await mk.api.music(`/v1/catalog/${sf}/artists`, { ids: batch.join(',') })
    return res.data?.data ?? []
  } catch (err) {
    console.warn('[catalog] getArtistsByIds failed', err)
    return []
  }
}

/**
 * Batch-fetch top songs for a set of catalog artists (Blend playlist
 * builder). Returns song ids in artist-interleaved order (a1s1, a2s1,
 * a3s1, a1s2, …) so two artists never stack back-to-back.
 */
export async function getArtistsTopSongs(
  artistIds: string[],
  perArtist = 3,
): Promise<Array<{ id: string; artistName?: string }>> {
  if (artistIds.length === 0) return []
  const mk = getMusicKit()
  const sf = await storefront()
  const perArtistSongs: Array<Array<{ id: string; artistName?: string }>> = []
  // Apple's batch artist endpoint with views is reliable at ~10 ids/call.
  for (let i = 0; i < Math.min(artistIds.length, 30); i += 10) {
    const batch = artistIds.slice(i, i + 10)
    try {
      const res = await mk.api.music(`/v1/catalog/${sf}/artists`, {
        ids: batch.join(','),
        views: 'top-songs',
      })
      for (const a of res.data?.data ?? []) {
        const songs: any[] = (a?.views?.['top-songs']?.data ?? []).slice(0, perArtist)
        perArtistSongs.push(
          songs
            .filter((s) => s?.id && !/^i\./i.test(String(s.id)))
            .map((s) => ({ id: String(s.id), artistName: s?.attributes?.artistName })),
        )
      }
    } catch (err) {
      console.warn('[getArtistsTopSongs] batch failed', err)
    }
  }
  const out: Array<{ id: string; artistName?: string }> = []
  for (let round = 0; round < perArtist; round++) {
    for (const list of perArtistSongs) {
      if (list[round]) out.push(list[round])
    }
  }
  return out
}

/**
 * Latest releases from the artists the user follows, newest first.
 * Batched `views=latest-release` lookups (10 artists/call), 6h cache —
 * powers Home's "New from artists you follow" rail.
 */
let newReleasesCache: { at: number; key: string; albums: any[] } | null = null

export async function getNewReleasesFromFollowed(days = 30): Promise<any[]> {
  const SIX_H = 6 * 60 * 60 * 1000
  try {
    const { usePlayer } = await import('../store/player')
    // Make sure the follows set is reconciled (incl. the one-time
    // pollution purge) BEFORE reading it — Home's initial load used to
    // race the purge, snapshot the dirty pre-purge list and cache it
    // for 6 hours.
    await usePlayer.getState().syncLibraryArtists().catch(() => {})
    const artistIds = Object.keys(usePlayer.getState().librarySaved.artists).slice(0, 40)
    if (artistIds.length === 0) return []
    // Cache is keyed on the follows set so follow/unfollow invalidates it.
    const key = artistIds.join(',')
    if (newReleasesCache && newReleasesCache.key === key && Date.now() - newReleasesCache.at < SIX_H)
      return newReleasesCache.albums
    const mk = getMusicKit()
    const sf = await storefront()
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
    // Collect every latest-release first, then filter — so when the strict
    // window leaves the rail nearly empty (small follow set × one release
    // per artist), we can backfill with the newest older releases instead
    // of showing a single lonely card.
    const all: any[] = []
    const seen = new Set<string>()
    for (let i = 0; i < artistIds.length; i += 10) {
      try {
        const res = await mk.api.music(`/v1/catalog/${sf}/artists`, {
          ids: artistIds.slice(i, i + 10).join(','),
          views: 'latest-release',
        })
        for (const a of res.data?.data ?? []) {
          for (const rel of a?.views?.['latest-release']?.data ?? []) {
            const id = String(rel?.id ?? '')
            const dateStr = rel?.attributes?.releaseDate
            if (!id || seen.has(id) || !dateStr) continue
            seen.add(id)
            all.push(rel)
          }
        }
      } catch {}
    }
    all.sort((a, b) =>
      String(b?.attributes?.releaseDate ?? '').localeCompare(String(a?.attributes?.releaseDate ?? '')),
    )
    let albums = all.filter((rel) => new Date(rel?.attributes?.releaseDate).getTime() >= cutoff)
    const MIN_FILL = 6
    if (albums.length < MIN_FILL) albums = all.slice(0, Math.max(albums.length, Math.min(MIN_FILL, all.length)))
    newReleasesCache = { at: Date.now(), key, albums }
    return albums
  } catch (err) {
    console.warn('[getNewReleasesFromFollowed] failed', err)
    return []
  }
}

/**
 * "My Mix" — the friend-Blend engine pointed at yourself. Candidates come
 * from the artists you follow (their top songs) plus Apple's personal
 * mixes; the local taste model (skip/completion affinity, love boosts,
 * soft recency penalty) picks the 40 best and plays them. Returns false
 * when there's nothing to build from yet.
 */
export async function playMyMix(): Promise<boolean> {
  const { usePlayer } = await import('../store/player')
  const { scoreCandidate } = await import('./taste')
  const st = usePlayer.getState()
  const artistIds = Object.keys(st.librarySaved.artists)
  // Shuffle so each build samples a different slice of the followed set.
  for (let i = artistIds.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[artistIds[i], artistIds[j]] = [artistIds[j], artistIds[i]]
  }
  const candidates: Array<{ id: string; artistName?: string; fromPersonalMix?: boolean }> = []
  const seen = new Set<string>()
  const push = (c: { id: string; artistName?: string; fromPersonalMix?: boolean; explicit?: boolean }) => {
    if (!c.id || seen.has(c.id)) return
    if (!st.allowExplicit && c.explicit) return
    seen.add(c.id)
    candidates.push({ id: c.id, artistName: c.artistName, fromPersonalMix: c.fromPersonalMix })
  }
  for (const s of await getArtistsTopSongs(artistIds.slice(0, 16), 3)) push(s)
  try {
    for (const s of await getPersonalMixCandidates()) push({ ...s, fromPersonalMix: true })
  } catch {}
  if (candidates.length === 0) return false

  const ctx = { likedIds: st.likedIds, recentPlays: st.recentPlays }
  const picked = candidates
    .map((c) => ({ c, score: scoreCandidate(c, ctx) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 40)
    .map((r) => r.c)
  // Score selects, shuffle orders (same rule as the radio continuation).
  for (let i = picked.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[picked[i], picked[j]] = [picked[j], picked[i]]
  }
  await playSongs(picked.map((c) => c.id), 0)
  return true
}

/**
 * Songs pulled from the user's OWN Apple personal mixes (Favorites Mix,
 * New Music Mix, Discovery-adjacent editorial picks) via
 * /v1/me/recommendations. These carry Apple's account-level collaborative
 * filtering — the one signal we can't compute locally — so the radio
 * continuation mixes them in as high-trust candidates. Cached for an hour;
 * the mixes themselves only refresh daily/weekly on Apple's side.
 */
let personalMixCache: { at: number; songs: Array<{ id: string; artistName?: string; genres: string[]; explicit: boolean }> } | null = null

export async function getPersonalMixCandidates(): Promise<
  Array<{ id: string; artistName?: string; genres: string[]; explicit: boolean }>
> {
  const HOUR = 60 * 60 * 1000
  if (personalMixCache && Date.now() - personalMixCache.at < HOUR) return personalMixCache.songs
  try {
    const mk = getMusicKit()
    const recs = await getRecommendations(12)
    const playlistIds: string[] = []
    for (const rec of recs) {
      const contents: any[] = rec?.relationships?.contents?.data ?? []
      for (const item of contents) {
        if (item?.type === 'playlists' && item?.id) playlistIds.push(String(item.id))
      }
    }
    const songs: Array<{ id: string; artistName?: string; genres: string[]; explicit: boolean }> = []
    const seen = new Set<string>()
    // First 3 personal playlists are plenty (~75 tracks) and keeps this cheap.
    for (const pid of playlistIds.slice(0, 3)) {
      try {
        const sf = await storefront()
        const res = await mk.api.music(`/v1/catalog/${sf}/playlists/${pid}`, { include: 'tracks' })
        const tracks: any[] = res.data?.data?.[0]?.relationships?.tracks?.data ?? []
        for (const t of tracks) {
          const id = String(t?.id ?? '')
          if (!id || /^i\./i.test(id) || seen.has(id)) continue
          seen.add(id)
          songs.push({
            id,
            artistName: t?.attributes?.artistName,
            genres: t?.attributes?.genreNames ?? [],
            explicit: t?.attributes?.contentRating === 'explicit',
          })
        }
      } catch {}
    }
    personalMixCache = { at: Date.now(), songs }
    return songs
  } catch (err) {
    console.warn('[getPersonalMixCandidates] failed', err)
    return personalMixCache?.songs ?? []
  }
}

const isRealGenre = (g: string) => !!g && g !== 'Music' && g !== 'Müzik'

/**
 * Tracks for the Autoplay (∞) part of the queue.
 *
 * Primary source is Apple's own Autoplay: the endpoint MusicKit calls when
 * a queue runs out, i.e. Apple's real similarity model for this account.
 * On top of its ranking we apply only what Apple can't know or gets wrong:
 *   - genre match with the seeds first (it can drift from a Turkish song
 *     to the account's dominant English taste),
 *   - artists this user keeps skipping are out,
 *   - max 3 songs per artist, never back to back,
 *   - songs heard in the last hours go to the back.
 * If that leaves too little, getRadioContinuation() fills up the rest.
 */
export async function getAutoplayTracks(
  seedIds: string[],
  exclude: Set<string>,
  ctx: import('./taste').CandidateContext,
  limit = 20,
): Promise<{ ids: string[]; artistNames: Record<string, string> }> {
  const { artistAffinity } = await import('./taste')
  const { spreadByArtist } = await import('./shuffle')
  const { usePlayer } = await import('../store/player')
  const { allowExplicit } = usePlayer.getState()
  const RECENT_MS = 6 * 60 * 60 * 1000
  const MAX_PER_ARTIST = 3
  const ENOUGH = 10

  const [apple, seedSongs] = await Promise.all([
    fetchAppleAutoplay(seedIds, 40),
    getCatalogSongsByIds(seedIds).catch(() => [] as any[]),
  ])
  const seedGenres = new Set<string>(
    seedSongs.flatMap((s: any) => s?.attributes?.genreNames ?? []).filter(isRealGenre),
  )

  const artistNames: Record<string, string> = {}
  const perArtist: Record<string, number> = {}
  const onGenre: string[] = []
  const offGenre: string[] = []
  const recent: string[] = []
  const seen = new Set(exclude)
  for (const t of apple) {
    const attrs = t?.attributes ?? {}
    const id = String(attrs.playParams?.catalogId ?? t?.id ?? '')
    const artist: string = attrs.artistName ?? ''
    if (!id || /^i\./i.test(id) || seen.has(id)) continue
    if (!allowExplicit && attrs.contentRating === 'explicit') continue
    if (artistAffinity(artist) <= -3) continue
    if (artist && (perArtist[artist] ?? 0) >= MAX_PER_ARTIST) continue
    seen.add(id)
    perArtist[artist] = (perArtist[artist] ?? 0) + 1
    if (artist) artistNames[id] = artist
    const genres: string[] = (attrs.genreNames ?? []).filter(isRealGenre)
    const matches = !seedGenres.size || !genres.length || genres.some((g) => seedGenres.has(g))
    if (Date.now() - (ctx.recentPlays[id] ?? 0) < RECENT_MS) recent.push(id)
    else (matches ? onGenre : offGenre).push(id)
  }

  const picked = onGenre.slice(0, limit)
  if (picked.length < ENOUGH) {
    const pool = await getRadioContinuation(seedIds[0], undefined, seen, ctx, ENOUGH - picked.length)
    picked.push(...pool.ids)
    Object.assign(artistNames, pool.artistNames)
  }
  if (picked.length < ENOUGH) {
    picked.push(...[...offGenre, ...recent].slice(0, ENOUGH - picked.length))
  }

  // Keep Apple's ranking roughly intact: only shuffle inside small blocks.
  const BLOCK = 8
  const ids: string[] = []
  for (let i = 0; i < picked.length; i += BLOCK) {
    const prev = ids[ids.length - 1] ?? null
    ids.push(...spreadByArtist(picked.slice(i, i + BLOCK), artistNames, prev))
  }
  return { ids, artistNames }
}

/** Raw songs from Apple's Autoplay for these seeds. [] when unavailable. */
async function fetchAppleAutoplay(seedIds: string[], limit: number): Promise<any[]> {
  try {
    const res = await getMusicKit().api.music(
      '/v1/me/stations/continuous',
      { 'limit[results:tracks]': limit, with: 'tracks' },
      {
        fetchOptions: {
          method: 'POST',
          body: JSON.stringify({ data: seedIds.map((id) => ({ id, type: 'songs' })) }),
        },
      },
    )
    const tracks = res?.data?.results?.tracks
    return Array.isArray(tracks) ? tracks : tracks?.data ?? []
  } catch (err: any) {
    console.warn('[autoplay] Apple endpoint unavailable', err?.message || err)
    return []
  }
}

/** Last resort at the end of the queue: let MusicKit pick and play. */
export async function playAppleAutoplay(): Promise<void> {
  const mk = getMusicKit()
  mk.autoplayEnabled = true
  await wait(1500) // it fetches the tracks in the background
  await mk.skipToNextItem()
}

/**
 * Backup Autoplay pool (see getAutoplayTracks), built from the seed
 * track's artist, similar artists and the user's personal mixes.
 *
 * Relevance + language coherence come from seeding off the track's own
 * artist plus Apple's "similar artists" for that artist: a Turkish song
 * yields Turkish neighbours, never the account's dominant-language drift.
 * Returns catalog song ids (library `i.` ids and, optionally, explicit
 * tracks are filtered out) along with an id→artistName map for shuffle.
 */
export async function getRadioContinuation(
  seedSongId: string,
  seedArtistId: string | undefined,
  exclude: Set<string>,
  ctx?: import('./taste').CandidateContext,
  limit = 18,
): Promise<{ ids: string[]; artistNames: Record<string, string> }> {
  const empty = { ids: [] as string[], artistNames: {} as Record<string, string> }
  try {
    const mk = getMusicKit()
    const sf = await storefront()

    // One fetch resolves both the artist id AND the seed's genres. Genres
    // gate the similar-artist pool below — Apple's "similar artists" for
    // niche/local acts routinely includes unrelated names, and taking
    // their top songs blindly is how "hiç duymadığım garip şarkılar"
    // ended up in the queue.
    let artistId = seedArtistId
    let seedGenres: string[] = []
    if (seedSongId && !/^i\./i.test(seedSongId)) {
      try {
        const sres = await mk.api.music(`/v1/catalog/${sf}/songs/${seedSongId}`, {
          include: 'artists',
        })
        const song = sres.data?.data?.[0]
        if (!artistId) artistId = song?.relationships?.artists?.data?.[0]?.id
        seedGenres = (song?.attributes?.genreNames ?? []).filter(isRealGenre)
      } catch {}
    }
    if (!artistId) return empty

    const res = await mk.api.music(`/v1/catalog/${sf}/artists/${artistId}`, {
      views: 'top-songs,similar-artists',
    })
    const artist = res.data?.data?.[0]
    // Cap the seed artist's own contribution — a full top-songs dump (~20)
    // used to dominate the pool and made the continuation feel like the
    // same artist on loop.
    const collected: any[] = (artist?.views?.['top-songs']?.data ?? []).slice(0, 8)

    // Wider similar-artist net (6 artists, 4 songs each) so the pool is
    // bigger and more varied — the genre gate below keeps it coherent.
    const simIds: string[] = (artist?.views?.['similar-artists']?.data ?? [])
      .map((a: any) => String(a?.id ?? ''))
      .filter(Boolean)
      .slice(0, 6)
    if (simIds.length) {
      try {
        const simRes = await mk.api.music(`/v1/catalog/${sf}/artists`, {
          ids: simIds.join(','),
          views: 'top-songs',
        })
        for (const a of simRes.data?.data ?? []) {
          const songs: any[] = a?.views?.['top-songs']?.data ?? []
          collected.push(...songs.slice(0, 4))
        }
      } catch {}
    }

    // Respect the "Allow explicit content" preference, same as every list.
    let allowExplicit = true
    try {
      const { usePlayer } = await import('../store/player')
      allowExplicit = usePlayer.getState().allowExplicit
    } catch {}

    const genreMatches = (gs: string[]): boolean => {
      if (seedGenres.length === 0) return true
      if (gs.length === 0) return true
      return gs.some((g) => seedGenres.includes(g))
    }

    // Normalise both pools into one candidate shape. Personal-mix songs
    // carry Apple's account-level taste model; the artist pool carries
    // "same vibe as what's playing". Genre gate applies to both so a
    // Turkish seed doesn't pull the English half of Favorites Mix.
    interface Candidate { id: string; artistName?: string; fromPersonalMix?: boolean }
    const candidates: Candidate[] = []
    const seen = new Set<string>(exclude)
    const pushCandidate = (c: Candidate & { genres: string[]; explicit: boolean }) => {
      if (!c.id || /^i\./i.test(c.id) || seen.has(c.id)) return
      if (!allowExplicit && c.explicit) return
      if (!genreMatches(c.genres)) return
      seen.add(c.id)
      candidates.push({ id: c.id, artistName: c.artistName, fromPersonalMix: c.fromPersonalMix })
    }
    for (const s of collected) {
      pushCandidate({
        id: String(s?.id ?? ''),
        artistName: s?.attributes?.artistName,
        genres: s?.attributes?.genreNames ?? [],
        explicit: s?.attributes?.contentRating === 'explicit',
      })
    }
    try {
      for (const s of await getPersonalMixCandidates()) {
        pushCandidate({ ...s, fromPersonalMix: true })
      }
    } catch {}

    // Rank by the local taste model (love boost, artist affinity from
    // skip/completion history, personal-mix nudge, soft recency penalty).
    // Without ctx (legacy callers) this degrades to jittered order.
    const { scoreCandidate } = await import('./taste')
    const scoreCtx = ctx ?? { likedIds: {}, recentPlays: {} }
    const ranked = candidates
      .map((c) => ({ c, score: scoreCandidate(c, scoreCtx) }))
      .sort((a, b) => b.score - a.score)

    // Score decides WHO gets in; a shuffle + adjacent-artist spread
    // decides the ORDER, so the top-affinity artist doesn't play three
    // of their songs back-to-back.
    const picked = ranked.slice(0, limit).map((r) => r.c)
    for (let i = picked.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[picked[i], picked[j]] = [picked[j], picked[i]]
    }
    for (let i = 1; i < picked.length - 1; i++) {
      if (picked[i].artistName && picked[i].artistName === picked[i - 1].artistName) {
        ;[picked[i], picked[i + 1]] = [picked[i + 1], picked[i]]
      }
    }

    const artistNames: Record<string, string> = {}
    const ids: string[] = []
    for (const c of picked) {
      ids.push(c.id)
      if (typeof c.artistName === 'string') artistNames[c.id] = c.artistName
    }
    return { ids, artistNames }
  } catch (err) {
    console.warn('[getRadioContinuation] failed', err)
    return empty
  }
}

/**
 * Apple Music's "Favorites" feature (heart on an artist in the iOS app).
 * The /v1/me/library endpoint only knows songs/albums/playlists — for
 * artists we hit /v1/me/favorites instead. Apple silently ignores
 * favoriting an artist that's already favorited, which is the behaviour
 * we want for the Follow button anyway.
 *
 * Best-effort: if the endpoint isn't available on the user's storefront
 * we still keep the local "following" state so the Profile page lights
 * up — sync will catch up next time the API works.
 */
/**
 * The artists the user has DELIBERATELY favorited (our Follow button →
 * POST /v1/me/favorites, or the heart in Apple's own apps). This is the
 * correct source for "Following" — /v1/me/library/artists is NOT: it
 * contains every artist who has a single saved song, which is how
 * "I never followed these people" ended up in New-releases/My Mix.
 * Best-effort: [] when the endpoint is unavailable on the storefront.
 */
export async function getFavoriteArtists(limit = 200): Promise<string[] | null> {
  const mk = getMusicKit()
  try {
    const res = await mk.api.music('/v1/me/favorites', {
      types: 'artists',
      limit: Math.min(limit, 100),
    } as any)
    const items: any[] = res?.data?.data ?? []
    return items
      .filter((it) => String(it?.type ?? '').includes('artist'))
      .map((it) => String(it?.id ?? ''))
      .filter((id) => id && !/^r\./i.test(id))
  } catch (err: any) {
    // null = "couldn't ask" (storefront doesn't support GET favorites);
    // [] = "asked, user has none". Callers treat these differently.
    console.warn('[MusicKit] /v1/me/favorites GET unavailable', err?.message || err)
    return null
  }
}

export async function favoriteArtist(id: string): Promise<void> {
  const mk = getMusicKit()
  await mk.api.music('/v1/me/favorites', { 'ids[artists]': id }, {
    fetchOptions: { method: 'POST' },
  })
}

export async function unfavoriteArtist(id: string): Promise<void> {
  const mk = getMusicKit()
  await mk.api.music('/v1/me/favorites', { 'ids[artists]': id }, {
    fetchOptions: { method: 'DELETE' },
  })
}

// ——— Apple Music "Love" rating (syncs the ❤ with user's account) ———

/**
 * Which of these catalog song ids the user has loved/favorited on
 * APPLE'S side (any device — iPhone lock screen, Music app star, or an
 * old Çatalify heart). Our likedIds map is local-first; without this
 * import a song favorited elsewhere shows no heart here. Batched GETs;
 * unrated ids are simply absent from the response.
 */
export async function getLovedSongIds(ids: string[]): Promise<string[]> {
  const mk = getMusicKit()
  const catalog = [...new Set(ids.filter((id) => id && !/^i\./i.test(id)))]
  const loved: string[] = []
  for (let i = 0; i < Math.min(catalog.length, 400); i += 50) {
    const chunk = catalog.slice(i, i + 50)
    try {
      const res = await mk.api.music('/v1/me/ratings/songs', { ids: chunk.join(',') })
      for (const r of res.data?.data ?? []) {
        if (r?.attributes?.value === 1 || r?.attributes?.value === 100) loved.push(String(r.id))
      }
    } catch {
      // 404 = none of this chunk is rated; other errors → skip chunk.
    }
  }
  return loved
}

export async function loveSong(songId: string): Promise<void> {
  const mk = getMusicKit()
  await mk.api.music(`/v1/me/ratings/songs/${songId}`, undefined, {
    fetchOptions: {
      method: 'PUT',
      body: JSON.stringify({
        type: 'ratings',
        attributes: { value: 100 },
      }),
    },
  })
}

export async function unloveSong(songId: string): Promise<void> {
  const mk = getMusicKit()
  await mk.api.music(`/v1/me/ratings/songs/${songId}`, undefined, {
    fetchOptions: { method: 'DELETE' },
  })
}

export async function getSongRatings(ids: string[]): Promise<Record<string, number>> {
  if (ids.length === 0) return {}
  const mk = getMusicKit()
  try {
    const res = await mk.api.music('/v1/me/ratings/songs', {
      ids: ids.slice(0, 100).join(','),
    })
    const map: Record<string, number> = {}
    for (const r of res.data.data ?? []) {
      map[r.id] = r.attributes?.value ?? 0
    }
    return map
  } catch {
    return {}
  }
}

// ——— Add/remove from user's library ———

/**
 * Adds a catalog item into the user's Apple Music library.
 *
 * MusicKit JS's `mk.api.music()` wrapper has historically been flaky on
 * POST verbs — depending on the version it'll either drop our query
 * params, body-encode them when Apple expects query string, or 200-OK
 * a request that Apple silently rejected. We hit `api.music.apple.com`
 * directly with `fetch` so the response status is the source of truth:
 * 202 / 204 = added, anything else throws and the store rolls back.
 */
export async function addToLibrary(
  type: 'songs' | 'albums' | 'playlists' | 'artists',
  id: string,
) {
  const mk = getMusicKit()
  if (!devToken) throw new Error('developer token not ready')
  if (!mk.musicUserToken) throw new Error('user not signed in')
  const url = new URL('https://api.music.apple.com/v1/me/library')
  url.searchParams.set(`ids[${type}]`, id)
  const res = await fetch(url.toString(), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${devToken}`,
      'Music-User-Token': String(mk.musicUserToken),
    },
  })
  if (!res.ok) {
    let body = ''
    try {
      body = await res.text()
    } catch {}
    console.warn('[addToLibrary] Apple rejected', { type, id, status: res.status, body: body.slice(0, 300) })
    throw new Error(`addToLibrary ${type}=${id} → ${res.status}`)
  }
}

// ——— Playback ———
// Using startPlaying: true lets MusicKit kick off playback atomically within
// setQueue, avoiding the race that produced "play() request was interrupted
// by pause()".
//
// We also retry once on transient failures (Widevine CDM sometimes isn't
// ready on the very first play attempt of a session — giving it a beat and
// re-calling play() usually succeeds). All user-visible errors go through
// the toast so silent failures don't happen anymore.

import { toast } from '../store/toast'

function extractPlaybackError(err: any): string {
  const candidates = [
    err?.errorCode,
    err?.code,
    err?.message,
    err?.name,
    err?.error?.errorCode,
    err?.error?.code,
    err?.error?.message,
    err?.detail?.errorCode,
    err?.detail?.code,
    err?.detail?.message,
  ]
  const found = candidates.find((v) => typeof v === 'string' && v.trim().length > 0)
  if (found) return found
  try {
    const json = JSON.stringify(err)
    if (json && json !== '{}') return json
  } catch {}
  return String(err ?? 'UNKNOWN_ERROR')
}

function isBenignPlayInterruption(raw: string): boolean {
  return /play\(\) request was interrupted/i.test(raw)
}

async function wait(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * MusicKit only gets to handle repeat-ONE. Its queue holds a single song,
 * so telling it "repeat all" makes it loop that song; looping the whole
 * list is `usePlayer.next()`'s job.
 */
export function applyRepeatMode(repeat: 'none' | 'one' | 'all') {
  try {
    const modes = (window as any).MusicKit?.PlayerRepeatMode
    getMusicKit().repeatMode = repeat === 'one' ? modes?.one ?? 1 : modes?.none ?? 0
  } catch {}
}

/**
 * Re-apply the user's repeat preference after a setQueue (MusicKit JS
 * resets it on some builds). Shuffle stays off on MusicKit permanently
 * — the client owns sequencing via `playbackQueue`.
 */
async function reapplyPlaybackModes() {
  try {
    const mk = getMusicKit()
    const { usePlayer } = await import('../store/player')
    applyRepeatMode(usePlayer.getState().repeat)
    mk.shuffleMode = 0
  } catch {}
}

/**
 * Seed the client-side queue engine from a freshly set MusicKit queue.
 * `originalPlaylist` is the immutable source order; `startId` is the
 * track MusicKit is about to play (becomes `playbackQueue[0]`).
 */
async function seedClientQueue(
  originalPlaylist: string[],
  startId: string,
  artistMap?: Record<string, string>,
) {
  try {
    const { usePlayer } = await import('../store/player')
    usePlayer.getState().seedQueue(originalPlaylist, startId, artistMap)
  } catch {}
}

type ApiProbe = {
  path: string
  status: number
  ok: boolean
  code?: string
  title?: string
  detail?: string
}

async function probeMusicApi(path: string): Promise<ApiProbe | null> {
  const mk = getMusicKit()
  if (!devToken || !mk.musicUserToken) return null

  try {
    const res = await fetch(`https://api.music.apple.com${path}`, {
      headers: {
        Authorization: `Bearer ${devToken}`,
        'Music-User-Token': String(mk.musicUserToken),
      },
    })
    const text = await res.text()
    let code: string | undefined
    let title: string | undefined
    let detail: string | undefined
    try {
      const json = JSON.parse(text)
      const e = Array.isArray(json?.errors) ? json.errors[0] : undefined
      code = typeof e?.code === 'string' ? e.code : undefined
      title = typeof e?.title === 'string' ? e.title : undefined
      detail = typeof e?.detail === 'string' ? e.detail : undefined
    } catch {}

    return {
      path,
      status: res.status,
      ok: res.ok,
      code,
      title,
      detail,
    }
  } catch {
    return null
  }
}

async function probeMediaLicenseContext() {
  const checks = await Promise.all([
    probeMusicApi('/v1/me/subscriptions'),
    probeMusicApi('/v1/me/storefront'),
    probeMusicApi('/v1/me/library/songs?limit=1'),
  ])
  const result = checks.filter(Boolean) as ApiProbe[]
  if (result.length > 0) {
    console.warn('[playback] media-license probe', result)
  }
  return result
}

function mediaLicenseHintFromProbe(probes: ApiProbe[]): string | null {
  const sub = probes.find((p) => p.path.includes('/v1/me/subscriptions'))
  const lib = probes.find((p) => p.path.includes('/v1/me/library/songs'))

  if (sub && (sub.status === 401 || sub.status === 403)) {
    return 'Apple Music subscription check failed (401/403). Your account may be signed in but not allowed to stream. Sign out + sign back in, then verify Apple Music subscription in the official app.'
  }
  if (sub && sub.status === 200 && !sub.ok) {
    return 'Apple Music subscription response is not OK. Verify your subscription and payment status in the official Apple Music app.'
  }
  if (lib && (lib.status === 401 || lib.status === 403)) {
    return 'Your Music User Token is not accepted for library access (401/403). Re-authorize Apple Music in the app (Sign out, then Sign in).' 
  }
  if (sub && sub.status === 200 && lib && lib.ok) {
    return 'Account checks passed, but DRM license still failed. This points to a local Widevine/Electron license-session issue on this machine.'
  }
  return null
}

async function detailedPlaybackMessage(raw: string): Promise<string> {
  if (/MEDIA_LICENSE/i.test(raw)) {
    const probes = await probeMediaLicenseContext().catch(() => [])
    const hint = mediaLicenseHintFromProbe(probes)
    if (hint) return hint
  }
  return friendlyPlaybackError(raw)
}

async function tryMediaLicenseRecovery(): Promise<boolean> {
  const now = Date.now()
  // Avoid recovery loops on repeated mediaPlaybackError events.
  if (now - lastMediaLicenseRecoveryAt < 45_000) return false
  lastMediaLicenseRecoveryAt = now

  try {
    const mk = getMusicKit()
    console.warn('[playback] attempting MEDIA_LICENSE recovery (refresh auth + lower bitrate)')
    if (typeof mk.authorize === 'function') {
      await mk.authorize()
    }
    try {
      const bitrate = window.MusicKit?.PlaybackBitrate
      if (bitrate?.STANDARD != null) mk.bitrate = bitrate.STANDARD
      else if (bitrate?.LOW != null) mk.bitrate = bitrate.LOW
      else mk.bitrate = 128
    } catch {}
    await wait(800)
    return true
  } catch (err) {
    console.warn('[playback] MEDIA_LICENSE recovery failed', err)
    return false
  }
}

async function runPlaybackAction(opts: {
  label: string
  primary: () => Promise<unknown>
  fallback?: () => Promise<unknown>
}) {
  try {
    await opts.primary()
    return
  } catch (err: any) {
    const first = extractPlaybackError(err)
    if (isBenignPlayInterruption(first)) return

    console.warn(`[playback] ${opts.label} failed, retrying…`, err)
    try {
      await wait(900)
      await opts.primary()
      return
    } catch (retryErr: any) {
      const second = extractPlaybackError(retryErr)
      if (isBenignPlayInterruption(second)) return

      if (/MEDIA_LICENSE|UNKNOWN_ERROR/i.test(second)) {
        const recovered = await tryMediaLicenseRecovery()
        if (recovered) {
          try {
            await opts.primary()
            return
          } catch (afterRecoveryErr: any) {
            console.warn('[playback] still failing after recovery', afterRecoveryErr)
          }
        }
      }

      if (opts.fallback) {
        try {
          console.warn(`[playback] ${opts.label} retry failed, using fallback…`, retryErr)
          await opts.fallback()
          return
        } catch (fallbackErr: any) {
          const finalRaw = extractPlaybackError(fallbackErr)
          console.error(`[playback] ${opts.label} fallback failed`, fallbackErr)
          toast.error('Playback failed', await detailedPlaybackMessage(finalRaw))
          return
        }
      }

      console.error(`[playback] ${opts.label} failed twice`, retryErr)
      toast.error('Playback failed', await detailedPlaybackMessage(second))
    }
  }
}

export function friendlyPlaybackError(raw: string): string {
  if (/CONTENT_EQUIVALENT/i.test(raw)) {
    return "Storefront mismatch. The track exists in one region but your Apple Music subscription is in another. Remove APPLE_STOREFRONT from .env (or set it to your subscription country) and restart."
  }
  if (/MEDIA_LICENSE/i.test(raw)) {
    return "Widevine DRM couldn't get a license. Wait 30-60s (CDM may be downloading) or sign out & sign back in."
  }
  if (/widevine|CDM|EME/i.test(raw)) return 'Widevine DRM is still warming up — try again in a few seconds.'
  if (/subscription|unauthorized|401|403/i.test(raw)) return 'Your Apple Music session expired. Sign out + back in.'
  if (/not found|404/i.test(raw)) return "This track isn't available in your storefront."
  if (/network|timeout|fetch/i.test(raw)) return 'Network hiccup. Check your connection.'
  if (/UNKNOWN_ERROR/i.test(raw)) {
    return 'MusicKit returned a generic playback failure. This is usually a DRM startup issue in Electron. Wait 15-30 seconds and try again; if it persists, sign out and sign back in.'
  }
  return raw.slice(0, 180)
}

/**
 * `playSongs` is the single entry point for "user clicked play on an
 * ordered list of tracks". It always hands MusicKit exactly ONE song
 * via `setQueue({ song })`, and seeds the client-side queue engine
 * (`usePlayer.originalPlaylist` + `playbackQueue`) which is the sole
 * source of truth for "what plays next". `artistMap` is optional; when
 * provided (album/playlist), `smartShuffle` uses it to spread clusters.
 */
export async function playSongs(
  songIds: string[],
  startAt = 0,
  artistMap?: Record<string, string>,
) {
  const ids = songIds
    .map((id) => String(id ?? '').trim())
    .filter(Boolean)
  if (ids.length === 0) return
  const index = Math.max(0, Math.min(startAt, ids.length - 1))
  // Library song IDs often look like "i.<...>" and can cause setQueue
  // to fail with UNKNOWN_ERROR in MusicKit JS. Keep catalog IDs only,
  // but preserve the original order so `originalPlaylist` is coherent.
  const playableOriginal = ids.filter((id) => !/^i\./i.test(id))
  if (playableOriginal.length === 0) {
    toast.error(
      'Playback failed',
      'This list only contains library-only tracks that MusicKit JS cannot queue directly. Try a catalog track from Search.',
    )
    return
  }
  if (playableOriginal.length !== ids.length) {
    console.warn(`[playSongs] dropped ${ids.length - playableOriginal.length} library-only IDs`)
  }
  // Resolve the clicked track against the filtered pool so "start at
  // index 3" still picks the right track after library-only entries
  // were dropped.
  const clickedRaw = ids[index]
  const clickedId = playableOriginal.includes(clickedRaw)
    ? clickedRaw
    : playableOriginal[0]

  const mk = getMusicKit()
  try { mk.autoplayEnabled = false } catch {}
  await runPlaybackAction({
    label: 'playSongs',
    primary: async () => {
      await mk.setQueue({ song: clickedId })
      await reapplyPlaybackModes()
      await wait(300)
      await mk.play()
    },
    fallback: async () => {
      await mk.setQueue({ song: clickedId, startPlaying: true })
      await reapplyPlaybackModes()
    },
  })
  await seedClientQueue(playableOriginal, clickedId, artistMap)
}

/** id → artist name for a list of Apple song resources (see `playSongs`). */
export function artistMapOf(tracks: any[]): Record<string, string> {
  const map: Record<string, string> = {}
  for (const t of tracks) {
    const id = String(t?.attributes?.playParams?.catalogId || t?.id || '')
    if (id && t?.attributes?.artistName) map[id] = t.attributes.artistName
  }
  return map
}

/**
 * "Shuffle" button: turn shuffle on and open with a random track — one the
 * user hasn't just heard. `tracks` are Apple song resources.
 */
export async function shufflePlay(tracks: any[]): Promise<void> {
  const { usePlayer } = await import('../store/player')
  const { smartShuffle } = await import('./shuffle')
  const artistMap = artistMapOf(tracks)
  const ids = tracks
    .map((t) => String(t?.attributes?.playParams?.catalogId || t?.id || ''))
    .filter((id) => id && !/^i\./i.test(id))
  const { setShuffle, recentPlays } = usePlayer.getState()
  setShuffle(true)
  // Nothing streamable: playSongs explains why.
  if (ids.length === 0) return playSongs(tracks.map((t) => t?.id))
  const first = smartShuffle(ids, { artistMap, recentPlays })[0]
  await playSongs(ids, ids.indexOf(first), artistMap)
}

/**
 * Album playback resolves to catalog track IDs and delegates to
 * `playSongs`. We also pass artistName info so smart shuffle can
 * spread featuring artists out from the main album artist.
 */
export async function playAlbum(albumId: string, startAt = 0) {
  try {
    const album = await getAlbum(albumId)
    const tracks = album?.relationships?.tracks?.data ?? []
    const trackIds: string[] = tracks
      .map((t: any) => String(t?.id ?? ''))
      .filter(Boolean)
    const artistMap: Record<string, string> = {}
    for (const t of tracks) {
      const tid = String(t?.id ?? '')
      const name = t?.attributes?.artistName
      if (tid && typeof name === 'string') artistMap[tid] = name
    }
    if (trackIds.length > 0) {
      await playSongs(trackIds, startAt, artistMap)
    }
  } catch (err) {
    console.error('[playAlbum] failed to resolve track IDs', err)
    toast.error('Playback failed', 'Could not load this album right now.')
  }
}

/**
 * Library-side playback. Library playlist/album responses carry tracks
 * whose `i.xxx` library IDs MusicKit JS cannot stream directly — but
 * each track's `attributes.playParams.catalogId` points to the streamable
 * catalog version. We pull catalog IDs and delegate to playSongs.
 */
async function playLibraryCollection(
  loader: () => Promise<any>,
  startAt = 0,
  label: string,
) {
  try {
    const item = await loader()
    const tracks = item?.relationships?.tracks?.data ?? []
    const trackIds: string[] = tracks
      .map((t: any) => String(t?.attributes?.playParams?.catalogId ?? ''))
      .filter(Boolean)
    const artistMap: Record<string, string> = {}
    for (const t of tracks) {
      const tid = String(t?.attributes?.playParams?.catalogId ?? '')
      const name = t?.attributes?.artistName
      if (tid && typeof name === 'string') artistMap[tid] = name
    }
    if (trackIds.length === 0) {
      toast.error('Playback failed', `No streamable tracks in this ${label}.`)
      return
    }
    await playSongs(trackIds, startAt, artistMap)
  } catch (err) {
    console.error(`[playLibrary${label}] failed`, err)
    toast.error('Playback failed', `Could not load this ${label} right now.`)
  }
}

export async function playLibraryPlaylist(id: string, startAt = 0) {
  await playLibraryCollection(() => getLibraryPlaylist(id), startAt, 'playlist')
}

export async function playLibraryAlbum(id: string, startAt = 0) {
  await playLibraryCollection(() => getLibraryAlbum(id), startAt, 'album')
}

export async function playPlaylist(playlistId: string, startAt = 0) {
  try {
    const playlist = await getPlaylist(playlistId)
    const tracks = playlist?.relationships?.tracks?.data ?? []
    const trackIds: string[] = tracks
      .map((t: any) => String(t?.attributes?.playParams?.catalogId ?? t?.id ?? ''))
      .filter(Boolean)
    const artistMap: Record<string, string> = {}
    for (const t of tracks) {
      const tid = String(t?.attributes?.playParams?.catalogId ?? t?.id ?? '')
      const name = t?.attributes?.artistName
      if (tid && typeof name === 'string') artistMap[tid] = name
    }
    if (trackIds.length > 0) {
      await playSongs(trackIds, startAt, artistMap)
    }
  } catch (err) {
    console.error('[playPlaylist] failed to resolve track IDs', err)
    toast.error('Playback failed', 'Could not load this playlist right now.')
  }
}

/**
 * Client-side queue mutations. MusicKit's own queue is always a
 * single-song playback unit, so "add to queue" / "remove from queue"
 * / "reorder" reduce to mutating `usePlayer.playbackQueue`. Manual
 * inserts are flagged `priority: true` so they survive shuffle toggles.
 */
async function queueInsert(songId: string, place: 'next' | 'later'): Promise<void> {
  if (!songId || /^i\./i.test(songId)) return
  try {
    const { usePlayer } = await import('../store/player')
    const { playbackQueue: cur, nowPlaying } = usePlayer.getState()
    // Index 0 must be the playing track. A station leaves the queue empty
    // while it plays, so take the head from nowPlaying — otherwise the added
    // song lands in the "current" slot and is dropped on the next track.
    const waiting = !!cur[0]?.pending
    const head = waiting ? undefined : cur[0] ?? (nowPlaying ? { id: nowPlaying.id } : undefined)
    // Dedupe against upcoming entries so re-adding moves instead of stacking.
    const rest = (waiting ? cur : cur.slice(1))
      .filter((it) => it.id !== songId)
      .map((it) => (it.pending ? { ...it, pending: undefined } : it))
    // "Later" = behind what the user already added, ahead of the source list.
    // Same order buildQueue uses, so a shuffle toggle doesn't move it.
    const firstOther = rest.findIndex((it) => !it.priority)
    const at = place === 'next' ? 0 : firstOther < 0 ? rest.length : firstOther
    const upcoming = [...rest.slice(0, at), { id: songId, priority: true }, ...rest.slice(at)]
    usePlayer.setState({
      playbackQueue: head
        ? [head, ...upcoming]
        : [{ ...upcoming[0], pending: true }, ...upcoming.slice(1)],
    })
  } catch (err) {
    console.warn('[queueInsert] failed', err)
  }
}

export const queuePlayNext = (songId: string) => queueInsert(songId, 'next')
export const queuePlayLater = (songId: string) => queueInsert(songId, 'later')

/**
 * Remove a track from the upcoming queue (indices ≥ 1). The currently
 * playing track can't be removed this way — use `next()` instead.
 */
export async function queueRemoveById(songId: string): Promise<void> {
  if (!songId) return
  try {
    const { usePlayer } = await import('../store/player')
    const { playbackQueue, playedIds } = usePlayer.getState()
    const head = playbackQueue[0]
    if (head?.id === songId) return // never drop the active track
    usePlayer.setState({
      playbackQueue: playbackQueue.filter((it, i) => i === 0 || it.id !== songId),
      playedIds: playedIds.filter((id) => id !== songId),
    })
  } catch (err) {
    console.warn('[queueRemoveById] failed', err)
  }
}

export async function queueRemoveAt(removeIdx: number): Promise<void> {
  try {
    const { usePlayer } = await import('../store/player')
    const q = usePlayer.getState().playbackQueue
    // Queue drawer indexes start at 0 for the upcoming list, which
    // maps to playbackQueue[removeIdx + 1].
    const item = q[removeIdx + 1]
    if (item) await queueRemoveById(item.id)
  } catch {}
}

/**
 * Reorder within the upcoming queue (indices ≥ 1). `from` / `to` are
 * indices INTO playbackQueue. Index 0 (current track) is fixed — the
 * caller should already be passing indices ≥ 1, but we guard anyway.
 */
export async function queueMove(fromIdx: number, toIdx: number): Promise<void> {
  if (fromIdx === toIdx) return
  try {
    const { usePlayer } = await import('../store/player')
    const q = [...usePlayer.getState().playbackQueue]
    if (fromIdx < 1 || fromIdx >= q.length || toIdx < 1 || toIdx >= q.length) return
    const [moved] = q.splice(fromIdx, 1)
    q.splice(toIdx, 0, moved)
    usePlayer.setState({ playbackQueue: q })
  } catch (err) {
    console.warn('[queueMove] failed', err)
  }
}

export async function playStation(stationId: string) {
  const mk = getMusicKit()
  await runPlaybackAction({
    label: 'playStation',
    primary: async () => {
      await mk.setQueue({ station: stationId })
      await reapplyPlaybackModes()
      await wait(300)
      await mk.play()
    },
    fallback: async () => {
      await mk.setQueue({ station: stationId, startPlaying: true })
      await reapplyPlaybackModes()
    },
  })
  // Stations stream one track at a time — no projectable source pool.
  // Clear the client queue so the drawer + shuffle logic don't show
  // stale data from a prior session.
  try {
    const { usePlayer } = await import('../store/player')
    usePlayer.setState({
      originalPlaylist: [],
      playbackQueue: [],
      playedIds: [],
      sourceArtists: {},
    })
  } catch {}
}

// ——— Create library playlist ———

export async function createLibraryPlaylist(name: string, description?: string, songIds: string[] = []) {
  const mk = getMusicKit()
  const body: any = {
    attributes: { name, description: description || '' },
  }
  if (songIds.length > 0) {
    body.relationships = {
      tracks: {
        data: songIds.map((id) => ({ id, type: 'songs' })),
      },
    }
  }
  const res = await mk.api.music('/v1/me/library/playlists', undefined, {
    fetchOptions: {
      method: 'POST',
      body: JSON.stringify(body),
    },
  })
  return res.data?.data?.[0]
}

export async function addToLibraryPlaylist(playlistId: string, songIds: string[]) {
  if (songIds.length === 0) return
  const mk = getMusicKit()
  await mk.api.music(`/v1/me/library/playlists/${playlistId}/tracks`, undefined, {
    fetchOptions: {
      method: 'POST',
      body: JSON.stringify({
        data: songIds.map((id) => ({ id, type: 'songs' })),
      }),
    },
  })
}

// Copy catalog URL for a given track/album/playlist
export async function catalogUrl(item: any): Promise<string | null> {
  try {
    const sf = await storefront()
    const type = String(item.type ?? '').replace('library-', '')
    const id = item.attributes?.playParams?.catalogId || item.id
    if (!type || !id) return null
    return `https://music.apple.com/${sf}/${type.replace(/s$/, '')}/${id}`
  } catch {
    return null
  }
}