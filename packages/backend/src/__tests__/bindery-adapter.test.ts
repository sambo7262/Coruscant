import { describe, it, expect, vi, beforeEach } from 'vitest'
import axios from 'axios'
import { pollBindery, binderyOutageStatus, normalizeBinderyEvent } from '../adapters/bindery.js'
import { classifyArrEvent, extractArrTitle } from '../poll-manager.js'

vi.mock('axios')
const mockAxios = vi.mocked(axios)

const EMPTY_QUEUE = { totalRecords: 0, records: [] }
const httpError = (status: number, data: unknown) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } })

/** Route mocked GETs by URL; Error values reject. */
function mockApi(health: unknown, queue: unknown = EMPTY_QUEUE) {
  mockAxios.get = vi.fn().mockImplementation((url: string) => {
    const value = url.endsWith('/api/v1/system/health') ? health : url.endsWith('/api/queue') ? queue : new Error(`unexpected ${url}`)
    return value instanceof Error ? Promise.reject(value) : Promise.resolve({ status: 200, data: value })
  })
}
const check = (source: string, severity = 'error') => ({ source, severity, code: 'x', message: `${source} broke`, fix: '', link: '' })
const poll = () => pollBindery('http://nas:8787/', 'key')

describe('pollBindery', () => {
  beforeEach(() => vi.clearAllMocks())

  it('is online with no failing checks and sends the API key', async () => {
    mockApi({ checks: [], passing: 5, total: 5 })
    expect(await poll()).toMatchObject({ id: 'bindery', name: 'Bindery', status: 'online', configured: true })
    expect(mockAxios.get).toHaveBeenCalledWith('http://nas:8787/api/v1/system/health',
      expect.objectContaining({ headers: { 'X-Api-Key': 'key' } }))
  })

  it('maps failing checks to healthWarnings', async () => {
    mockApi({ checks: [check('indexer'), check('queue', 'warning')] })
    const result = await poll()
    expect(result.status).toBe('warning')
    expect(result.metrics?.healthWarnings).toEqual([
      { source: 'indexer', type: 'Error', message: 'indexer broke', wikiUrl: '' },
      { source: 'queue', type: 'Warning', message: 'queue broke', wikiUrl: '' },
    ])
  })

  it('is offline on a rejected API key', async () => {
    mockApi(httpError(401, { error: 'unauthorized' }))
    expect((await poll()).status).toBe('offline')
  })

  it('is online on Bindery older than v1.55 (JSON 404), offline on a foreign 404', async () => {
    mockApi(httpError(404, { error: 'not found' }))
    expect((await poll()).status).toBe('online')
    mockApi(httpError(404, '<html>'))
    expect((await poll()).status).toBe('offline')
  })

  it('is offline when the URL answers 200 but is not Bindery', async () => {
    mockApi('<html>')
    expect((await poll()).status).toBe('offline')
  })

  it('reports queue progress', async () => {
    mockApi({ checks: [] }, {
      totalRecords: 2,
      records: [{ title: 'A', status: 'importFailed' }, { title: 'Dune', status: 'downloading', size: 100, sizeleft: 25 }],
    })
    expect((await poll()).metrics).toMatchObject({
      queue: 2, downloading: true, activeDownloads: 1, activeTitle: 'Dune', downloadProgress: 75,
    })
  })

  it('stays online when only the queue fails', async () => {
    mockApi({ checks: [] }, new Error('timeout'))
    expect(await poll()).toMatchObject({ status: 'online', metrics: { queue: 0, downloading: false } })
  })

  it('only indexer and download client warnings hold an outage open', async () => {
    mockApi({ checks: [check('queue', 'warning')] })
    expect(binderyOutageStatus(await poll())).toBe('online')
    mockApi({ checks: [check('downloadClient')] })
    expect(binderyOutageStatus(await poll())).toBe('warning')
    mockApi(new Error('ECONNREFUSED'))
    expect(binderyOutageStatus(await poll())).toBe('offline')
  })
})

describe('normalizeBinderyEvent', () => {
  it.each([
    ['grabbed', 'grab'],
    ['bookImported', 'download_complete'],
    ['upgrade', 'download_complete'],
    ['health', 'health_issue'],
    ['downloadFailed', 'unknown'],
    ['test', 'unknown'],
  ])('%s classifies as %s', (raw, category) => {
    expect(classifyArrEvent(normalizeBinderyEvent({ eventType: raw }).eventType as string)).toBe(category)
  })

  it('titles a grab with the subject, not the event name', () => {
    const body = normalizeBinderyEvent({
      eventType: 'grabbed', title: 'Release Grabbed', message: 'Dune · Frank Herbert', author: 'Frank Herbert',
    })
    expect(extractArrTitle(body)).toBe('Dune · Frank Herbert')
  })
})
