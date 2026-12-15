import { describe, expect, it } from 'vitest'
import { createWsFrameDecoder, encodeWsFrame, verifyWsAccept, type WsFrame } from '../src/ws.js'

describe('RFC 6455 frame codec', () => {
  it('verifies the RFC 6455 Section 1.3 handshake accept hash', () => {
    expect(verifyWsAccept('dGhlIHNhbXBsZSBub25jZQ==', 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')).toBe(true)
    expect(verifyWsAccept('dGhlIHNhbXBsZSBub25jZQ==', 'bad')).toBe(false)
  })

  it('masks client frames and round-trips short, 16-bit, and 64-bit payloads across split TCP chunks', () => {
    const payloads = [
      Buffer.from('{"subscribe":{}}'),
      Buffer.from('x'.repeat(300)),
      Buffer.from('y'.repeat(70_000)),
    ]
    const wire = Buffer.concat(payloads.map((p) => encodeWsFrame(0x1, p, true)))
    const frames: WsFrame[] = []
    const decode = createWsFrameDecoder((f) => frames.push(f))

    // Feed 7-byte chunks to exercise partial headers and partial extended lengths.
    for (let i = 0; i < wire.length; i += 7) decode(wire.subarray(i, i + 7))

    expect(frames).toHaveLength(3)
    for (let i = 0; i < payloads.length; i++) {
      expect(frames[i]!.fin).toBe(true)
      expect(frames[i]!.opcode).toBe(0x1)
      expect(frames[i]!.payload.equals(payloads[i]!)).toBe(true)
    }
  })

  it('decodes unmasked server frames and pong opcodes', () => {
    const frames: WsFrame[] = []
    const decode = createWsFrameDecoder((f) => frames.push(f))
    decode(encodeWsFrame(0x1, Buffer.from('{"heartbeat":{}}'), false))
    decode(encodeWsFrame(0xa, Buffer.from([1, 2, 3]), false))
    expect(frames[0]!.payload.toString('utf8')).toBe('{"heartbeat":{}}')
    expect(frames[1]!.opcode).toBe(0xa)
  })

  it('rejects oversized frames instead of allocating unbounded memory', () => {
    const decode = createWsFrameDecoder(() => {}, 1024)
    expect(() => decode(encodeWsFrame(0x1, Buffer.alloc(2048), false))).toThrow(/too large/)
  })
})
