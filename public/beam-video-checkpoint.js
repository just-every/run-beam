for (const video of document.querySelectorAll('video[data-video-checkpoint]')) {
  const assignment = video.dataset.assignment
  const lesson = video.dataset.lesson
  const block = Number(video.dataset.position)
  const resets = Number(video.dataset.resets)
  const writer = crypto.randomUUID()
  let saved = Number(video.dataset.videoCheckpoint)
  let pending = null
  let sequence = 0
  let restoring = saved > 0
  let observed = false
  let lastSample = performance.now()

  function restore() {
    const target = Math.min(saved / 1000, video.duration)
    if (Number.isFinite(target) && target > 0 && target !== video.currentTime) video.currentTime = target
    else restoring = false
  }
  if (restoring) {
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) restore()
    else video.addEventListener('loadedmetadata', restore, { once: true })
  }

  async function send() {
    const sample = pending
    if (!sample || sample.sending) return
    sample.sending = true
    const { positionMs, sequence } = sample
    try {
      const response = await fetch('/api/beam/lesson.video-checkpoint', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ assignment, lesson, block, resets, writer, sequence, positionMs }),
        keepalive: true,
      })
      if (response.ok && pending === sample) {
        saved = positionMs
        pending = null
      }
    } catch {
      // The next player event or reconnection can retry the last observed position.
    } finally {
      sample.sending = false
    }
  }

  function sample() {
    if (restoring || video.seeking || !Number.isFinite(video.currentTime)) return
    observed = true
    lastSample = performance.now()
    const positionMs = Math.round(video.currentTime * 1000)
    // Send a pause/leave independently of an earlier save whose response may
    // arrive after the page closes. The server orders samples from this player.
    if (positionMs !== (pending?.positionMs ?? saved)) pending = { positionMs, sequence: ++sequence, sending: false }
    void send()
  }

  video.addEventListener('seeked', () => {
    if (restoring) restoring = false
    else sample()
  })
  video.addEventListener('play', () => { lastSample = performance.now() })
  video.addEventListener('timeupdate', () => {
    if (!video.paused && performance.now() - lastSample >= 5000) sample()
  })
  video.addEventListener('pause', sample)
  video.addEventListener('ended', sample)
  const leave = () => {
    if (observed || !video.paused) sample()
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) leave()
  })
  window.addEventListener('pagehide', leave)
  window.addEventListener('online', send)
}
