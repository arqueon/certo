import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../api-client'

vi.mock('#app', async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>()
  return {
    ...actual,
    useRuntimeConfig: () => ({ public: { apiUrl: 'http://test.local' } }),
  }
})

vi.mock('~/stores/auth', () => ({
  useAuthStore: () => ({ token: 'test-jwt' }),
}))

import useApiClient from '../../composables/useApiClient'

describe('issuer badge selector pagination (H2)', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    globalThis.fetch = fetchMock as any
  })

  it('useApiClient.getAvailableBadges walks all pages for a creator with 205 achievements', async () => {
    const total = 205
    const pageSize = 50
    const pageCount = Math.ceil(total / pageSize)

    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url)
      const page = Number(parsed.searchParams.get('pagination[page]') || '1')
      const start = (page - 1) * pageSize
      const count = Math.min(pageSize, total - start)
      const data = Array.from({ length: count }, (_, idx) => ({
        id: start + idx + 1,
        name: `Logro ${start + idx + 1}`,
      }))
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data,
          meta: { pagination: { page, pageSize, pageCount, total } },
        }),
      }
    })

    const client = useApiClient()
    const result = await client.getAvailableBadges('7')

    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(result.data).toHaveLength(205)
    expect(result.data[0].id).toBe(1)
    expect(result.data[204].id).toBe(205)
    expect(result.meta.pagination?.total).toBe(205)
    expect(fetchMock.mock.calls[0][0]).toContain('/api/achievements/creator/7?')
    expect(fetchMock.mock.calls[0][0]).toContain('pagination%5Bpage%5D=1')
    expect(fetchMock.mock.calls[4][0]).toContain('pagination%5Bpage%5D=5')
  })

  it('ApiClient.getAvailableBadges walks all pages when total exceeds 50', async () => {
    const total = 115
    const pageSize = 50
    const pageCount = Math.ceil(total / pageSize)

    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url)
      const page = Number(parsed.searchParams.get('pagination[page]') || '1')
      const start = (page - 1) * pageSize
      const count = Math.min(pageSize, total - start)
      const data = Array.from({ length: count }, (_, idx) => ({ id: start + idx + 1 }))
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data,
          meta: { pagination: { page, pageSize, pageCount, total } },
        }),
      }
    })

    const api = new ApiClient('http://test.local')
    const result = await api.getAvailableBadges()

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.data).toHaveLength(115)
    expect(result.meta.pagination?.total).toBe(115)
  })
})
