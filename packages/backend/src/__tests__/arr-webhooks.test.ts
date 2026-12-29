import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'

// Mock pollManager to capture handleArrEvent calls.
// Also export classifyArrEvent and extractArrTitle so the route module can import them.
vi.mock('../poll-manager.js', () => {
  const handleArrEvent = vi.fn()
  const pollManager = { handleArrEvent }
  // Minimal implementations matching the real functions — routes only call these, don't assert on return values
  const classifyArrEvent = (raw: string): string => {
    const map: Record<string, string> = {
      Grab: 'grab',
      Download: 'download_complete',
      Health: 'health_issue',
      HealthRestored: 'health_restored',
      ApplicationUpdate: 'update_available',
    }
    return map[raw] ?? 'unknown'
  }
  const extractArrTitle = (body: Record<string, unknown>): string | undefined => {
    const movie = body.movie as Record<string, unknown> | undefined
    const series = body.series as Record<string, unknown> | undefined
    return (movie?.title as string) ?? (series?.title as string) ?? undefined
  }
  return { pollManager, classifyArrEvent, extractArrTitle }
})

describe('arrWebhookRoutes', () => {
  let app: FastifyInstance

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.resetModules()

    app = Fastify({ logger: false })
    const { arrWebhookRoutes } = await import('../routes/arr-webhooks.js')
    await app.register(arrWebhookRoutes)
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
  })

  it('POST /api/webhooks/radarr with Grab payload returns 200 and calls handleArrEvent', async () => {
    const { pollManager } = await import('../poll-manager.js')

    const payload = { eventType: 'Grab', movie: { title: 'The Dark Knight' } }

    const response = await app.inject({
      method: 'POST',
      url: '/api/webhooks/radarr',
      payload,
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.success).toBe(true)
    expect(pollManager.handleArrEvent).toHaveBeenCalledOnce()
    expect(pollManager.handleArrEvent).toHaveBeenCalledWith('radarr', payload)
  })

  it('POST /api/webhooks/sonarr with Download payload returns 200 and calls handleArrEvent', async () => {
    const { pollManager } = await import('../poll-manager.js')

    const payload = { eventType: 'Download', series: { title: 'Severance' }, episodes: [{ episodeNumber: 8, seasonNumber: 2 }] }

    const response = await app.inject({
      method: 'POST',
      url: '/api/webhooks/sonarr',
      payload,
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.success).toBe(true)
    expect(pollManager.handleArrEvent).toHaveBeenCalledOnce()
    expect(pollManager.handleArrEvent).toHaveBeenCalledWith('sonarr', payload)
  })

  it('POST /api/webhooks/prowlarr with Health payload returns 200', async () => {
    const { pollManager } = await import('../poll-manager.js')

    const payload = { eventType: 'Health', message: 'Indexer NZBGeek is unavailable', type: 'IndexerStatusCheck' }

    const response = await app.inject({
      method: 'POST',
      url: '/api/webhooks/prowlarr',
      payload,
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.success).toBe(true)
    expect(pollManager.handleArrEvent).toHaveBeenCalledOnce()
    expect(pollManager.handleArrEvent).toHaveBeenCalledWith('prowlarr', payload)
  })

  it('indexer HealthRestored from radarr is remapped to prowlarr', async () => {
    const { pollManager } = await import('../poll-manager.js')
    const payload = { eventType: 'HealthRestored', type: 'IndexerStatusCheck', message: 'Indexers available' }
    const response = await app.inject({ method: 'POST', url: '/api/webhooks/radarr', payload })
    expect(response.statusCode).toBe(200)
    expect(pollManager.handleArrEvent).toHaveBeenCalledWith('prowlarr', payload)
  })

  it('non-indexer HealthRestored stays on radarr', async () => {
    const { pollManager } = await import('../poll-manager.js')
    const payload = { eventType: 'HealthRestored', type: 'ApplicationCheck', message: 'Allowed hosts ok' }
    const response = await app.inject({ method: 'POST', url: '/api/webhooks/radarr', payload })
    expect(response.statusCode).toBe(200)
    expect(pollManager.handleArrEvent).toHaveBeenCalledWith('radarr', payload)
  })

  it('POST /api/webhooks/radarr with empty body returns 200 with note: empty payload and does NOT call handleArrEvent', async () => {
    const { pollManager } = await import('../poll-manager.js')

    const response = await app.inject({
      method: 'POST',
      url: '/api/webhooks/radarr',
      payload: {},
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.success).toBe(true)
    expect(body.note).toBe('empty payload')
    expect(pollManager.handleArrEvent).not.toHaveBeenCalled()
  })

  it('POST /api/webhooks/radarr with unknown eventType Rename returns 200 and calls handleArrEvent', async () => {
    const { pollManager } = await import('../poll-manager.js')

    const payload = { eventType: 'Rename', movie: { title: 'Inception' } }

    const response = await app.inject({
      method: 'POST',
      url: '/api/webhooks/radarr',
      payload,
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.success).toBe(true)
    expect(pollManager.handleArrEvent).toHaveBeenCalledOnce()
    expect(pollManager.handleArrEvent).toHaveBeenCalledWith('radarr', payload)
  })

  it('translates Bindery event types before forwarding', async () => {
    const { pollManager } = await import('../poll-manager.js')
    await app.inject({
      method: 'POST',
      url: '/api/webhooks/bindery',
      payload: { eventType: 'bookImported', title: 'Book Imported', message: 'Dune (ebook)' },
    })
    expect(pollManager.handleArrEvent).toHaveBeenCalledWith(
      'bindery', expect.objectContaining({ eventType: 'Download', message: 'Dune (ebook)' }))
  })

  it('attributes a Bindery indexer failure to prowlarr, but not a download client failure', async () => {
    const { pollManager } = await import('../poll-manager.js')
    await app.inject({
      method: 'POST',
      url: '/api/webhooks/bindery',
      payload: { eventType: 'health', title: 'Indexer Unhealthy: NZBgeek', indexerId: 1, indexerName: 'NZBgeek', message: 'connection refused' },
    })
    expect(pollManager.handleArrEvent).toHaveBeenLastCalledWith(
      'prowlarr', expect.objectContaining({ eventType: 'Health', message: 'Indexer Unhealthy: NZBgeek — connection refused' }))
    await app.inject({
      method: 'POST',
      url: '/api/webhooks/bindery',
      payload: { eventType: 'health', title: 'Download Client Unhealthy', clientId: 2, message: 'timeout' },
    })
    expect(pollManager.handleArrEvent).toHaveBeenLastCalledWith(
      'bindery', expect.objectContaining({ eventType: 'Health' }))
  })

  it('All 7 service endpoints are registered and return 200', async () => {
    const services = ['radarr', 'sonarr', 'lidarr', 'bazarr', 'prowlarr', 'bindery', 'sabnzbd']

    for (const service of services) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/webhooks/${service}`,
        payload: { eventType: 'Test' },
      })
      expect(response.statusCode, `Expected 200 for /api/webhooks/${service}`).toBe(200)
    }
  })
})

describe('classifyArrEvent and extractArrTitle', () => {
  let classifyArrEvent: (raw: string) => string
  let extractArrTitle: (body: Record<string, unknown>) => string | undefined
  let SABNZBD_BURST_MS: number
  let SABNZBD_INTERVAL_MS: number

  beforeAll(async () => {
    const actual = await vi.importActual('../poll-manager.js') as Record<string, unknown>
    classifyArrEvent = actual.classifyArrEvent as (raw: string) => string
    extractArrTitle = actual.extractArrTitle as (body: Record<string, unknown>) => string | undefined
    SABNZBD_BURST_MS = actual.SABNZBD_BURST_MS as number
    SABNZBD_INTERVAL_MS = actual.SABNZBD_INTERVAL_MS as number
  })

  it('classifyArrEvent Grab returns grab', () => {
    expect(classifyArrEvent('Grab')).toBe('grab')
  })

  it('classifyArrEvent Download returns download_complete', () => {
    expect(classifyArrEvent('Download')).toBe('download_complete')
  })

  it('classifyArrEvent Health returns health_issue', () => {
    expect(classifyArrEvent('Health')).toBe('health_issue')
  })

  it('classifyArrEvent ApplicationUpdate returns update_available', () => {
    expect(classifyArrEvent('ApplicationUpdate')).toBe('update_available')
  })

  it('classifyArrEvent Rename returns unknown', () => {
    expect(classifyArrEvent('Rename')).toBe('unknown')
  })

  it('classifyArrEvent Test returns unknown', () => {
    expect(classifyArrEvent('Test')).toBe('unknown')
  })

  it('extractArrTitle returns movie title', () => {
    expect(extractArrTitle({ movie: { title: 'The Dark Knight' } })).toBe('The Dark Knight')
  })

  it('extractArrTitle returns series title', () => {
    expect(extractArrTitle({ series: { title: 'Severance' } })).toBe('Severance')
  })

  it('extractArrTitle returns artist name', () => {
    expect(extractArrTitle({ artist: { name: 'Radiohead' } })).toBe('Radiohead')
  })

  it('extractArrTitle returns author authorName', () => {
    expect(extractArrTitle({ author: { authorName: 'Andy Weir' } })).toBe('Andy Weir')
  })

  it('extractArrTitle returns message for Prowlarr health events', () => {
    expect(extractArrTitle({ message: 'Indexer NZBGeek is unavailable' })).toBe('Indexer NZBGeek is unavailable')
  })

  it('extractArrTitle returns undefined for empty body', () => {
    expect(extractArrTitle({})).toBeUndefined()
  })

  it('SABNZBD_BURST_MS equals 1000', () => {
    expect(SABNZBD_BURST_MS).toBe(1000)
  })

  it('SABNZBD_INTERVAL_MS equals 10000', () => {
    expect(SABNZBD_INTERVAL_MS).toBe(10000)
  })
})
