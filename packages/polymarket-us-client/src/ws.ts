import https from 'node:https'
import type { Duplex } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { createWsFrameDecoder, encodeWsFrame, verifyWsAccept, type WsOpcode } from '@spreadradar/ws-codec'
import { buildPmUsAuthHeaders, parsePmUsPrivateKey, type PolymarketUsCredentials } from './auth.js'

export { createWsFrameDecoder, encodeWsFrame, verifyWsAccept } from '@spreadradar/ws-codec'
export type { WsFrame, WsOpcode } from '@spreadradar/ws-codec'

export const PM_US_MARKETS_WS_PATH = '/v1/ws/markets'
export const PM_US_MARKETS_WS_URL = `wss://api.polymarket.us${PM_US_MARKETS_WS_PATH}`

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
    if (socket && !closed && !socket.destroyed && socket.writable) {
      socket.write(encodeWsFrame(opcode, payload, true))
    }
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
    socket.on('error', (error: Error) => {
      if (!closed) options.onError?.(error)
      socket?.destroy()
    })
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
