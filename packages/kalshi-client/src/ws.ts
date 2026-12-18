import { constants, createPrivateKey, randomBytes, sign as cryptoSign, type KeyObject } from 'node:crypto'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import { createWsFrameDecoder, encodeWsFrame, verifyWsAccept, type WsOpcode } from '@spreadradar/ws-codec'

export const KALSHI_PROD_WS_URL = 'wss://external-api-ws.kalshi.com/trade-api/ws/v2'
export const KALSHI_DEMO_WS_URL = 'wss://demo-api.kalshi.co/trade-api/ws/v2'
export const KALSHI_WS_PATH = '/trade-api/ws/v2'

export interface KalshiWsCredentials {
  keyId: string
  privateKeyPem: string
}

/** Signs `${timestampMs}GET${path}` with RSA-PSS-SHA256 or Ed25519 (auto-detected from key). */
export function buildKalshiWsAuthHeaders(
  path: string,
  credentials: KalshiWsCredentials,
  timestampMs: number = Date.now(),
  privateKey?: KeyObject,
): Record<string, string> {
  const key = privateKey ?? createPrivateKey(credentials.privateKeyPem)
  const message = Buffer.from(`${timestampMs}GET${path}`)
  let signature: Buffer
  if (key.asymmetricKeyType === 'ed25519') {
    signature = cryptoSign(null, message, key)
  } else if (key.asymmetricKeyType === 'rsa') {
    signature = cryptoSign('sha256', message, {
      key,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    })
  } else {
    throw new Error(`Unsupported Kalshi key type: ${key.asymmetricKeyType} (expected RSA or Ed25519)`)
  }
  return {
    'KALSHI-ACCESS-KEY': credentials.keyId,
    'KALSHI-ACCESS-TIMESTAMP': String(timestampMs),
    'KALSHI-ACCESS-SIGNATURE': signature.toString('base64'),
  }
}

export interface KalshiYesTopOfBook {
  yesBid: number
  yesBidSize: number
  yesAsk: number
  yesAskSize: number
}

type LevelTuple = [string, string]

/**
 * Local Kalshi YES order book maintained from `orderbook_snapshot` +
 * `orderbook_delta`. Prices are keyed as integer 1e-4 dollars so 4-decimal
 * fixed-point strings never suffer float-key drift. Buying NO at ask is
 * selling YES at bid, so yesAsk = 1 - best(noBids) and its size is that NO
 * bid's size.
 */
export class KalshiOrderBook {
  private readonly yesBids = new Map<number, number>()
  private readonly noBids = new Map<number, number>()
  lastSeq = 0
  lastClock = 0
  hasSnapshot = false

  applySnapshot(msg: {
    yes_dollars_fp?: LevelTuple[]
    no_dollars_fp?: LevelTuple[]
    clock?: number
  }): void {
    this.yesBids.clear()
    this.noBids.clear()
    for (const [px, qty] of msg.yes_dollars_fp ?? []) this.setLevel(this.yesBids, px, Number(qty))
    for (const [px, qty] of msg.no_dollars_fp ?? []) this.setLevel(this.noBids, px, Number(qty))
    this.lastClock = msg.clock ?? 0
    this.hasSnapshot = true
  }

  applyDelta(msg: {
    side: 'yes' | 'no'
    price_dollars: string
    delta_fp: string
    clock?: number
  }): void {
    const map = msg.side === 'yes' ? this.yesBids : this.noBids
    const key = toPriceKey(msg.price_dollars)
    const next = (map.get(key) ?? 0) + Number(msg.delta_fp)
    this.setLevel(map, key, next)
    this.lastClock = msg.clock ?? this.lastClock
  }

  topOfBook(): KalshiYesTopOfBook | undefined {
    if (!this.hasSnapshot || this.yesBids.size === 0 || this.noBids.size === 0) return undefined
    let bestYesBid = -1
    for (const k of this.yesBids.keys()) if (k > bestYesBid) bestYesBid = k
    let bestNoBid = -1
    for (const k of this.noBids.keys()) if (k > bestNoBid) bestNoBid = k
    if (bestYesBid < 0 || bestNoBid < 0) return undefined
    const yesAskKey = 10_000 - bestNoBid
    if (yesAskKey <= bestYesBid) return undefined
    return {
      yesBid: bestYesBid / 10_000,
      yesBidSize: this.yesBids.get(bestYesBid) ?? 0,
      yesAsk: yesAskKey / 10_000,
      yesAskSize: this.noBids.get(bestNoBid) ?? 0,
    }
  }

  private setLevel(map: Map<number, number>, priceOrKey: string | number, qty: number): void {
    const key = typeof priceOrKey === 'number' ? priceOrKey : toPriceKey(priceOrKey)
    if (!(qty > 1e-9)) map.delete(key)
    else map.set(key, qty)
  }
}

function toPriceKey(priceDollars: string): number {
  return Math.round(Number(priceDollars) * 10_000)
}

export interface KalshiBookUpdate {
  ticker: string
  top: KalshiYesTopOfBook
  recvTs: string
  exchangeTsMs?: number
  sendingTsMs?: number
  isSnapshot: boolean
}

export interface KalshiOrderbookSocketOptions {
  credentials: KalshiWsCredentials
  tickers: string[]
  url?: string
  onBook: (update: KalshiBookUpdate) => void
  onOpen?: () => void
  onClose?: (code: number, reason: string) => void
  onError?: (error: Error) => void
}

