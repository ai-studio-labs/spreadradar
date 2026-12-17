import { generateKeyPairSync, verify as cryptoVerify, constants } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { buildKalshiWsAuthHeaders, KalshiOrderBook, KALSHI_WS_PATH } from '../src/ws.js'

describe('buildKalshiWsAuthHeaders', () => {
  it('signs `${timestampMs}GET/trade-api/ws/v2` with Ed25519', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const ts = 1_797_528_610_000
    const headers = buildKalshiWsAuthHeaders(KALSHI_WS_PATH, { keyId: 'key-1', privateKeyPem: pem }, ts)

    expect(headers['KALSHI-ACCESS-KEY']).toBe('key-1')
    expect(headers['KALSHI-ACCESS-TIMESTAMP']).toBe(String(ts))
    const ok = cryptoVerify(
      null,
      Buffer.from(`${ts}GET${KALSHI_WS_PATH}`),
      publicKey,
      Buffer.from(headers['KALSHI-ACCESS-SIGNATURE']!, 'base64'),
    )
    expect(ok).toBe(true)
  })

  it('signs with RSA-PSS-SHA256 for RSA keys', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const ts = 1_797_528_610_000
    const headers = buildKalshiWsAuthHeaders(KALSHI_WS_PATH, { keyId: 'key-rsa', privateKeyPem: pem }, ts)

    const ok = cryptoVerify(
      'sha256',
      Buffer.from(`${ts}GET${KALSHI_WS_PATH}`),
      { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
      Buffer.from(headers['KALSHI-ACCESS-SIGNATURE']!, 'base64'),
    )
    expect(ok).toBe(true)
  })
})

describe('KalshiOrderBook', () => {
  it('derives YES top-of-book from YES bids and inverted NO bids with 4-decimal precision', () => {
    const book = new KalshiOrderBook()
    expect(book.topOfBook()).toBeUndefined()

    book.applySnapshot({
      yes_dollars_fp: [
        ['0.8100', '100.00'],
        ['0.8000', '250.50'],
        ['0.0100', '3841105.78'],
      ],
      no_dollars_fp: [
        ['0.1700', '300.00'],
        ['0.1800', '500.00'],
      ],
      clock: 100,
    })

    expect(book.topOfBook()).toEqual({
      yesBid: 0.81,
      yesBidSize: 100,
      yesAsk: 0.82,
      yesAskSize: 500,
    })
  })

  it('applies positive and negative deltas, removing depleted levels without float-key drift', () => {
    const book = new KalshiOrderBook()
    book.applySnapshot({
      yes_dollars_fp: [['0.8100', '100.00']],
      no_dollars_fp: [['0.1700', '300.00']],
    })

    book.applyDelta({ side: 'yes', price_dollars: '0.8100', delta_fp: '-100.00' })
    expect(book.topOfBook()).toBeUndefined()

    book.applyDelta({ side: 'yes', price_dollars: '0.8000', delta_fp: '25.25' })
    book.applyDelta({ side: 'no', price_dollars: '0.1700', delta_fp: '-50.00' })
    book.applyDelta({ side: 'no', price_dollars: '0.1600', delta_fp: '75.00' })

    expect(book.topOfBook()).toEqual({
      yesBid: 0.8,
      yesBidSize: 25.25,
      yesAsk: 0.83,
      yesAskSize: 250,
    })
  })

  it('suppresses transient crossed/locked books between deltas', () => {
    const book = new KalshiOrderBook()
    book.applySnapshot({
      yes_dollars_fp: [['0.8100', '100.00']],
      no_dollars_fp: [['0.1700', '300.00']],
    })
    book.applyDelta({ side: 'yes', price_dollars: '0.8300', delta_fp: '10.00' })
    expect(book.topOfBook()).toBeUndefined()
  })

  it('replaces state wholesale when a recovery snapshot arrives', () => {
    const book = new KalshiOrderBook()
    book.applySnapshot({
      yes_dollars_fp: [['0.8100', '100.00']],
      no_dollars_fp: [['0.1700', '300.00']],
    })
    book.applySnapshot({
      yes_dollars_fp: [['0.5000', '10.00']],
      no_dollars_fp: [['0.4900', '20.00']],
    })
    expect(book.topOfBook()).toEqual({ yesBid: 0.5, yesBidSize: 10, yesAsk: 0.51, yesAskSize: 20 })
  })
})
