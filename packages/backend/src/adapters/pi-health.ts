import axios from 'axios'
import type { PiHealthStatus } from '@coruscant/shared'
const TIMEOUT_MS = 10_000

export const PI_HEALTH_WINDOW_MS = 30 * 60 * 1000

type RawSeverity = 'normal' | 'warning' | 'critical'

let previousSeverity: string | undefined
let severityWindow: Array<{ at: number; severity: RawSeverity }> = []

/** Clear the rolling severity window (used on reconfigure and in tests). */
export function resetPiHealthWindow(): void {
  severityWindow = []
  previousSeverity = undefined
}

/**
 * Debounced severity over a time window: critical if >=50% of polls were critical,
 * else warning if >=50% were warning-or-worse, else normal.
 */
export function computeWindowedSeverity(
  window: Array<{ at: number; severity: RawSeverity }>,
  now: number,
): RawSeverity {
  const recent = window.filter(e => e.at > now - PI_HEALTH_WINDOW_MS)
  if (recent.length === 0) return 'normal'
  const critical = recent.filter(e => e.severity === 'critical').length
  const warning = recent.filter(e => e.severity === 'warning').length
  if (critical / recent.length >= 0.5) return 'critical'
  if ((critical + warning) / recent.length >= 0.5) return 'warning'
  return 'normal'
}

/**
 * Derive severity from raw Pi health data.
 * Exported for unit testing. Returns the RAW per-poll value; debouncing
 * over a 30-minute window happens in pollPiHealth.
 *
 * Rules (per D-04/D-05/D-06):
 * - under-voltage or currently-throttled in throttled_flags = critical
 * - arm-freq-capped in throttled_flags = warning
 * - mem_used_mb / mem_total_mb > 0.9 = warning
 * - wifi_rssi_dbm < -70 (and not 0) = warning
 * - Raw temperature does NOT affect severity (D-04/D-08)
 */
export function deriveSeverity(data: Record<string, unknown>): 'normal' | 'warning' | 'critical' {
  // Check throttle flags for critical conditions
  const flags = Array.isArray(data.throttled_flags) ? data.throttled_flags : []
  for (const flag of flags) {
    if (typeof flag === 'string') {
      if (flag === 'under-voltage' || flag === 'currently-throttled') {
        return 'critical'
      }
    }
  }

  // Check throttle flags for warning conditions
  for (const flag of flags) {
    if (typeof flag === 'string' && flag === 'arm-freq-capped') {
      return 'warning'
    }
  }

  // Check memory usage > 90%
  const memUsed = typeof data.mem_used_mb === 'number' ? data.mem_used_mb : 0
  const memTotal = typeof data.mem_total_mb === 'number' ? data.mem_total_mb : 1
  if (memTotal > 0 && (memUsed / memTotal) > 0.9) {
    return 'warning'
  }

  // Check WiFi signal strength < -70 dBm (ignore 0 which means no WiFi data)
  const rssi = typeof data.wifi_rssi_dbm === 'number' ? data.wifi_rssi_dbm : 0
  if (rssi !== 0 && rssi < -70) {
    return 'warning'
  }

  return 'normal'
}

/**
 * Poll Pi health Flask endpoint and return typed PiHealthStatus.
 * Never throws — returns stale severity on error (per D-09/D-10).
 */
export async function pollPiHealth(baseUrl: string, now: number = Date.now()): Promise<PiHealthStatus> {
  const lastPollAt = new Date(now).toISOString()

  try {
    const response = await axios.get(`${baseUrl}/health`, { timeout: TIMEOUT_MS })
    const data = response.data as Record<string, unknown>

    const rawSeverity = deriveSeverity(data)
    severityWindow.push({ at: now, severity: rawSeverity })
    severityWindow = severityWindow.filter(e => e.at > now - PI_HEALTH_WINDOW_MS)
    const severity = computeWindowedSeverity(severityWindow, now)

    if (previousSeverity === 'stale') {
      console.log(JSON.stringify({ level: 'info', msg: 'pi_health_stale_recovered', severity, previousSeverity, lastPollAt }))
    } else if (previousSeverity !== undefined && previousSeverity !== severity) {
      console.log(JSON.stringify({ level: 'info', msg: 'pi_health_severity_changed', severity, previousSeverity, rawSeverity, lastPollAt }))
    }
    previousSeverity = severity

    return {
      cpuTempC: typeof data.cpu_temp_c === 'number' ? data.cpu_temp_c : undefined,
      cpuPercent: typeof data.cpu_percent === 'number' ? data.cpu_percent : undefined,
      throttled: typeof data.throttled === 'boolean' ? data.throttled : undefined,
      throttledFlags: Array.isArray(data.throttled_flags) ? data.throttled_flags as string[] : undefined,
      memUsedMb: typeof data.mem_used_mb === 'number' ? data.mem_used_mb : undefined,
      memTotalMb: typeof data.mem_total_mb === 'number' ? data.mem_total_mb : undefined,
      wifiRssiDbm: typeof data.wifi_rssi_dbm === 'number' ? data.wifi_rssi_dbm : undefined,
      wifiLinkQuality: typeof data.wifi_link_quality === 'string' ? data.wifi_link_quality : undefined,
      nasLatencyMs: typeof data.nas_latency_ms === 'number' ? data.nas_latency_ms : undefined,
      sdFreeGb: typeof data.sd_free_gb === 'number' ? data.sd_free_gb : undefined,
      uptimeHours: typeof data.uptime_hours === 'number' ? data.uptime_hours : undefined,
      displayOn: typeof data.display_on === 'boolean' ? data.display_on : undefined,
      severity,
      rawSeverity,
      lastPollAt,
    }
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : 'unknown error'
    const code = axios.isAxiosError(err) ? err.code : undefined

    if (previousSeverity !== 'stale') {
      console.log(JSON.stringify({ level: 'warn', msg: 'pi_health_stale_entered', reason, code, baseUrl, lastPollAt }))
    }
    previousSeverity = 'stale'

    return {
      severity: 'stale',
      staleReason: reason,
      lastPollAt,
    }
  }
}
