for (const video of document.querySelectorAll('video[data-video-checkpoint]')) {
  const assignment = video.dataset.assignment
  const lesson = video.dataset.lesson
  const block = Number(video.dataset.position)
  const resets = Number(video.dataset.resets)
  let saved = Number(video.dataset.videoCheckpoint)
  let pending = saved
  let restoring = saved > 0
  let observed = false
  let sending = false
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
    if (sending || pending === saved) return
    sending = true
    const positionMs = pending
    let accepted = false
    try {
      const response = await fetch('/api/beam/lesson.video-checkpoint', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ assignment, lesson, block, resets, positionMs }),
        keepalive: true,
      })
      accepted = response.ok
      if (accepted) saved = positionMs
    } catch {
      // The next player event or reconnection can retry the last observed position.
    } finally {
      sending = false
      if (accepted) void send()
    }
  }

  function sample() {
    if (restoring || video.seeking || !Number.isFinite(video.currentTime)) return
    observed = true
    lastSample = performance.now()
    pending = Math.round(video.currentTime * 1000)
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
