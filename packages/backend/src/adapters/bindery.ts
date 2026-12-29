import axios from 'axios'
import type { ServiceStatus } from '@coruscant/shared'

const TIMEOUT_MS = 5_000

interface BinderyHealthCheck {
  source?: string
  severity?: string
  message?: string
}

interface BinderyQueueRecord {
  title?: string
  status?: string
  size?: number
  sizeleft?: number
}

/**
 * Fetch Bindery's list of failing health checks.
 *
 * Uses /api/v1/system/health, NOT /api/v1/health: the latter is a static liveness
 * probe that needs no API key, so a wrong key would still look healthy.
 *
 * /system/health arrived in Bindery v1.55.0. Older versions answer 404 only after
 * accepting the key (a bad key gets 401), so 404 means "reachable, no details".
 */
export async function fetchBinderyChecks(baseUrl: string, apiKey: string): Promise<BinderyHealthCheck[]> {
  try {
    const res = await axios.get(`${baseUrl.replace(/\/+$/, '')}/api/v1/system/health`, {
      headers: { 'X-Api-Key': apiKey },
      timeout: TIMEOUT_MS,
    })
    if (!Array.isArray(res.data?.checks)) {
      throw new Error('Unexpected response — is this a Bindery URL?')
    }
    return res.data.checks
  } catch (err) {
    const response = (err as { response?: { status?: number; data?: { error?: unknown } } }).response
    // Bindery's own 404s are JSON with an `error` string; any other 404 is a wrong URL
    if (response?.status === 404 && typeof response.data?.error === 'string') return []
    throw err
  }
}

/**
 * Poll Bindery (ebook/audiobook manager). Emits the same metrics shape as pollArr
 * so the media stack tile and detail page need no special handling.
 *
 * Status mapping: unreachable or bad key → offline; failing checks → warning; else online.
 * Queue failure is non-fatal, as in pollArr.
 */
export async function pollBindery(baseUrl: string, apiKey: string): Promise<ServiceStatus> {
  const base = {
    id: 'bindery',
    name: 'Bindery',
    tier: 'status' as const,
    configured: true,
    lastPollAt: new Date().toISOString(),
  }

  const [healthResult, queueResult] = await Promise.allSettled([
    fetchBinderyChecks(baseUrl, apiKey),
    // Arr-compatible queue lives outside /api/v1
    axios.get(`${baseUrl.replace(/\/+$/, '')}/api/queue`, {
      headers: { 'X-Api-Key': apiKey },
      timeout: TIMEOUT_MS,
    }),
  ])

  if (healthResult.status === 'rejected') {
    const reason = healthResult.reason instanceof Error
      ? healthResult.reason.message
      : String(healthResult.reason)
    return { ...base, status: 'offline', metrics: { error: reason } }
  }

  const queueData = queueResult.status === 'fulfilled'
    ? queueResult.value.data as { totalRecords?: number; records?: BinderyQueueRecord[] } | undefined
    : undefined
  const active = (queueData?.records ?? []).filter((r) => r.status === 'downloading')
  const first = active[0]
  const size = first?.size ?? 0

  const metrics: Record<string, unknown> = {
    queue: queueData?.totalRecords ?? 0,
    downloading: active.length > 0,
    activeDownloads: active.length,
    activeTitle: first?.title ?? '',
    downloadQuality: '',
    downloadProgress: size > 0 && typeof first?.sizeleft === 'number'
      ? Math.round((1 - first.sizeleft / size) * 100)
      : 0,
    timeLeft: '',
  }

  const checks = healthResult.value
  if (checks.length === 0) return { ...base, status: 'online', metrics }

  metrics.healthWarnings = checks.map((c) => ({
    source: c.source ?? '',
    type: c.severity === 'error' ? 'Error' : 'Warning',
    message: c.message ?? '',
    wikiUrl: '',
  }))
  return { ...base, status: 'warning', metrics }
}

/**
 * Status to feed outage reconciliation. Bindery never sends a "health restored"
 * webhook, so polling is the only thing that can clear a Bindery outage. Its health
 * webhooks cover only indexers and download clients; unrelated standing warnings
 * (failed downloads, stale backups) must not keep an outage alive forever.
 */
export function binderyOutageStatus(result: ServiceStatus): ServiceStatus['status'] {
  if (result.status !== 'warning') return result.status
  const warnings = (result.metrics as { healthWarnings?: Array<{ source: string }> } | undefined)?.healthWarnings ?? []
  return warnings.some((w) => w.source === 'indexer' || w.source === 'downloadClient') ? 'warning' : 'online'
}

const EVENT_TYPES: Record<string, string> = {
  grabbed: 'Grab',
  bookImported: 'Download',
  upgrade: 'Download',
  health: 'Health',
}

/**
 * Translate a Bindery webhook body into the arr shape the webhook pipeline expects.
 * Event types without an arr equivalent (test, downloadFailed, bookAnnounced,
 * requestCreated) pass through and classify as 'unknown', as for other arr apps.
 *
 * Bindery puts the subject ("Title · Author") in `message` and what happened in
 * `title`, so health messages are prefixed with `title` to name the culprit.
 */
export function normalizeBinderyEvent(body: Record<string, unknown>): Record<string, unknown> {
  const raw = typeof body.eventType === 'string' ? body.eventType : ''
  const eventType = EVENT_TYPES[raw]
  if (!eventType) return body
  if (eventType !== 'Health') return { ...body, eventType }

  const isIndexer = 'indexerId' in body || 'indexerName' in body
  return {
    ...body,
    eventType,
    // Lets the shared indexer-health remap attribute this to Prowlarr
    type: isIndexer ? 'IndexerStatusCheck' : 'DownloadClientCheck',
    message: [body.title, body.message].filter((p) => typeof p === 'string' && p !== '').join(' — '),
  }
}
