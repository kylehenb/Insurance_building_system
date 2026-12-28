// The back camera for guided inspections and the voice test: picture on the
// screen, 0.5x where the phone has it, and a photo from what's showing.

export type Lens = 'wide' | 'normal'
export const PICTURE = { width: { ideal: 1920 }, height: { ideal: 1440 } }

export class Camera {
  video: HTMLVideoElement | null = null
  private picture: MediaStream | null = null
  private lenses: { wide?: string; normal?: string; zoom?: boolean } = {}
  /** Goes up each time it's closed, so a slow start doesn't leave the camera on. */
  private turn = 0

  /** Told which lens is on, or null when the phone gives no choice. */
  constructor(private changed: (lens: Lens | null, note?: string) => void) {}

  /** Asks for the camera. False when it's blocked or there isn't one. */
  async open(): Promise<boolean> {
    const turn = this.turn
    const stream = await navigator.mediaDevices?.getUserMedia({ video: { facingMode: 'environment', ...PICTURE } }).catch(() => null)
    const track = stream?.getVideoTracks()[0]
    if (!track) return false
    if (turn !== this.turn) { track.stop(); return false }
    await this.use(track)
    return true
  }

  /** Starts with a picture already allowed, such as one asked for with the microphone. */
  async use(track: MediaStreamTrack) {
    this.picture = new MediaStream([track])
    await this.show()
    await this.findLenses(track)
    // Rooms need the 0.5x lens: at 1x a bathroom doesn't fit in the photo
    if (this.lenses.wide || this.lenses.zoom) await this.useLens('wide')
  }

  /** iPhone lists each lens by name, once the camera is allowed. Others may offer zoom below 1. */
  private async findLenses(track: MediaStreamTrack) {
    const cameras = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter(d => d.kind === 'videoinput')
    const wide = cameras.find(d => /ultra.?wide/i.test(d.label) && !/front/i.test(d.label))
    const normal = cameras.find(d => /^back camera$/i.test(d.label)) ?? cameras.find(d => /back/i.test(d.label) && !/ultra|tele|dual|triple/i.test(d.label))
    const zoom = (track.getCapabilities?.() as { zoom?: { min: number } } | undefined)?.zoom
    this.lenses = wide && normal ? { wide: wide.deviceId, normal: normal.deviceId } : { zoom: !!zoom && zoom.min < 1 }
  }

  async useLens(lens: Lens) {
    const turn = this.turn
    const now = this.picture?.getVideoTracks()[0]
    if (!now) return
    try {
      if (this.lenses.zoom) {
        const { min } = (now.getCapabilities() as { zoom: { min: number } }).zoom
        await now.applyConstraints({ advanced: [{ zoom: lens === 'wide' ? min : 1 } as MediaTrackConstraintSet] })
      } else {
        const id = this.lenses[lens]
        if (!id) return
        // One lens at a time on iPhone. The microphone carries on in its own stream.
        now.stop()
        const next = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: id }, ...PICTURE } })
        if (turn !== this.turn) return next.getTracks().forEach(t => t.stop())
        this.picture = next
        await this.show()
      }
      this.changed(lens)
    } catch {
      if (turn !== this.turn) return
      this.lenses = {}
      this.changed(null, 'This phone wouldn’t change lens')
      if (now.readyState === 'live') return
      const back = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', ...PICTURE } }).catch(() => null)
      if (turn !== this.turn) return back?.getTracks().forEach(t => t.stop())
      this.picture = back
      await this.show()
    }
  }

  private async show() {
    if (!this.video) return
    this.video.srcObject = this.picture
    await this.video.play().catch(() => {})
  }

  size(): string | null {
    const { width, height } = this.picture?.getVideoTracks()[0]?.getSettings() ?? {}
    return width && height ? `${width} x ${height}` : null
  }

  /** What's showing now, or null before the first picture. */
  grab(): HTMLCanvasElement | null {
    const v = this.video
    if (!v?.videoWidth || this.picture?.getVideoTracks()[0]?.readyState !== 'live') return null
    const canvas = document.createElement('canvas')
    canvas.width = v.videoWidth
    canvas.height = v.videoHeight
    canvas.getContext('2d')?.drawImage(v, 0, 0)
    return canvas
  }

  close() {
    this.turn++
    this.picture?.getTracks().forEach(t => t.stop())
    this.picture = null
    this.lenses = {}
  }
}
