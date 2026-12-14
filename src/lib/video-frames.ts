/**
 * Browser-only helper: grabs a few evenly spaced still frames from a video File.
 *
 * Why: Sightengine's image check (the one the Image tab already uses) needs
 * pictures, not a video file. Cutting frames out in the browser means no
 * ffmpeg on the server, no 60-second / 50 MB video limit, and only a few
 * small JPEGs are uploaded.
 *
 * It NEVER throws. If the browser cannot decode the video (e.g. some .mkv/.avi),
 * it returns [] and the caller just uploads the video as before - the server
 * then falls back to the main AI.
 */
export async function captureVideoFrames(
  file: File,
  count = 6,
  maxDim = 1024,
): Promise<Blob[]> {
  if (typeof document === 'undefined') return []

  const url = URL.createObjectURL(file)
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'

  const frames: Blob[] = []

  try {
    // Wait until the first frame is decoded (or give up after 15 s).
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('video load timeout')), 15000)
      video.onloadeddata = () => {
        clearTimeout(timer)
        resolve()
      }
      video.onerror = () => {
        clearTimeout(timer)
        reject(new Error('browser cannot decode this video'))
      }
      video.src = url
    })

    const duration = video.duration
    if (!Number.isFinite(duration) || duration <= 0) return []
    if (!video.videoWidth || !video.videoHeight) return []

    const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(video.videoWidth * scale)
    canvas.height = Math.round(video.videoHeight * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) return []

    const seekTo = (t: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          video.removeEventListener('seeked', onSeeked)
          reject(new Error('seek timeout'))
        }, 8000)
        const onSeeked = () => {
          clearTimeout(timer)
          video.removeEventListener('seeked', onSeeked)
          resolve()
        }
        video.addEventListener('seeked', onSeeked)
        video.currentTime = t
      })

    // Sample between 5% and 95% of the clip, so black lead-in/out frames are skipped.
    for (let i = 0; i < count; i++) {
      const ratio = count === 1 ? 0.5 : 0.05 + (0.9 * i) / (count - 1)
      try {
        await seekTo(duration * ratio)
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, 'image/jpeg', 0.9),
        )
        if (blob && blob.size > 0) frames.push(blob)
      } catch {
        // Skip this frame, keep going with the others.
      }
    }
  } catch {
    // Could not load/decode - caller continues without frames.
  } finally {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }

  return frames
}

/** Adds the frames to an upload as frame_0, frame_1, ... (what the video route reads). */
export function appendFramesToForm(form: FormData, frames: Blob[]): void {
  frames.forEach((blob, i) => form.append(`frame_${i}`, blob, `frame_${i}.jpg`))
}
