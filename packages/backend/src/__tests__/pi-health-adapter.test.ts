import { describe, it, expect, vi, beforeEach } from 'vitest'
import axios from 'axios'

vi.mock('axios')

const mockAxios = vi.mocked(axios)

const HEALTHY_RESPONSE = {
  data: {
    cpu_temp_c: 52.1,
    cpu_percent: 15.3,
    throttled: false,
    throttled_flags: [],
    mem_used_mb: 410,
    mem_total_mb: 856,
    wifi_rssi_dbm: -45,
    wifi_link_quality: '70/70',
    nas_latency_ms: 2.1,
    sd_free_gb: 12.5,
    uptime_hours: 168.5,
    display_on: true,
  },
}

import { resetPiHealthWindow, pollPiHealth as pollWin, computeWindowedSeverity, PI_HEALTH_WINDOW_MS } from '../adapters/pi-health.js'

describe('pollPiHealth', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetPiHealthWindow()
  })

  it('Test 1: returns full PiHealthStatus with all 12 fields mapped from snake_case to camelCase', async () => {
    mockAxios.get = vi.fn().mockResolvedValue(HEALTHY_RESPONSE)

    const { pollPiHealth } = await import('../adapters/pi-health.js')
    const result = await pollPiHealth('http://192.168.86.233:7575')

    expect(result.cpuTempC).toBe(52.1)
    expect(result.cpuPercent).toBe(15.3)
    expect(result.throttled).toBe(false)
    expect(result.throttledFlags).toEqual([])
    expect(result.memUsedMb).toBe(410)
    expect(result.memTotalMb).toBe(856)
    expect(result.wifiRssiDbm).toBe(-45)
    expect(result.wifiLinkQuality).toBe('70/70')
    expect(result.nasLatencyMs).toBe(2.1)
    expect(result.sdFreeGb).toBe(12.5)
    expect(result.uptimeHours).toBe(168.5)
    expect(result.displayOn).toBe(true)
    expect(result.severity).toBe('normal')
    expect(result.lastPollAt).toBeDefined()
    expect(new Date(result.lastPollAt).toISOString()).toBe(result.lastPollAt)
  })

  it('Test 2: returns stale severity when endpoint is unreachable', async () => {
    mockAxios.get = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))

    const { pollPiHealth } = await import('../adapters/pi-health.js')
    const result = await pollPiHealth('http://192.168.86.233:7575')

    expect(result.severity).toBe('stale')
    expect(result.lastPollAt).toBeDefined()
  })

  it('Test 9: Pi offline does NOT set severity to critical -- sets stale per D-07/D-09', async () => {
    mockAxios.get = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))

    const { pollPiHealth } = await import('../adapters/pi-health.js')
    const result = await pollPiHealth('http://192.168.86.233:7575')

    expect(result.severity).not.toBe('critical')
    expect(result.severity).toBe('stale')
  })
})

describe('deriveSeverity', () => {
  it('Test 3: returns critical when throttled_flags contains under-voltage', async () => {
    const { deriveSeverity } = await import('../adapters/pi-health.js')
    const result = deriveSeverity({
      throttled_flags: ['under-voltage'],
      mem_used_mb: 400,
      mem_total_mb: 856,
      wifi_rssi_dbm: -45,
    })
    expect(result).toBe('critical')
  })

  it('Test 4: returns critical when throttled_flags contains currently-throttled', async () => {
    const { deriveSeverity } = await import('../adapters/pi-health.js')
    const result = deriveSeverity({
      throttled_flags: ['currently-throttled'],
      mem_used_mb: 400,
      mem_total_mb: 856,
      wifi_rssi_dbm: -45,
    })
    expect(result).toBe('critical')
  })

  it('Test 5: returns warning when throttled_flags contains arm-freq-capped', async () => {
    const { deriveSeverity } = await import('../adapters/pi-health.js')
    const result = deriveSeverity({
      throttled_flags: ['arm-freq-capped'],
      mem_used_mb: 400,
      mem_total_mb: 856,
      wifi_rssi_dbm: -45,
    })
    expect(result).toBe('warning')
  })

  it('Test 6: returns warning when mem_used_mb/mem_total_mb > 0.9', async () => {
    const { deriveSeverity } = await import('../adapters/pi-health.js')
    const result = deriveSeverity({
      throttled_flags: [],
      mem_used_mb: 800,
      mem_total_mb: 856,
      wifi_rssi_dbm: -45,
    })
    expect(result).toBe('warning')
  })

  it('Test 7: returns warning when wifi_rssi_dbm < -70', async () => {
    const { deriveSeverity } = await import('../adapters/pi-health.js')
    const result = deriveSeverity({
      throttled_flags: [],
      mem_used_mb: 400,
      mem_total_mb: 856,
      wifi_rssi_dbm: -75,
    })
    expect(result).toBe('warning')
  })

  it('Test 8: returns normal when no flags and metrics are healthy', async () => {
    const { deriveSeverity } = await import('../adapters/pi-health.js')
    const result = deriveSeverity({
      throttled_flags: [],
      mem_used_mb: 400,
      mem_total_mb: 856,
      wifi_rssi_dbm: -45,
    })
    expect(result).toBe('normal')
  })
})

