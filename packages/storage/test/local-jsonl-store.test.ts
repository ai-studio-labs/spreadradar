import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ArbSignal } from '@spreadradar/domain'
import { LocalJsonlTickStore } from '../src/local-jsonl-store.js'
import { newStoredSignal } from '../src/types.js'
import type { TickRecord } from '../src/types.js'

let root: string
let store: LocalJsonlTickStore

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'spreadradar-store-'))
  store = new LocalJsonlTickStore(root)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function tick(overrides: Partial<TickRecord> = {}): TickRecord {
  return {
    type: 'tick',
    ts: '2026-11-29T15:30:00.000Z',
    eventKey: 'NFL-KC-LAR-2026-12-03',
    kalshi: { marketId: 'KXNFLGAME-26DEC03KCLAR-KC', bid: 0.53, ask: 0.54 },
    polymarket: { marketId: '0x6ab9...', bid: 0.53, ask: 0.54 },
    signal: null,
    ...overrides,
  }
}

function signal(signalId = 'sig_abc123'): ArbSignal {
  return {
    signalId,
    eventKey: 'NFL-KC-LAR-2026-12-03',
    detectedAt: '2026-11-29T15:30:00.000Z',
    direction: { cheapVenue: 'kalshi', expensiveVenue: 'polymarket', cheapYesAsk: 0.5, expensiveNoAsk: 0.46 },
    grossCost: 0.96,
    fees: 0.01,
    netCost: 0.97,
    grossEdgePct: 0.04,
    netEdgePct: 0.03,
    estContracts: 1030,
    pair: {
      eventKey: 'NFL-KC-LAR-2026-12-03',
      quotes: [
        {
          venue: 'kalshi',
          eventKey: 'NFL-KC-LAR-2026-12-03',
          marketId: 'KXNFLGAME-26DEC03KCLAR-KC',
          marketQuestion: 'Kansas City wins',
          outcome: 'YES',
          bidPrice: 0.49,
          askPrice: 0.5,
          closeTime: '2026-12-06T01:15:00Z',
          resolutionSource: 'Official NFL result',
          asOf: '2026-11-29T15:30:00.000Z',
        },
        {
          venue: 'polymarket',
          eventKey: 'NFL-KC-LAR-2026-12-03',
          marketId: '0x6ab9...',
          marketQuestion: 'Chiefs vs. Rams',
          outcome: 'YES',
          bidPrice: 0.53,
          askPrice: 0.54,
          closeTime: '2026-12-04T01:15:00Z',
          resolutionSource: 'Official NFL result',
          asOf: '2026-11-29T15:30:00.000Z',
        },
      ],
      resolutionAudit: { audited: true, auditor: 'test', auditedAt: '2026-11-29T00:00:00Z', notes: 'ok' },
      active: true,
    },
  }
}

describe('LocalJsonlTickStore.appendTicks', () => {
  it('writes ticks into the S3-mirror partition layout', async () => {
    await store.appendTicks([tick()])
    const file = path.join(root, 'ticks', 'date=2026-11-29', 'hour=15', 'part.jsonl')
    const content = await readFile(file, 'utf8')
    const parsed = JSON.parse(content.trim())
    expect(parsed.type).toBe('tick')
    expect(parsed.eventKey).toBe('NFL-KC-LAR-2026-12-03')
  })

  it('appends across batches and splits batches across hour partitions', async () => {
    await store.appendTicks([tick(), tick({ ts: '2026-11-29T16:05:00.000Z' })])
    await store.appendTicks([tick()])
    const hour15 = await readFile(path.join(root, 'ticks', 'date=2026-11-29', 'hour=15', 'part.jsonl'), 'utf8')
    const hour16 = await readFile(path.join(root, 'ticks', 'date=2026-11-29', 'hour=16', 'part.jsonl'), 'utf8')
    expect(hour15.trim().split('\n')).toHaveLength(2)
    expect(hour16.trim().split('\n')).toHaveLength(1)
  })

  it('is a no-op for an empty batch', async () => {
    await store.appendTicks([])
    await expect(readdir(path.join(root, 'ticks'))).rejects.toThrow()
  })
})

describe('LocalJsonlTickStore.writeSignal', () => {
  it('persists a signal once and dedupes repeats', async () => {
    const first = await store.writeSignal(newStoredSignal(signal()))
    const second = await store.writeSignal(newStoredSignal(signal()))
    expect(first).toBe(true)
    expect(second).toBe(false)

    const files = await readdir(path.join(root, 'signals'))
    expect(files).toEqual(['sig_abc123.json'])

    const stored = JSON.parse(await readFile(path.join(root, 'signals', 'sig_abc123.json'), 'utf8'))
    expect(stored.type).toBe('signal')
    expect(stored.signal.netEdgePct).toBe(0.03)
    expect(stored.dissemination.telegramFreeSentAt).toBeNull()
  })

  it('stores distinct signalIds side by side', async () => {
    expect(await store.writeSignal(newStoredSignal(signal('sig_aaa')))).toBe(true)
    expect(await store.writeSignal(newStoredSignal(signal('sig_bbb')))).toBe(true)
    expect(await store.hasSignal('sig_aaa')).toBe(true)
    expect(await store.hasSignal('sig_ccc')).toBe(false)
  })

  it('lists stored signals and merges dissemination updates', async () => {
    expect(await store.listSignals()).toEqual([])

    await store.writeSignal(newStoredSignal(signal('sig_aaa')))
    await store.writeSignal(newStoredSignal(signal('sig_bbb')))
    expect((await store.listSignals()).map((s) => s.signalId)).toEqual(['sig_aaa', 'sig_bbb'])

    await store.updateDissemination('sig_aaa', { telegramPaidSentAt: '2026-11-29T16:00:00Z' })
    const updated = (await store.listSignals()).find((s) => s.signalId === 'sig_aaa')
    expect(updated?.dissemination.telegramPaidSentAt).toBe('2026-11-29T16:00:00Z')
    expect(updated?.dissemination.telegramFreeSentAt).toBeNull()
    expect(updated?.signal.netEdgePct).toBe(0.03)
  })
})
