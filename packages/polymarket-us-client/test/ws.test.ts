import { createHash, generateKeyPairSync } from 'node:crypto'
import https from 'node:https'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  connectPmUsMarketSocket,
  createWsFrameDecoder,
  encodeWsFrame,
  verifyWsAccept,
  type WsFrame,
} from '../src/ws.js'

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

describe('connectPmUsMarketSocket', () => {
  afterEach(() => vi.restoreAllMocks())

  it('reports upgraded-socket errors and closes cleanly instead of crashing on ECONNRESET', async () => {
    const upgraded = new PassThrough()
    let upgradeHandler: ((res: { headers: Record<string, string> }, socket: PassThrough, head: Buffer) => void) | undefined
    let wsKey = ''

    vi.spyOn(https, 'request').mockImplementation(((options: { headers: Record<string, string> }) => {
      wsKey = options.headers['Sec-WebSocket-Key']!
      const req = {
        on: (event: string, handler: (...args: never[]) => void) => {
          if (event === 'upgrade') upgradeHandler = handler as unknown as typeof upgradeHandler
          return req
        },
        end: vi.fn(),
        destroy: vi.fn(),
      }
      return req
    }) as unknown as typeof https.request)

    const { privateKey } = generateKeyPairSync('ed25519')
    const rawSecret = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)).toString('base64')
    const onError = vi.fn()
    const onClose = vi.fn()
    const handle = connectPmUsMarketSocket({
      credentials: { keyId: 'key-1', secretKey: rawSecret },
      slugs: ['aec-test'],
      onMessage: vi.fn(),
      onError,
      onClose,
    })

    const accept = createHash('sha1').update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    upgradeHandler!({ headers: { 'sec-websocket-accept': accept } }, upgraded, Buffer.alloc(0))
    expect(handle.connected).toBe(true)

    const reset = new Error('read ECONNRESET')
    upgraded.emit('error', reset)

    expect(onError).toHaveBeenCalledWith(reset)
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledWith(1006, 'socket closed')
      expect(handle.connected).toBe(false)
    })
  })
})
