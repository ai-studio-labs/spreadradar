import { createPrivateKey, sign as cryptoSign, type KeyObject } from 'node:crypto'

export interface PolymarketUsCredentials {
  keyId: string
  /** Base64-encoded 32-byte Ed25519 seed or 64-byte (seed + public key), or a PKCS8 PEM string. */
  secretKey: string
}

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

export function parsePmUsPrivateKey(secretKey: string): KeyObject {
  const trimmed = secretKey.trim()
  if (trimmed.startsWith('-----BEGIN')) return createPrivateKey(trimmed)
  const decoded = Buffer.from(trimmed, 'base64')
  if (decoded.length !== 32 && decoded.length !== 64) {
    throw new Error(`Polymarket US secret key must decode to 32 or 64 bytes, got ${decoded.length}`)
  }
  const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, decoded.subarray(0, 32)])
  return createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
}

export function buildPmUsAuthHeaders(
  method: string,
  path: string,
  creds: PolymarketUsCredentials,
  timestampMs: number = Date.now(),
  privateKey?: KeyObject,
): Record<string, string> {
  const key = privateKey ?? parsePmUsPrivateKey(creds.secretKey)
  const timestamp = String(timestampMs)
  const message = Buffer.from(`${timestamp}${method.toUpperCase()}${path}`)
  return {
    'X-PM-Access-Key': creds.keyId,
    'X-PM-Timestamp': timestamp,
    'X-PM-Signature': cryptoSign(null, message, key).toString('base64'),
  }
}

export function pmUsCredentialsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): PolymarketUsCredentials | undefined {
  const keyId = env.POLYMARKET_US_KEY_ID?.trim()
  const secretKey = env.POLYMARKET_US_SECRET_KEY?.trim()
  if (!keyId && !secretKey) return undefined
  if (!keyId || !secretKey) {
    throw new Error('Both POLYMARKET_US_KEY_ID and POLYMARKET_US_SECRET_KEY must be set when using PM US auth')
  }
  return { keyId, secretKey }
}