export interface KalshiOrderbookSocketHandle {
  close(): void
  requestSnapshots(): void
  readonly connected: boolean
}

interface KalshiWsEnvelope {
  type?: string
  sid?: number
  seq?: number
  sending_ts_ms?: number
  msg?: {
    channel?: string
    sid?: number
    market_ticker?: string
    clock?: number
    yes_dollars_fp?: LevelTuple[]
    no_dollars_fp?: LevelTuple[]
    side?: 'yes' | 'no'
    price_dollars?: string
    delta_fp?: string
    ts_ms?: number
    code?: number
    error?: string
  }
}

export function connectKalshiOrderbookSocket(options: KalshiOrderbookSocketOptions): KalshiOrderbookSocketHandle {
  const url = new URL(options.url ?? KALSHI_PROD_WS_URL)
  const path = `${url.pathname}${url.search}`
  const key = randomBytes(16).toString('base64')
  const privateKey = createPrivateKey(options.credentials.privateKeyPem)
  const headers = buildKalshiWsAuthHeaders(path, options.credentials, Date.now(), privateKey)

  const books = new Map<string, KalshiOrderBook>()
  for (const ticker of options.tickers) books.set(ticker, new KalshiOrderBook())

  let socket: Duplex | null = null
  let closed = false
  let sid: number | undefined
  let lastSeq = 0
  let resyncPending = false
  let fragments: Buffer[] = []
  let nextCmdId = 1

  const sendJson = (value: unknown): void => {
    if (socket && !closed && !socket.destroyed && socket.writable) {
      socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(value)), true))
    }
  }
  const send = (opcode: WsOpcode, payload: Buffer): void => {
    if (socket && !closed && !socket.destroyed && socket.writable) {
      socket.write(encodeWsFrame(opcode, payload, true))
    }
  }

  const requestSnapshots = (): void => {
    if (sid === undefined || resyncPending) return
    resyncPending = true
    sendJson({
      id: nextCmdId++,
      cmd: 'update_subscription',
      params: { sids: [sid], market_tickers: options.tickers, action: 'get_snapshot' },
    })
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

  const handleMessage = (raw: KalshiWsEnvelope, recvTs: string): void => {
    if (raw.type === 'subscribed' && raw.msg?.channel === 'orderbook_delta') {
      sid = raw.msg.sid ?? raw.sid
      return
    }
    if (raw.type === 'ok' && resyncPending) {
      resyncPending = false
      return
    }
    if (raw.type === 'error') {
      options.onError?.(new Error(`Kalshi WS error ${raw.msg?.code ?? ''}: ${raw.msg?.error ?? JSON.stringify(raw.msg)}`))
      return
    }
    if (raw.type !== 'orderbook_snapshot' && raw.type !== 'orderbook_delta') return

    if (typeof raw.seq === 'number') {
      if (lastSeq > 0 && raw.seq !== lastSeq + 1) {
        requestSnapshots()
      }
      lastSeq = Math.max(lastSeq, raw.seq)
    }

    const msg = raw.msg
    const ticker = msg?.market_ticker
    if (!msg || !ticker) return
    const book = books.get(ticker)
    if (!book) return

    if (raw.type === 'orderbook_snapshot') {
      book.applySnapshot(msg)
      if (typeof raw.seq === 'number') book.lastSeq = raw.seq
      resyncPending = false
    } else {
      if (!book.hasSnapshot || !msg.side || !msg.price_dollars || msg.delta_fp === undefined) return
      book.applyDelta({ side: msg.side, price_dollars: msg.price_dollars, delta_fp: msg.delta_fp, clock: msg.clock })
      if (typeof raw.seq === 'number') book.lastSeq = raw.seq
    }

    const top = book.topOfBook()
    if (!top) return
    options.onBook({
      ticker,
      top,
      recvTs,
      exchangeTsMs: msg.ts_ms,
      sendingTsMs: raw.sending_ts_ms,
      isSnapshot: raw.type === 'orderbook_snapshot',
    })
  }

  req.on('upgrade', (res, upgradedSocket, head) => {
    if (!verifyWsAccept(key, res.headers['sec-websocket-accept'])) {
      upgradedSocket.destroy()
      options.onError?.(new Error('Invalid Sec-WebSocket-Accept from Kalshi'))
      return
    }
    socket = upgradedSocket
    lastSeq = 0
    sid = undefined
    resyncPending = false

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
        if (frame.opcode === 0x2) return
        const recvTs = new Date().toISOString()
        try {
          handleMessage(JSON.parse(full.toString('utf8')) as KalshiWsEnvelope, recvTs)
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

    sendJson({
      id: nextCmdId++,
      cmd: 'subscribe',
      params: { channels: ['orderbook_delta'], market_tickers: options.tickers },
    })
    if (head.length > 0) decode(head)
    options.onOpen?.()
  })

  req.on('response', (res) => {
    options.onError?.(new Error(`Kalshi WebSocket upgrade rejected: HTTP ${res.statusCode}`))
    req.destroy()
  })
  req.on('timeout', () => {
    options.onError?.(new Error('Kalshi WebSocket handshake timed out'))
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
    requestSnapshots,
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