describe('Pi health severity window', () => {
  const base = Date.parse('2026-11-28T00:00:00Z')
  const URL = 'http://pi:7575'
  const resp = (flags: string[]): { data: Record<string, unknown> } => ({ data: { ...HEALTHY_RESPONSE.data, throttled_flags: flags } })
  const CRIT = resp(['under-voltage'])
  const WARN = resp(['arm-freq-capped'])
  const OK: { data: Record<string, unknown> } = HEALTHY_RESPONSE

  beforeEach(() => {
    vi.clearAllMocks()
    resetPiHealthWindow()
  })

  async function run(seq: Array<typeof OK>, startOffset = 0, step = 30_000) {
    let last
    for (let i = 0; i < seq.length; i++) {
      mockAxios.get = vi.fn().mockResolvedValue(seq[i])
      last = await pollWin(URL, base + startOffset + i * step)
    }
    return last!
  }

  it('single critical poll on empty window is critical', async () => {
    expect((await run([CRIT])).severity).toBe('critical')
  })

  it('9 normal then 1 critical is normal with rawSeverity critical', async () => {
    const r = await run([...Array(9).fill(OK), CRIT])
    expect(r.severity).toBe('normal')
    expect(r.rawSeverity).toBe('critical')
  })

  it('5 critical + 5 normal is critical (50%)', async () => {
    expect((await run([...Array(5).fill(CRIT), ...Array(5).fill(OK)])).severity).toBe('critical')
  })

  it('3 critical + 3 warning + 4 normal is warning', async () => {
    const r = await run([...Array(4).fill(OK), ...Array(3).fill(CRIT), ...Array(3).fill(WARN)])
    expect(r.severity).toBe('warning')
  })

  it('2 critical + 2 warning + 6 normal is normal', async () => {
    const r = await run([...Array(6).fill(OK), CRIT, CRIT, WARN, WARN])
    expect(r.severity).toBe('normal')
  })

  it('prunes entries older than 30 minutes', async () => {
    await run(Array(5).fill(CRIT), 0, 0)
    mockAxios.get = vi.fn().mockResolvedValue(OK)
    const r = await pollWin(URL, base + 31 * 60_000)
    expect(r.severity).toBe('normal')
  })

  it('request error is stale immediately and not added to window', async () => {
    await run([CRIT])
    mockAxios.get = vi.fn().mockRejectedValue(new Error('down'))
    const stale = await pollWin(URL, base + 30_000)
    expect(stale.severity).toBe('stale')
    mockAxios.get = vi.fn().mockResolvedValue(OK)
    const r = await pollWin(URL, base + 60_000)
    expect(r.severity).toBe('critical') // 1 critical / 2 entries = 50%
    mockAxios.get = vi.fn().mockResolvedValue(OK)
    const r2 = await pollWin(URL, base + 90_000)
    expect(r2.severity).toBe('normal') // 1/3
  })

  it('sticky occurred flags give rawSeverity normal', async () => {
    const r = await run([resp(['under-voltage-occurred', 'throttled-occurred'])])
    expect(r.rawSeverity).toBe('normal')
  })

  it('resetPiHealthWindow clears the window', async () => {
    await run(Array(5).fill(CRIT))
    resetPiHealthWindow()
    expect((await run([OK], 60_000)).severity).toBe('normal')
  })

  it('computeWindowedSeverity boundaries', () => {
    const now = base + PI_HEALTH_WINDOW_MS
    expect(computeWindowedSeverity([], now)).toBe('normal')
    // entry exactly at now - window is excluded
    expect(computeWindowedSeverity([{ at: base, severity: 'critical' }], now)).toBe('normal')
    expect(computeWindowedSeverity([{ at: base + 1, severity: 'critical' }], now)).toBe('critical')
  })
})
