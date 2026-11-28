process.env.DB_PATH = ':memory:'

import type { ArrWebhookEvent } from '@coruscant/shared'
import type { Mock } from 'vitest'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { initDb } from '../db.js'
import { PollManager } from '../poll-manager.js'

const T = Date.parse('2026-11-28T00:00:00Z')
const s = (n: number) => T + n * 1000

describe('PollManager.reconcileOutage', () => {
  let pm: PollManager
  let spy: Mock<(event: ArrWebhookEvent) => void>

  const outages = () => pm.getSnapshot().activeOutages ?? []
  const raise = (service: string) =>
    pm.handleArrEvent(service, { eventType: 'Health', message: 'Allowed Hosts is not configured' })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T)
    initDb()
    pm = new PollManager()
    spy = vi.fn<(event: ArrWebhookEvent) => void>()
    pm.onArrEvent(spy)
    spy.mockClear()
  })

  afterEach(() => {
    pm.stopAll()
    vi.useRealTimers()
  })

  it('clears after 30s continuous online and emits health_restored', () => {
    raise('radarr')
    spy.mockClear()
    pm.reconcileOutage('radarr', 'online', s(5))
    pm.reconcileOutage('radarr', 'online', s(30))
    expect(outages()).toHaveLength(1)
    pm.reconcileOutage('radarr', 'online', s(35))
    expect(outages()).toHaveLength(0)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toMatchObject({
      service: 'radarr',
      eventCategory: 'health_restored',
      rawEventType: 'HealthRestored',
    })
  })

  it('non-online status resets the streak', () => {
    raise('radarr')
    pm.reconcileOutage('radarr', 'online', s(5))
    pm.reconcileOutage('radarr', 'online', s(20))
    pm.reconcileOutage('radarr', 'warning', s(25))
    pm.reconcileOutage('radarr', 'online', s(30))
    pm.reconcileOutage('radarr', 'online', s(55))
    expect(outages()).toHaveLength(1)
    pm.reconcileOutage('radarr', 'online', s(60))
    expect(outages()).toHaveLength(0)
  })

  it('offline also resets the streak', () => {
    raise('radarr')
    pm.reconcileOutage('radarr', 'online', s(1))
    pm.reconcileOutage('radarr', 'offline', s(10))
    pm.reconcileOutage('radarr', 'online', s(31))
    expect(outages()).toHaveLength(1)
  })

  it('requires 30s since outage began even if online streak is older', () => {
    pm.reconcileOutage('radarr', 'online', s(-60))
    raise('radarr')
    pm.reconcileOutage('radarr', 'online', s(10))
    expect(outages()).toHaveLength(1)
    pm.reconcileOutage('radarr', 'online', s(30))
    expect(outages()).toHaveLength(0)
  })

  it('is a no-op without an outage', () => {
    pm.reconcileOutage('radarr', 'online', s(0))
    pm.reconcileOutage('radarr', 'online', s(100))
    expect(spy).not.toHaveBeenCalled()
  })

  it('radarr online does not clear a prowlarr outage', () => {
    raise('prowlarr')
    pm.reconcileOutage('radarr', 'online', s(0))
    pm.reconcileOutage('radarr', 'online', s(100))
    expect(outages()).toHaveLength(1)
    pm.reconcileOutage('prowlarr', 'online', s(0))
    pm.reconcileOutage('prowlarr', 'online', s(31))
    expect(outages()).toHaveLength(0)
  })

  it('leaves outages for services never reconciled untouched', () => {
    raise('bazarr')
    raise('sabnzbd')
    pm.reconcileOutage('radarr', 'online', s(0))
    pm.reconcileOutage('radarr', 'online', s(100))
    expect(outages()).toHaveLength(2)
  })
})
