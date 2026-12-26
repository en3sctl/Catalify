import { usePlayer } from '../store/player'

/**
 * Windows media session (SMTC): what the taskbar / volume flyout / lock
 * screen show, and where the hardware media keys go.
 *
 * MusicKit fills in the metadata, but its button handlers act on its own
 * queue, which only ever holds ONE song — so it drops the next/previous
 * buttons entirely. The real queue lives in our store, so we own the
 * handlers and ignore MusicKit's attempts to replace them.
 *
 * Do NOT register MediaPlayPause & co. with Electron's globalShortcut:
 * that makes Chromium stop publishing the session to Windows at all.
 *
 * Call before MusicKit.configure().
 */
let installed = false

export function installMediaSession(): void {
  const session = navigator.mediaSession
  if (installed || !session) return
  installed = true

  const setHandler = session.setActionHandler.bind(session)
  session.setActionHandler = () => {}

  const player = () => usePlayer.getState()
  setHandler('play', () => { player().play() })
  setHandler('pause', () => { player().pause() })
  setHandler('nexttrack', () => { player().next() })
  setHandler('previoustrack', () => { player().previous() })
  setHandler('seekto', (d) => {
    if (typeof d.seekTime === 'number') player().seek(d.seekTime * 1000)
  })
}
