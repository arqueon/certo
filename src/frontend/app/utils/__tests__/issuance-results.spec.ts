import { describe, expect, it } from 'vitest'
import de from '../../locales/de.json'
import en from '../../locales/en.json'
import es from '../../locales/es.json'
import fr from '../../locales/fr.json'
import itLocale from '../../locales/it.json'
import pt from '../../locales/pt.json'
import {
  BatchIssueRequestError,
  classifyBatchRequestError,
  classifyBatchRow,
  hasSubmittableRecipients,
  parseBatchIssueErrorPayload,
  summarizeBatchResults,
} from '../issuance-results'

describe('issuance-results classification & contract (PR #54/#55)', () => {
  describe('classifyBatchRow', () => {
    it('classifies a fully issued row with notification sent', () => {
      const row = classifyBatchRow({
        success: true,
        recipient: 'ana@example.test',
        data: {
          credential: { credentialId: 'urn:uuid:1' },
          notification: { sent: true },
        },
      })
      expect(row).toEqual({
        recipient: 'ana@example.test',
        status: 'issued',
      })
    })

    it('classifies a successful row when notification is omitted as issued', () => {
      const row = classifyBatchRow({
        success: true,
        recipient: 'ana@example.test',
        data: {},
      })
      expect(row.status).toBe('issued')
    })

    it('classifies a row where credential was issued but email failed as issued_no_email', () => {
      const row = classifyBatchRow({
        success: true,
        recipient: 'luis@example.test',
        data: {
          credential: { credentialId: 'urn:uuid:2' },
          notification: { sent: false, error: 'Failed to send notification email' },
        },
      })
      expect(row).toEqual({
        recipient: 'luis@example.test',
        status: 'issued_no_email',
      })
    })

    it('classifies a failure with credentialCreated: false as not_issued', () => {
      const row = classifyBatchRow({
        success: false,
        recipient: 'marta@example.test',
        error: '  Recipient email is invalid  ',
        credentialCreated: false,
      })
      expect(row).toEqual({
        recipient: 'marta@example.test',
        status: 'not_issued',
        credentialCreated: false,
        errorReason: 'Recipient email is invalid',
      })
    })

    it('classifies a failure with credentialCreated: true as check_before_retry', () => {
      const row = classifyBatchRow({
        success: false,
        recipient: 'carlos@example.test',
        error: 'The credential was created but its issuance did not finish.',
        credentialCreated: true,
      })
      expect(row).toEqual({
        recipient: 'carlos@example.test',
        status: 'check_before_retry',
        credentialCreated: true,
      })
    })

    it('classifies a failure with absent credentialCreated as check_before_retry', () => {
      const row = classifyBatchRow({
        success: false,
        recipient: 'sofia@example.test',
        error: 'The issuance failed and the credential may have been created.',
      })
      expect(row).toEqual({
        recipient: 'sofia@example.test',
        status: 'check_before_retry',
        credentialCreated: undefined,
      })
    })

    it('uses fallback recipient when backend omits recipient email', () => {
      const row = classifyBatchRow(
        { success: false, credentialCreated: false, error: 'Invalid email' },
        'fallback@example.test',
      )
      expect(row.recipient).toBe('fallback@example.test')
    })
  })

  describe('summarizeBatchResults', () => {
    it('returns null for an empty batch', () => {
      expect(summarizeBatchResults([])).toBeNull()
    })

    it('returns success tone only when every row is issued with email', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'issued' },
        { recipient: 'b@example.test', status: 'issued' },
      ])
      expect(summary).toMatchObject({
        total: 2,
        issued: 2,
        issuedNoEmail: 0,
        notIssued: 0,
        checkBeforeRetry: 0,
        tone: 'success',
        titleKey: 'issue.results.summary.allIssuedTitle',
      })
    })

    it('never uses success tone when any row is issued_no_email', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'issued' },
        { recipient: 'b@example.test', status: 'issued_no_email' },
      ])
      expect(summary).toMatchObject({
        total: 2,
        issued: 1,
        issuedNoEmail: 1,
        tone: 'warning',
        titleKey: 'issue.results.summary.issuedNoEmailTitle',
      })
    })

    it('returns error tone when every row is confirmed not_issued', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'not_issued', credentialCreated: false },
      ])
      expect(summary).toMatchObject({
        total: 1,
        notIssued: 1,
        tone: 'error',
        titleKey: 'issue.results.summary.allNotIssuedTitle',
      })
    })

    it('uses partial warning with email notice when issued_no_email and not_issued mix', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'issued_no_email' },
        { recipient: 'b@example.test', status: 'not_issued', credentialCreated: false },
      ])
      expect(summary).toMatchObject({
        total: 2,
        issuedNoEmail: 1,
        notIssued: 1,
        tone: 'warning',
        titleKey: 'issue.results.summary.partialTitle',
        descriptionKey: 'issue.results.summary.partialWithEmailWarningBody',
      })
    })

    it('uses partialBody without email notice when only issued and not_issued mix', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'issued' },
        { recipient: 'b@example.test', status: 'not_issued', credentialCreated: false },
      ])
      expect(summary).toMatchObject({
        tone: 'warning',
        descriptionKey: 'issue.results.summary.partialBody',
      })
    })

    it('prioritizes caution tone in a mixed batch containing all four outcomes', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'issued' },
        { recipient: 'b@example.test', status: 'issued_no_email' },
        { recipient: 'c@example.test', status: 'not_issued', credentialCreated: false },
        { recipient: 'd@example.test', status: 'check_before_retry', credentialCreated: true },
        { recipient: 'e@example.test', status: 'check_before_retry' },
      ])
      expect(summary).toEqual({
        total: 5,
        issued: 1,
        issuedNoEmail: 1,
        notIssued: 1,
        checkBeforeRetry: 2,
        tone: 'caution',
        titleKey: 'issue.results.summary.checkBeforeRetryTitle',
        descriptionKey: 'issue.results.summary.checkBeforeRetryBody',
      })
    })
  })

  describe('parseBatchIssueErrorPayload', () => {
    it('extracts Strapi error.details.credentialCreated and message', () => {
      const parsed = parseBatchIssueErrorPayload(JSON.stringify({
        data: null,
        error: {
          status: 500,
          message: 'The credential was created but its issuance did not finish.',
          details: { credentialCreated: true },
        },
      }))
      expect(parsed).toEqual({
        credentialCreated: true,
        serverMessage: 'The credential was created but its issuance did not finish.',
      })
    })

    it('ignores non-boolean credentialCreated values', () => {
      const parsed = parseBatchIssueErrorPayload(JSON.stringify({
        error: { details: { credentialCreated: 'false' }, message: 'Bad' },
      }))
      expect(parsed).toEqual({
        credentialCreated: undefined,
        serverMessage: 'Bad',
      })
    })

    it('returns empty object on non-JSON proxy error responses', () => {
      expect(parseBatchIssueErrorPayload('<html>502 Bad Gateway</html>')).toEqual({})
      expect(parseBatchIssueErrorPayload('')).toEqual({})
    })
  })

  describe('classifyBatchRequestError', () => {
    it('marks HTTP 400 with credentialCreated: false as not_issued and keeps inputs', () => {
      const err = new BatchIssueRequestError('400', {
        httpStatus: 400,
        credentialCreated: false,
        serverMessage: 'Missing or invalid recipients array',
      })
      expect(classifyBatchRequestError(err)).toEqual({
        status: 'not_issued',
        credentialCreated: false,
        shouldClearInputs: false,
        titleKey: 'issue.results.requestError.notIssuedTitle',
        descriptionKey: 'issue.results.requestError.notIssuedBody',
        detail: 'Missing or invalid recipients array',
      })
    })

    it('marks HTTP 400 without credentialCreated: false as check_before_retry and clears inputs', () => {
      const err = new BatchIssueRequestError('400', {
        httpStatus: 400,
        credentialCreated: undefined,
        serverMessage: 'Ambiguous bad request',
      })
      const classified = classifyBatchRequestError(err)
      expect(classified.status).toBe('check_before_retry')
      expect(classified.shouldClearInputs).toBe(true)
    })

    it.each([401, 403, 404])('marks HTTP %i as not_issued (decided before creation)', (httpStatus) => {
      const err = new BatchIssueRequestError(`${httpStatus}`, {
        httpStatus,
        serverMessage: 'Rejected before creation',
      })
      const classified = classifyBatchRequestError(err)
      expect(classified.status).toBe('not_issued')
      expect(classified.shouldClearInputs).toBe(false)
      expect(classified.detail).toBe('Rejected before creation')
    })

    it('marks HTTP 500 with credentialCreated: true as check_before_retry (unfinished) and clears inputs', () => {
      const err = new BatchIssueRequestError('500', {
        httpStatus: 500,
        credentialCreated: true,
        serverMessage: 'The credential was created but its issuance did not finish.',
      })
      expect(classifyBatchRequestError(err)).toEqual({
        status: 'check_before_retry',
        credentialCreated: true,
        shouldClearInputs: true,
        titleKey: 'issue.results.requestError.createdUnfinishedTitle',
        descriptionKey: 'issue.results.requestError.createdUnfinishedBody',
      })
    })

    it('marks HTTP 500 without credentialCreated as check_before_retry (unknown) and clears inputs', () => {
      const err = new BatchIssueRequestError('500', {
        httpStatus: 500,
        credentialCreated: undefined,
      })
      expect(classifyBatchRequestError(err)).toEqual({
        status: 'check_before_retry',
        credentialCreated: undefined,
        shouldClearInputs: true,
        titleKey: 'issue.results.requestError.unknownTitle',
        descriptionKey: 'issue.results.requestError.unknownBody',
      })
    })

    it('marks network errors / timeouts as check_before_retry and clears inputs', () => {
      const classified = classifyBatchRequestError(new TypeError('Failed to fetch'))
      expect(classified).toEqual({
        status: 'check_before_retry',
        credentialCreated: undefined,
        shouldClearInputs: true,
        titleKey: 'issue.results.requestError.unknownTitle',
        descriptionKey: 'issue.results.requestError.unknownBody',
      })
    })
  })

  describe('hasSubmittableRecipients', () => {
    it('returns false when recipients are empty or blank', () => {
      expect(hasSubmittableRecipients([])).toBe(false)
      expect(hasSubmittableRecipients([{ name: '', email: '' }])).toBe(false)
      expect(hasSubmittableRecipients([{ name: '   ', email: '  ' }])).toBe(false)
    })

    it('returns true when at least one recipient has name or email', () => {
      expect(hasSubmittableRecipients([{ name: '', email: 'ana@example.test' }])).toBe(true)
      expect(hasSubmittableRecipients([{ name: 'Ana', email: '' }])).toBe(true)
    })
  })

  describe('locale parity & copy guarantees', () => {
    const allLocales: Record<string, Record<string, any>> = {
      en,
      es,
      fr,
      it: itLocale,
      de,
      pt,
    }

    function collectLeafKeys(obj: Record<string, any>, prefix = ''): string[] {
      const keys: string[] = []
      for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          keys.push(...collectLeafKeys(v, path))
        }
        else {
          keys.push(path)
        }
      }
      return keys.sort()
    }

    it('defines every issue.results key across all 6 locales', () => {
      const expectedKeys = collectLeafKeys(en.issue.results)
      expect(expectedKeys.length).toBeGreaterThanOrEqual(20)
      for (const [code, messages] of Object.entries(allLocales)) {
        const keys = collectLeafKeys(messages.issue.results)
        expect(keys, `locale ${code}`).toEqual(expectedKeys)
      }
    })

    it('explicitly warns not to re-issue when email fails (en & es)', () => {
      expect(en.issue.results.detail.issuedNoEmail).toMatch(/do not issue it again/i)
      expect(en.issue.results.summary.issuedNoEmailBody).toMatch(/do not issue/i)
      expect(es.issue.results.detail.issuedNoEmail).toMatch(/no hay que volver a emitirla/i)
      expect(es.issue.results.summary.issuedNoEmailBody).toMatch(/no hay que volver a emitir/i)
    })

    it('never says failed/falló for check_before_retry texts (en & es)', () => {
      const checkTexts = [
        en.issue.results.status.checkBeforeRetry,
        en.issue.results.detail.checkCreatedUnfinished,
        en.issue.results.detail.checkUnknown,
        en.issue.results.summary.checkBeforeRetryTitle,
        en.issue.results.summary.checkBeforeRetryBody,
        en.issue.results.requestError.createdUnfinishedTitle,
        en.issue.results.requestError.createdUnfinishedBody,
        en.issue.results.requestError.unknownTitle,
        en.issue.results.requestError.unknownBody,
        es.issue.results.status.checkBeforeRetry,
        es.issue.results.detail.checkCreatedUnfinished,
        es.issue.results.detail.checkUnknown,
        es.issue.results.summary.checkBeforeRetryTitle,
        es.issue.results.summary.checkBeforeRetryBody,
        es.issue.results.requestError.createdUnfinishedTitle,
        es.issue.results.requestError.createdUnfinishedBody,
        es.issue.results.requestError.unknownTitle,
        es.issue.results.requestError.unknownBody,
      ]
      for (const text of checkTexts) {
        expect(text).not.toMatch(/\bfailed\b|\bfall[oó]\b/i)
        expect(text).toMatch(/check|verify|comprob|compru[eé]b|verifica/i)
      }
    })
  })
})
