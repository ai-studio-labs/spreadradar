import { describe, expect, it, vi } from 'vitest'
import type { PmUsEvent } from '@spreadradar/polymarket-us-client'
import {
  checkPmUsNonSports,
  classifyNonSportsTopics,
  extractNonSportsCandidates,
  isSportsEvent,
} from '../src/nonsports-core.js'

const SPORTS_EVENT: PmUsEvent = {
  id: '1',
  slug: 'nfl-chi-buf-2026-12-19',
  title: 'CHI Bears vs. BUF Bills',
  category: 'sports',
  active: true,
  closed: false,
  markets: [{ slug: 'aec-nfl-chi-buf-2026-12-19', sportsMarketType: 'football_team_full_game_winner' }],
}

describe('PM US non-sports watcher', () => {
  it('filters out sports events (including aec- slugs missing category) and closed events', () => {
    const events: PmUsEvent[] = [
      SPORTS_EVENT,
      { id: '2', slug: 'aec-nba-lal-den-2026-12-19', title: 'Lakers vs Nuggets', active: true },
      {
        id: '3',
        slug: 'fed-decision-january-2027',
        title: 'Fed decision in January 2027?',
        active: true,
        closed: false,
        volume: '1500000',
        markets: [{ slug: 'fed-jan-2027-no-change' }, { slug: 'fed-jan-2027-hike-25' }],
      },
      { id: '4', slug: 'cpi-december-2026', title: 'December CPI above 3.0%?', active: true, closed: false },
      { id: '5', slug: 'old-election', title: '2024 Winner', active: true, closed: true },
      { id: '6', slug: 'btc-100k', title: 'Bitcoin above $100k?', active: false, closed: false },
    ]
    const report = extractNonSportsCandidates(events, '2026-12-19T20:00:00Z')
    expect(report.totalEventsScanned).toBe(6)
    expect(report.sportsEvents).toBe(2)
    expect(report.inactiveNonSportsEvents).toBe(1)
    expect(report.activeCount).toBe(2)
    expect(report.candidates.map((c) => c.slug)).toEqual(['fed-decision-january-2027', 'cpi-december-2026'])
    expect(report.candidates[0]).toMatchObject({
      topics: ['fed_rates'],
      marketSlugs: ['fed-jan-2027-no-change', 'fed-jan-2027-hike-25'],
    })
    expect(report.candidates[1]!.topics).toEqual(['inflation_jobs'])
  })

  it('classifies macro, politics, crypto, and weather topics and rejects sports helpers', () => {
    expect(classifyNonSportsTopics({ id: '1', slug: 'presidential-election-2028', title: '2028 Presidential Election' })).toEqual(['politics'])
    expect(classifyNonSportsTopics({ id: '2', slug: 'eth-above-5k', title: 'Ethereum above $5,000?' })).toEqual(['crypto'])
    expect(isSportsEvent({ id: '3', slug: 'weather-nyc-snow', title: 'NYC snow' })).toBe(false)
  })

  it('checkPmUsNonSports sweeps search queries in batches, dedupes, and writes the report', async () => {
    const client = {
      searchEvents: vi.fn(async (q: string) =>
        q === 'fed'
          ? [
              SPORTS_EVENT,
              { id: '9', slug: 'fomc-march-2027', title: 'FOMC March 2027', active: true },
            ]
          : [{ id: '9', slug: 'fomc-march-2027', title: 'FOMC March 2027', active: true }],
      ),
    }
    const store = { writeJson: vi.fn(async () => {}) }
    const report = await checkPmUsNonSports(client, store, ['fed', 'fomc', 'cpi', 'ipo', 'nato'])
    expect(client.searchEvents).toHaveBeenCalledTimes(5)
    expect(report.totalEventsScanned).toBe(2)
    expect(report.activeCount).toBe(1)
    expect(store.writeJson).toHaveBeenCalledWith('nonsports/pm-us-latest.json', report)
  })
})
