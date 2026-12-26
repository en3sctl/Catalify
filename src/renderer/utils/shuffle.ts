/**
 * Shuffle engine. Pure functions, no store / MusicKit access.
 *
 * Plain Fisher–Yates is statistically fair but doesn't *feel* random:
 * artists clump together and yesterday's songs keep opening the queue.
 * Two ideas fix that (both are what Spotify has published about its own
 * shuffle):
 *
 *  1. Spacing — each artist's songs are spread evenly over the whole
 *     list (random phase + jitter), so a 40%-one-artist playlist doesn't
 *     leave a wall of that artist at the end.
 *  2. Fewer repeats — build several random orders, score each by how
 *     early it puts recently played songs, keep the freshest. Every order
 *     is still random; we only pick between them.
 */

const CANDIDATES = 24
const DAY_MS = 24 * 60 * 60 * 1000
/** Staleness falls to ~37% after this long. */
const RECENCY_DECAY_MS = 3 * DAY_MS

export interface ShuffleContext {
  /** id → artistName. Missing entries are treated as unique artists. */
  artistMap?: Record<string, string>
  /** id → last played (ms epoch). */
  recentPlays?: Record<string, number>
  /** Track playing right before this order starts. */
  previousId?: string | null
  now?: number
}

export function fisherYates<T>(arr: readonly T[]): T[] {
  const a = arr.slice()
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/** Spread same-artist items apart; order inside an artist is random. */
export function spreadByArtist(
  ids: readonly string[],
  artistMap: Record<string, string> = {},
  previousId?: string | null,
): string[] {
  const groups = new Map<string, string[]>()
  ids.forEach((id, i) => {
    const key = artistMap[id]?.trim().toLowerCase() || `?${i}`
    const g = groups.get(key)
    if (g) g.push(id)
    else groups.set(key, [id])
  })

  const placed: Array<{ id: string; pos: number }> = []
  for (const group of groups.values()) {
    const step = 1 / group.length
    const phase = Math.random() * step
    fisherYates(group).forEach((id, i) => {
      const jitter = group.length > 1 ? (Math.random() - 0.5) * 0.3 * step : 0
      placed.push({ id, pos: phase + i * step + jitter })
    })
  }
  const out = placed.sort((a, b) => a.pos - b.pos).map((p) => p.id)

  // Spacing is approximate, so neighbours can still collide. Pull the
  // nearest different-artist track forward to break each collision.
  const same = (a?: string | null, b?: string | null) =>
    !!a && !!b && !!artistMap[a] &&
    artistMap[a].trim().toLowerCase() === artistMap[b]?.trim().toLowerCase()
  for (let i = 0; i < out.length - 1; i++) {
    const before = i === 0 ? previousId : out[i - 1]
    if (!same(before, out[i])) continue
    const swap = out.findIndex((id, j) => j > i && !same(before, id))
    if (swap < 0) break
    out.splice(i, 0, out.splice(swap, 1)[0])
  }
  return out
}

/** Higher = staler: recently played songs near the front cost the most. */
export function repeatCost(
  order: readonly string[],
  recentPlays: Record<string, number>,
  now = Date.now(),
): number {
  let cost = 0
  order.forEach((id, i) => {
    const at = recentPlays[id]
    if (!at) return
    const earliness = 1 - i / order.length
    cost += Math.exp(-Math.max(0, now - at) / RECENCY_DECAY_MS) * earliness * earliness
  })
  return cost
}

export function smartShuffle(ids: readonly string[], ctx: ShuffleContext = {}): string[] {
  const { artistMap, recentPlays = {}, previousId, now = Date.now() } = ctx
  if (ids.length < 2) return ids.slice()
  let best: string[] = []
  let bestCost = Infinity
  // Nothing in the list was played recently → any order is equally fresh.
  const rounds = ids.some((id) => recentPlays[id]) ? CANDIDATES : 1
  for (let c = 0; c < rounds; c++) {
    const order = spreadByArtist(ids, artistMap, previousId)
    const cost = repeatCost(order, recentPlays, now)
    if (cost < bestCost) {
      best = order
      bestCost = cost
    }
  }
  return best
}
