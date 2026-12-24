import { beforeEach, describe, expect, it, vi } from 'vitest'
import useApiClient from '../../composables/useApiClient'
import { BatchIssueRequestError } from '../../utils/issuance-results'

vi.mock('#app', async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>()
  return {
    ...actual,
    useRuntimeConfig: () => ({ public: { apiUrl: 'http://test.local' } }),
  }
})

vi.mock('~/stores/auth', () => ({
  useAuthStore: () => ({ token: 'test-jwt', init: vi.fn() }),
}))

describe('useApiClient.batchIssueBadges error contract (PR #54/#55)', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    globalThis.fetch = fetchMock as any
  })

  it('preserves HTTP 400 and credentialCreated: false', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      text: async () => JSON.stringify({
        error: {
          status: 400,
          message: 'Achievement creator not found',
          details: { credentialCreated: false },
        },
      }),
    })

    const client = useApiClient()
    let caught: unknown
    try {
      await client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }])
    }
    catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(BatchIssueRequestError)
    const err = caught as BatchIssueRequestError
    expect(err.httpStatus).toBe(400)
    expect(err.credentialCreated).toBe(false)
    expect(err.serverMessage).toBe('Achievement creator not found')
  })

  it('preserves HTTP 500 and credentialCreated: true', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => JSON.stringify({
        error: {
          status: 500,
          message: 'The credential was created but its issuance did not finish.',
          details: { credentialCreated: true },
        },
      }),
    })

    const client = useApiClient()
    let caught: unknown
    try {
      await client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }])
    }
    catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(BatchIssueRequestError)
    const err = caught as BatchIssueRequestError
    expect(err.httpStatus).toBe(500)
    expect(err.credentialCreated).toBe(true)
  })

  it('preserves HTTP 500 with absent credentialCreated', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => JSON.stringify({
        error: {
          status: 500,
          message: 'The issuance failed and the credential may have been created.',
          details: {},
        },
      }),
    })

    const client = useApiClient()
    let caught: unknown
    try {
      await client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }])
    }
    catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(BatchIssueRequestError)
    const err = caught as BatchIssueRequestError
    expect(err.httpStatus).toBe(500)
    expect(err.credentialCreated).toBeUndefined()
  })

  it('handles non-JSON 502 responses without throwing a JSON syntax error', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      text: async () => '<html>Bad Gateway</html>',
    })

    const client = useApiClient()
    let caught: unknown
    try {
      await client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }])
    }
    catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(BatchIssueRequestError)
    const err = caught as BatchIssueRequestError
    expect(err.httpStatus).toBe(502)
    expect(err.credentialCreated).toBeUndefined()
    expect(err.serverMessage).toBeUndefined()
  })

  it('returns parsed results JSON on HTTP 200', async () => {
    const payload = {
      results: [
        { success: true, recipient: 'ana@example.test', data: { notification: { sent: true } } },
      ],
    }
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => payload,
    })

    const client = useApiClient()
    await expect(
      client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }]),
    ).resolves.toEqual(payload)
  })
})
