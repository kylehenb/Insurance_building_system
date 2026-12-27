// Hands the microphone's sound to the page in pieces of about 40 ms.
class Mic extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buffer = new Float32Array(2048)
    this.used = 0
  }
  process(inputs) {
    const input = inputs[0][0]
    if (input) {
      for (let i = 0; i < input.length; i++) {
        this.buffer[this.used++] = input[i]
        if (this.used === this.buffer.length) {
          this.port.postMessage(this.buffer.slice(0))
          this.used = 0
        }
      }
    }
    return true
  }
}
registerProcessor('mic', Mic)
