import { createHash, randomBytes } from 'node:crypto'

/**
 * Minimal RFC 6455 WebSocket frame codec shared by venue stream clients.
 * Node's built-in WebSocket cannot set custom auth handshake headers, so
 * clients perform the HTTP Upgrade over node:https and use this codec for
 * masked client frames, unmasked server frames, 16/64-bit lengths,
 * fragmentation, and ping/pong.
 */

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export type WsOpcode = 0x0 | 0x1 | 0x2 | 0x8 | 0x9 | 0xa

export interface WsFrame {
  fin: boolean
  opcode: WsOpcode
  payload: Buffer
}

export function encodeWsFrame(opcode: WsOpcode, payload: Buffer = Buffer.alloc(0), mask = true): Buffer {
  const len = payload.length
  let headerLen = 2
  if (len >= 126 && len <= 0xffff) headerLen += 2
  else if (len > 0xffff) headerLen += 8
  if (mask) headerLen += 4

  const frame = Buffer.alloc(headerLen + len)
  frame[0] = 0x80 | opcode
  let offset = 2
  if (len < 126) {
    frame[1] = (mask ? 0x80 : 0) | len
  } else if (len <= 0xffff) {
    frame[1] = (mask ? 0x80 : 0) | 126
    frame.writeUInt16BE(len, 2)
    offset = 4
  } else {
    frame[1] = (mask ? 0x80 : 0) | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
    offset = 10
  }

  if (!mask) {
    payload.copy(frame, offset)
    return frame
  }
  const maskKey = randomBytes(4)
  maskKey.copy(frame, offset)
  offset += 4
  for (let i = 0; i < len; i++) {
    frame[offset + i] = payload[i]! ^ maskKey[i % 4]!
  }
  return frame
}

/** Incremental frame decoder: feed arbitrary TCP chunks, receive complete frames. */
export function createWsFrameDecoder(onFrame: (frame: WsFrame) => void, maxPayloadBytes = 8 * 1024 * 1024) {
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  return (chunk: Buffer): void => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
    for (;;) {
      if (buffer.length < 2) return
      const b0 = buffer[0]!
      const b1 = buffer[1]!
      const fin = (b0 & 0x80) !== 0
      const opcode = (b0 & 0x0f) as WsOpcode
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let offset = 2

      if (len === 126) {
        if (buffer.length < 4) return
        len = buffer.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (buffer.length < 10) return
        const big = buffer.readBigUInt64BE(2)
        if (big > BigInt(maxPayloadBytes)) throw new Error(`WebSocket frame too large: ${big} bytes`)
        len = Number(big)
        offset = 10
      }
      if (len > maxPayloadBytes) throw new Error(`WebSocket frame too large: ${len} bytes`)

      const maskBytes = masked ? 4 : 0
      if (buffer.length < offset + maskBytes + len) return

      let payload: Buffer<ArrayBufferLike>
      if (masked) {
        const maskKey = buffer.subarray(offset, offset + 4)
        const start = offset + 4
        payload = Buffer.alloc(len)
        for (let i = 0; i < len; i++) payload[i] = buffer[start + i]! ^ maskKey[i % 4]!
      } else {
        payload = buffer.subarray(offset, offset + len)
      }
      buffer = buffer.subarray(offset + maskBytes + len)
      onFrame({ fin, opcode, payload })
    }
  }
}

export function verifyWsAccept(secWebSocketKey: string, acceptHeader: string | undefined): boolean {
  const expected = createHash('sha1').update(secWebSocketKey + WS_GUID).digest('base64')
  return acceptHeader === expected
}
