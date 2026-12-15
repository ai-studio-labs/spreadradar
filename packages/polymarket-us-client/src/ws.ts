import { createHash, randomBytes } from 'node:crypto'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import { buildPmUsAuthHeaders, parsePmUsPrivateKey, type PolymarketUsCredentials } from './auth.js'

/**
 * Minimal RFC 6455 WebSocket client over node:https for Polymarket US market
 * streams. Zero external dependencies (Node's built-in WebSocket cannot set
 * the X-PM-* handshake headers). Supports masked client text/pong/close
 * frames, unmasked server frames, 16/64-bit lengths, fragmentation, ping/pong.
 */

export const PM_US_MARKETS_WS_PATH = '/v1/ws/markets'
export const PM_US_MARKETS_WS_URL = `wss://api.polymarket.us${PM_US_MARKETS_WS_PATH}`
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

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

export interface PmUsMarketSocketOptions {
  credentials: PolymarketUsCredentials
  slugs: string[]
  /** 1 = MARKET_DATA (full book + stats), 2 = MARKET_DATA_LITE, 3 = TRADE. */
  subscriptionType?: 1 | 2 | 3
  url?: string
  requestId?: string
  onMessage: (message: Record<string, unknown>, recvTs: string) => void
  onOpen?: () => void
  onClose?: (code: number, reason: string) => void
  onError?: (error: Error) => void
}

export interface PmUsMarketSocketHandle {
  close(): void
  readonly connected: boolean
}

export function connectPmUsMarketSocket(options: PmUsMarketSocketOptions): PmUsMarketSocketHandle {
  const url = new URL(options.url ?? PM_US_MARKETS_WS_URL)
  const path = `${url.pathname}${url.search}`
  const key = randomBytes(16).toString('base64')
  const privateKey = parsePmUsPrivateKey(options.credentials.secretKey)
  const headers = buildPmUsAuthHeaders('GET', path, options.credentials, Date.now(), privateKey)
  const requestId = options.requestId ?? `sub-${Date.now()}`

  let socket: Duplex | null = null
  let closed = false
  let fragments: Buffer[] = []

  const send = (opcode: WsOpcode, payload: Buffer): void => {
    if (socket && !closed && !socket.destroyed) socket.write(encodeWsFrame(opcode, payload, true))
  }

  const req = https.request({
    hostname: url.hostname,
    port: url.port ? Number(url.port) : 443,
    path,
    method: 'GET',
    headers: {
      ...headers,
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
    },
    timeout: 10_000,
  })

  req.on('upgrade', (res, upgradedSocket, head) => {
    if (!verifyWsAccept(key, res.headers['sec-websocket-accept'])) {
      upgradedSocket.destroy()
      options.onError?.(new Error('Invalid Sec-WebSocket-Accept from Polymarket US'))
      return
    }
    socket = upgradedSocket

    const decode = createWsFrameDecoder((frame) => {
      if (frame.opcode === 0x9) {
        send(0xa, frame.payload)
        return
      }
      if (frame.opcode === 0x8) {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000
        const reason = frame.payload.subarray(2).toString('utf8')
        send(0x8, frame.payload)
        closed = true
        socket?.end()
        options.onClose?.(code, reason)
        return
      }
      if (frame.opcode === 0x1 || frame.opcode === 0x2 || frame.opcode === 0x0) {
        fragments.push(frame.payload)
        if (!frame.fin) return
        const full = Buffer.concat(fragments)
        fragments = []
        if (frame.opcode === 0x2) return // binary frames unused by PM US JSON API
        const recvTs = new Date().toISOString()
        try {
          const parsed = JSON.parse(full.toString('utf8')) as Record<string, unknown>
          options.onMessage(parsed, recvTs)
        } catch (error) {
          options.onError?.(error instanceof Error ? error : new Error(String(error)))
        }
      }
    })

    socket.on('data', (chunk: Buffer) => {
      try {
        decode(chunk)
      } catch (error) {
        options.onError?.(error instanceof Error ? error : new Error(String(error)))
        socket?.destroy()
      }
    })
    socket.on('error', (error) => options.onError?.(error))
    socket.on('close', () => {
      if (!closed) {
        closed = true
        options.onClose?.(1006, 'socket closed')
      }
    })

    send(
      0x1,
      Buffer.from(
        JSON.stringify({
          subscribe: {
            request_id: requestId,
            subscription_type: options.subscriptionType ?? 1,
            market_slugs: options.slugs,
          },
        }),
      ),
    )
    if (head.length > 0) decode(head)
    options.onOpen?.()
  })

  req.on('response', (res) => {
    options.onError?.(new Error(`WebSocket upgrade rejected: HTTP ${res.statusCode}`))
    req.destroy()
  })
  req.on('timeout', () => {
    options.onError?.(new Error('WebSocket handshake timed out'))
    req.destroy()
  })
  req.on('error', (error) => {
    if (!closed) options.onError?.(error)
  })
  req.end()

  return {
    get connected() {
      return socket !== null && !closed && !socket.destroyed
    },
    close() {
      if (closed) return
      closed = true
      if (socket && !socket.destroyed) {
        send(0x8, Buffer.from([0x03, 0xe8]))
        socket.end()
      } else {
        req.destroy()
      }
    },
  }
}
