import { beforeEach, describe, expect, it, vi } from 'vitest'
import useApiClient from '../../composables/useApiClient'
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

describe('issuer badge selector pagination (H2, R1-R3)', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    globalThis.fetch = fetchMock as any
  })

  it('walks all pages for a creator with 205 achievements via useApiClient', async () => {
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
    expect(result.data[0]?.id).toBe(1)
    expect(result.data[204]?.id).toBe(205)
    expect(result.meta.pagination?.total).toBe(205)
    const firstUrl = String(fetchMock.mock.calls[0]?.[0] ?? '')
    const lastUrl = String(fetchMock.mock.calls[4]?.[0] ?? '')
    expect(firstUrl).toContain('/api/achievements/creator/7?')
    expect(firstUrl).toContain('pagination%5Bpage%5D=1')
    expect(lastUrl).toContain('pagination%5Bpage%5D=5')
  })

  it('requests stable id:asc sort and deduplicates repeated ids in ApiClient and useApiClient (R1)', async () => {
    // Simulate a duplicate id appearing across page boundaries (e.g. concurrent edit)
    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url)
      const page = Number(parsed.searchParams.get('pagination[page]') || '1')
      const data = page === 1
        ? [{ id: 1, name: 'A' }, { id: 2, name: 'B' }]
        : [{ id: 2, name: 'B-dup' }, { id: 3, name: 'C' }]
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data,
          meta: { pagination: { page, pageSize: 2, pageCount: 2, total: 3 } },
        }),
      }
    })

    const api = new ApiClient('http://test.local')
    const apiResult = await api.getAvailableBadges()
    const apiFirstUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    expect(apiFirstUrl.searchParams.get('sort')).toBe('id:asc')
    expect(apiResult.data.map((b: any) => b.id)).toEqual([1, 2, 3])

    fetchMock.mockClear()
    const composable = useApiClient()
    const compResult = await composable.getAvailableBadges()
    const compFirstUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    expect(compFirstUrl.searchParams.get('sort')).toBe('id:asc')
    expect(compResult.data.map((b: any) => b.id)).toEqual([1, 2, 3])
  })

  it('propagates mid-pagination errors instead of returning an empty list (R2)', async () => {
    const makeMidFailure = () => {
      fetchMock.mockImplementation(async (url: string) => {
        const parsed = new URL(url)
        const page = Number(parsed.searchParams.get('pagination[page]') || '1')
        if (page === 3) {
          return {
            ok: false,
            status: 500,
            statusText: 'Internal Server Error',
            text: async () => 'DB error',
            json: async () => ({ error: { message: 'Server error on page 3' } }),
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: page * 10 }],
            meta: { pagination: { page, pageSize: 50, pageCount: 5, total: 205 } },
          }),
        }
      })
    }

    makeMidFailure()
    const api = new ApiClient('http://test.local')
    await expect(api.getAvailableBadges()).rejects.toThrow(/Server error on page 3|500/)

    fetchMock.mockClear()
    makeMidFailure()
    const composable = useApiClient()
    await expect(composable.getAvailableBadges('7')).rejects.toThrow(/500/)
  })

  it('rejects responses missing pagination metadata or exceeding the 100-page safety limit (R3)', async () => {
    // Missing meta.pagination on page 1 must not silently pass as complete
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: 1 }] }),
    })
    const api = new ApiClient('http://test.local')
    const composable = useApiClient()
    await expect(api.getAvailableBadges()).rejects.toThrow(/pagination/i)
    await expect(composable.getAvailableBadges('7')).rejects.toThrow(/pagination/i)

    // Exceeding 100 pages must fail instead of silently returning 5,000 truncated items
    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url)
      const page = Number(parsed.searchParams.get('pagination[page]') || '1')
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: page }],
          meta: { pagination: { page, pageSize: 50, pageCount: 150, total: 7500 } },
        }),
      }
    })
    await expect(api.getAvailableBadges()).rejects.toThrow(/100 pages|too many/i)
    await expect(composable.getAvailableBadges('7')).rejects.toThrow(/100 pages|too many/i)

    // Valid empty collection (pageCount: 0, total: 0, data: []) succeeds cleanly
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: [],
        meta: { pagination: { page: 1, pageSize: 50, pageCount: 0, total: 0 } },
      }),
    })
    const emptyApi = await api.getAvailableBadges()
    expect(emptyApi.data).toEqual([])
    const emptyComp = await composable.getAvailableBadges('7')
    expect(emptyComp.data).toEqual([])
  })
})
