// @vitest-environment nuxt
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import IssuePage from '@/pages/issue.vue'
import { useAuthStore } from '@/stores/auth'

function makeJsonResponse(body: unknown, status = 200, statusText = 'OK') {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

describe('pages/issue.vue — batch issuance outcomes', () => {
  const fetchMock = vi.fn()
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    fetchMock.mockReset()
    globalThis.fetch = fetchMock as any
    const authStore = useAuthStore()
    authStore.token = 'test-jwt'
    authStore.user = {
      id: 1,
      username: 'issuer_test',
      email: 'issuer@example.test',
    }
    authStore.profile = {
      id: 7,
      name: 'Test Issuer',
      email: 'issuer@example.test',
      profileType: 'Issuer',
    }
    authStore.isLoading = false
    const { setLocale } = useI18n()
    setLocale('en')
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  function setupTemplatesAndBatch(batchHandler: () => Promise<any> | any) {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/api/achievements')) {
        return makeJsonResponse({
          data: [
            {
              id: 101,
              name: 'Demo Badge',
              description: 'Fictional test badge',
              image: null,
              creator: { data: { attributes: { name: 'Test Issuer' } } },
            },
          ],
          meta: { pagination: { page: 1, pageSize: 50, pageCount: 1, total: 1 } },
        })
      }
      if (String(url).includes('/api/credentials/batch-issue')) {
        return await batchHandler()
      }
      return makeJsonResponse({}, 404, 'Not Found')
    })
  }

  async function selectTemplateAndFillRecipient(
    wrapper: Awaited<ReturnType<typeof mountSuspended>>,
    name = 'Ana Test',
    email = 'ana@example.test',
  ) {
    await flushPromises()
    const templateCard = wrapper.findAll('h3').find(h => h.text().includes('Demo Badge'))
    expect(templateCard).toBeDefined()
    await templateCard!.trigger('click')
    await wrapper.find('input[placeholder="Recipient name"]').setValue(name)
    await wrapper.find('input[placeholder="Email address"]').setValue(email)
  }

  it('keeps results visible after issuing, clears recipient inputs, and disables accidental resubmission', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      results: [
        {
          success: true,
          recipient: 'ana@example.test',
          data: {
            credential: { credentialId: 'urn:uuid:1' },
            notification: { sent: true },
          },
        },
      ],
    }))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper)

    const submitBtn = wrapper.find('button[type="submit"]')
    expect(submitBtn.attributes('disabled')).toBeUndefined()

    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    // Results stay visible (regression for clearForm() wiping them)
    const summary = wrapper.find('[data-testid="batch-summary"]')
    expect(summary.exists()).toBe(true)
    expect(summary.attributes('data-tone')).toBe('success')

    const rows = wrapper.findAll('[data-testid="batch-result-row"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.attributes('data-status')).toBe('issued')
    expect(rows[0]!.text()).toContain('ana@example.test')
    expect(rows[0]!.text()).toContain('Issued')

    // Recipient inputs are cleared and submit button is disabled to prevent duplicate batch send
    expect((wrapper.find('input[placeholder="Recipient name"]').element as HTMLInputElement).value).toBe('')
    expect((wrapper.find('input[placeholder="Email address"]').element as HTMLInputElement).value).toBe('')
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined()
  })

  it('distinguishes issued without email (warning, not green) and tells user not to re-issue', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      results: [
        {
          success: true,
          recipient: 'luis@example.test',
          data: {
            credential: { credentialId: 'urn:uuid:2' },
            notification: { sent: false, error: 'Failed to send notification email' },
          },
        },
      ],
    }))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper, 'Luis Test', 'luis@example.test')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const summary = wrapper.find('[data-testid="batch-summary"]')
    expect(summary.exists()).toBe(true)
    expect(summary.attributes('data-tone')).toBe('warning')
    expect(summary.text()).toMatch(/do not issue/i)

    const row = wrapper.find('[data-testid="batch-result-row"]')
    expect(row.attributes('data-status')).toBe('issued_no_email')
    expect(row.find('.i-heroicons-exclamation-triangle').exists()).toBe(true)
    expect(row.find('[data-testid="row-status-badge"]').text()).toContain('Issued (email not sent)')
    expect(row.find('[data-testid="row-detail"]').text()).toMatch(/do not issue it again/i)
  })

  it('shows not_issued with reason when credentialCreated is false', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      results: [
        {
          success: false,
          recipient: 'marta@example.test',
          error: 'Recipient email is invalid',
          credentialCreated: false,
        },
      ],
    }))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper, 'Marta Test', 'marta@example.test')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const summary = wrapper.find('[data-testid="batch-summary"]')
    expect(summary.attributes('data-tone')).toBe('error')

    const row = wrapper.find('[data-testid="batch-result-row"]')
    expect(row.attributes('data-status')).toBe('not_issued')
    expect(row.find('.i-heroicons-x-circle').exists()).toBe(true)
    expect(row.find('[data-testid="row-status-badge"]').text()).toContain('Not issued')
    expect(row.find('[data-testid="row-detail"]').text()).toContain('Recipient email is invalid')
  })

  it('renders a mixed batch with all four states distinguished by icon, badge text, and details', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      results: [
        {
          success: true,
          recipient: 'ana@example.test',
          data: { notification: { sent: true } },
        },
        {
          success: true,
          recipient: 'luis@example.test',
          data: { notification: { sent: false, error: 'Failed to send notification email' } },
        },
        {
          success: false,
          recipient: 'marta@example.test',
          error: 'Expiration date is invalid',
          credentialCreated: false,
        },
        {
          success: false,
          recipient: 'carlos@example.test',
          error: 'The credential was created but its issuance did not finish.',
          credentialCreated: true,
        },
        {
          success: false,
          recipient: 'sofia@example.test',
          error: 'The issuance failed and the credential may have been created.',
        },
      ],
    }))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper)
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const summary = wrapper.find('[data-testid="batch-summary"]')
    expect(summary.attributes('data-tone')).toBe('caution')
    expect(summary.attributes('role')).toBe('alert')
    expect(summary.text()).not.toMatch(/\bfailed\b/i)

    const countsText = wrapper.find('[data-testid="batch-summary-counts"]').text()
    expect(countsText).toContain('1 issued')
    expect(countsText).toContain('1 issued without email')
    expect(countsText).toContain('1 not issued')
    expect(countsText).toContain('2 to check before retrying')

    const rows = wrapper.findAll('[data-testid="batch-result-row"]')
    expect(rows).toHaveLength(5)
    expect(rows.map(r => r.attributes('data-status'))).toEqual([
      'issued',
      'issued_no_email',
      'not_issued',
      'check_before_retry',
      'check_before_retry',
    ])

    // Distinct non-color icons for each status
    expect(rows[0]!.find('.i-heroicons-check-circle').exists()).toBe(true)
    expect(rows[1]!.find('.i-heroicons-exclamation-triangle').exists()).toBe(true)
    expect(rows[2]!.find('.i-heroicons-x-circle').exists()).toBe(true)
    expect(rows[3]!.find('.i-heroicons-question-mark-circle').exists()).toBe(true)
    expect(rows[4]!.find('.i-heroicons-question-mark-circle').exists()).toBe(true)

    // Uncertain rows never say "failed" and distinguish created-unfinished vs unknown
    expect(rows[3]!.text()).not.toMatch(/\bfailed\b/i)
    expect(rows[3]!.find('[data-testid="row-detail"]').text()).toMatch(/created, but issuance did not finish/i)
    expect(rows[4]!.text()).not.toMatch(/\bfailed\b/i)
    expect(rows[4]!.find('[data-testid="row-detail"]').text()).toMatch(/Could not confirm whether the credential was created/i)
  })

  it.each([
    ['500 with credentialCreated: true', { error: { status: 500, message: 'Created unfinished', details: { credentialCreated: true } } }, /created, but issuance did not finish/i],
    ['500 with credentialCreated absent', { error: { status: 500, message: 'Unknown outcome', details: {} } }, /not known whether credentials were created/i],
  ])('handles top-level %s without saying failed and clears inputs', async (_label, body, expectedPattern) => {
    setupTemplatesAndBatch(() => makeJsonResponse(body, 500, 'Internal Server Error'))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper)
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const outcome = wrapper.find('[data-testid="request-outcome"]')
    expect(outcome.exists()).toBe(true)
    expect(outcome.attributes('data-status')).toBe('check_before_retry')
    expect(outcome.text()).not.toMatch(/\bfailed\b/i)
    expect(outcome.text()).toMatch(expectedPattern)
    expect(outcome.text()).toMatch(/check|verify/i)

    // Inputs cleared to avoid accidental duplicate submission
    expect((wrapper.find('input[placeholder="Email address"]').element as HTMLInputElement).value).toBe('')
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined()
  })

  it('handles top-level 400 with credentialCreated: false as not_issued and keeps inputs for correction', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      error: {
        status: 400,
        message: 'Achievement creator not found',
        details: { credentialCreated: false },
      },
    }, 400, 'Bad Request'))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper, 'Ana Test', 'ana@example.test')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const outcome = wrapper.find('[data-testid="request-outcome"]')
    expect(outcome.exists()).toBe(true)
    expect(outcome.attributes('data-status')).toBe('not_issued')
    expect(outcome.text()).toContain('No credentials were issued')
    expect(outcome.text()).toContain('Achievement creator not found')

    // Confirmed nothing was created, so inputs remain for easy correction
    expect((wrapper.find('input[placeholder="Email address"]').element as HTMLInputElement).value).toBe('ana@example.test')
  })

  it('treats malformed 200 payload (no results array) as check_before_retry instead of success', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({ ok: true }, 200))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper)
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(wrapper.find('[data-testid="batch-summary"]').exists()).toBe(false)
    const outcome = wrapper.find('[data-testid="request-outcome"]')
    expect(outcome.exists()).toBe(true)
    expect(outcome.attributes('data-status')).toBe('check_before_retry')
    expect(outcome.text()).not.toMatch(/\bfailed\b/i)
  })

  it('renders Spanish messages through useI18n()', async () => {
    const { setLocale } = useI18n()
    setLocale('es')

    setupTemplatesAndBatch(() => makeJsonResponse({
      results: [
        {
          success: true,
          recipient: 'luis@example.test',
          data: { notification: { sent: false, error: 'Failed to send notification email' } },
        },
        {
          success: false,
          recipient: 'carlos@example.test',
          credentialCreated: true,
        },
      ],
    }))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper)
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const summary = wrapper.find('[data-testid="batch-summary"]')
    expect(summary.text()).toContain('Comprueba los resultados antes de volver a emitir')
    expect(summary.text()).not.toMatch(/\bfall[oó]\b/i)

    const rows = wrapper.findAll('[data-testid="batch-result-row"]')
    expect(rows[0]!.text()).toContain('Emitida (sin correo)')
    expect(rows[0]!.text()).toMatch(/no hay que volver a emitirla/i)
    expect(rows[1]!.text()).toContain('Comprobar antes de repetir')
    expect(rows[1]!.text()).not.toMatch(/\bfall[oó]\b/i)
  })
})
