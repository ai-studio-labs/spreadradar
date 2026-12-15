import { sign as cryptoSign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { buildPmUsAuthHeaders, parsePmUsPrivateKey, pmUsCredentialsFromEnv } from '../src/auth.js'

// RFC 8032 Section 7.1 Test Vector 1 (empty message).
const RFC8032_SEED_HEX = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'
const RFC8032_PUB_HEX = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'
const RFC8032_SIG_HEX =
  'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b'

describe('Polymarket US Ed25519 auth', () => {
  it('parses a 32-byte base64 seed and matches the RFC 8032 signature vector', () => {
    const seedB64 = Buffer.from(RFC8032_SEED_HEX, 'hex').toString('base64')
    const key = parsePmUsPrivateKey(seedB64)
    expect(key.asymmetricKeyType).toBe('ed25519')
    expect(cryptoSign(null, Buffer.alloc(0), key).toString('hex')).toBe(RFC8032_SIG_HEX)
  })

  it('accepts the 64-byte NaCl layout (seed + public key) returned by the PM US portal', () => {
    const combined = Buffer.concat([Buffer.from(RFC8032_SEED_HEX, 'hex'), Buffer.from(RFC8032_PUB_HEX, 'hex')])
    const key = parsePmUsPrivateKey(combined.toString('base64'))
    expect(cryptoSign(null, Buffer.alloc(0), key).toString('hex')).toBe(RFC8032_SIG_HEX)
  })

  it('builds X-PM-* headers signing `${timestampMs}${METHOD}${path}`', () => {
    const combined = Buffer.concat([Buffer.from(RFC8032_SEED_HEX, 'hex'), Buffer.from(RFC8032_PUB_HEX, 'hex')])
    const creds = { keyId: '4b402442-3b54-4ed8-a93e-ec04ce2199ba', secretKey: combined.toString('base64') }
    const headers = buildPmUsAuthHeaders('get', '/v1/ws/markets', creds, 1798761600123)
    const expected = cryptoSign(null, Buffer.from('1798761600123GET/v1/ws/markets'), keyFromSeed()).toString('base64')

    expect(headers['X-PM-Access-Key']).toBe(creds.keyId)
    expect(headers['X-PM-Timestamp']).toBe('1798761600123')
    expect(headers['X-PM-Signature']).toBe(expected)
  })

  it('rejects malformed keys and partial environment credentials', () => {
    expect(() => parsePmUsPrivateKey('c2hvcnQ=')).toThrow(/32 or 64 bytes/)
    expect(() => pmUsCredentialsFromEnv({ POLYMARKET_US_KEY_ID: 'only-id' })).toThrow(/Both POLYMARKET_US_KEY_ID/)
    expect(pmUsCredentialsFromEnv({})).toBeUndefined()
  })
})

function keyFromSeed() {
  return parsePmUsPrivateKey(Buffer.from(RFC8032_SEED_HEX, 'hex').toString('base64'))
}
