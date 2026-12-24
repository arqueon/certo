export type IssuanceRowStatus = 'issued' | 'issued_no_email' | 'not_issued' | 'check_before_retry'

export type BatchSummaryTone = 'success' | 'warning' | 'caution' | 'error'

export interface BatchIssueResultRow {
  success?: boolean
  recipient?: string
  error?: string
  credentialCreated?: boolean
  data?: {
    credential?: {
      credentialId?: string
      [key: string]: unknown
    }
    notification?: {
      sent?: boolean
      error?: string
    }
    [key: string]: unknown
  }
}

export interface ClassifiedIssuanceRow {
  recipient: string
  status: IssuanceRowStatus
  /** True when a non-success row reports that a credential was created before failing. */
  credentialCreated?: boolean
  /** Safe server error reason when status === 'not_issued'. */
  errorReason?: string
}

export interface BatchIssuanceSummary {
  total: number
  issued: number
  issuedNoEmail: number
  notIssued: number
  checkBeforeRetry: number
  tone: BatchSummaryTone
  titleKey: string
  descriptionKey: string
}

export interface ClassifiedRequestError {
  status: 'not_issued' | 'check_before_retry'
  credentialCreated?: boolean
  shouldClearInputs: boolean
  titleKey: string
  descriptionKey: string
  detail?: string
}

export interface ParsedBatchErrorPayload {
  credentialCreated?: boolean
  serverMessage?: string
}

export class BatchIssueRequestError extends Error {
  readonly httpStatus: number
  readonly credentialCreated?: boolean
  readonly serverMessage?: string

  constructor(
    message: string,
    options: {
      httpStatus: number
      credentialCreated?: boolean
      serverMessage?: string
    },
  ) {
    super(message)
    this.name = 'BatchIssueRequestError'
    this.httpStatus = options.httpStatus
    this.credentialCreated = options.credentialCreated
    this.serverMessage = options.serverMessage
  }
}

/**
 * Safely parse a Strapi error response body from POST /api/credentials/batch-issue.
 * Preserves boolean `credentialCreated` (PR #54 / #55 contract) and the server message.
 */
export function parseBatchIssueErrorPayload(rawBody: string): ParsedBatchErrorPayload {
  if (!rawBody || !rawBody.trim()) {
    return {}
  }
  try {
    const parsed = JSON.parse(rawBody) as Record<string, any>
    const rawCreated = parsed?.error?.details?.credentialCreated
      ?? parsed?.details?.credentialCreated
      ?? parsed?.credentialCreated
    const credentialCreated = typeof rawCreated === 'boolean' ? rawCreated : undefined

    const rawMessage = parsed?.error?.message ?? parsed?.message
    const serverMessage = typeof rawMessage === 'string' && rawMessage.trim()
      ? rawMessage.trim()
      : undefined

    return { credentialCreated, serverMessage }
  }
  catch {
    return {}
  }
}

/**
 * Classify a single recipient result returned by POST /api/credentials/batch-issue.
 *
 * Contract (PR #54 / #55):
 * - `success === true` and `data.notification.sent === false` => issued, email not sent (do not re-issue)
 * - `success === true` otherwise => issued
 * - `success !== true` and `credentialCreated === false` => confirmed not issued (safe to fix/retry)
 * - `success !== true` and `credentialCreated` true or absent => check before retrying (never label "failed")
 */
export function classifyBatchRow(
  row: BatchIssueResultRow,
  fallbackRecipient = '',
): ClassifiedIssuanceRow {
  const recipient = (typeof row?.recipient === 'string' && row.recipient.trim())
    ? row.recipient.trim()
    : fallbackRecipient.trim()

  if (row?.success === true) {
    if (row.data?.notification?.sent === false) {
      return {
        recipient,
        status: 'issued_no_email',
      }
    }
    return {
      recipient,
      status: 'issued',
    }
  }

  if (row?.credentialCreated === false) {
    const errorReason = typeof row.error === 'string' && row.error.trim()
      ? row.error.trim()
      : undefined
    return {
      recipient,
      status: 'not_issued',
      credentialCreated: false,
      errorReason,
    }
  }

  return {
    recipient,
    status: 'check_before_retry',
    credentialCreated: row?.credentialCreated === true ? true : undefined,
  }
}

/**
 * Summarize a classified batch so the banner reflects the highest-severity state:
 * 1. Any `check_before_retry` => caution alert (check before repeating)
 * 2. All `not_issued` => error alert (nothing created)
 * 3. Mix with `not_issued` => warning status
 * 4. All created, some or all without email => warning status (never green)
 * 5. All `issued` => success status
 */
export function summarizeBatchResults(rows: ClassifiedIssuanceRow[]): BatchIssuanceSummary | null {
  if (!Array.isArray(rows) || rows.length === 0) {
    return null
  }

  let issued = 0
  let issuedNoEmail = 0
  let notIssued = 0
  let checkBeforeRetry = 0

  for (const row of rows) {
    if (row.status === 'issued') {
      issued += 1
    }
    else if (row.status === 'issued_no_email') {
      issuedNoEmail += 1
    }
    else if (row.status === 'not_issued') {
      notIssued += 1
    }
    else {
      checkBeforeRetry += 1
    }
  }

  const total = rows.length

  if (checkBeforeRetry > 0) {
    return {
      total,
      issued,
      issuedNoEmail,
      notIssued,
      checkBeforeRetry,
      tone: 'caution',
      titleKey: 'issue.results.summary.checkBeforeRetryTitle',
      descriptionKey: 'issue.results.summary.checkBeforeRetryBody',
    }
  }

  if (notIssued === total) {
    return {
      total,
      issued,
      issuedNoEmail,
      notIssued,
      checkBeforeRetry,
      tone: 'error',
      titleKey: 'issue.results.summary.allNotIssuedTitle',
      descriptionKey: 'issue.results.summary.allNotIssuedBody',
    }
  }

  if (notIssued > 0) {
    return {
      total,
      issued,
      issuedNoEmail,
      notIssued,
      checkBeforeRetry,
      tone: 'warning',
      titleKey: 'issue.results.summary.partialTitle',
      descriptionKey: issuedNoEmail > 0
        ? 'issue.results.summary.partialWithEmailWarningBody'
        : 'issue.results.summary.partialBody',
    }
  }

  if (issuedNoEmail > 0) {
    return {
      total,
      issued,
      issuedNoEmail,
      notIssued,
      checkBeforeRetry,
      tone: 'warning',
      titleKey: 'issue.results.summary.issuedNoEmailTitle',
      descriptionKey: 'issue.results.summary.issuedNoEmailBody',
    }
  }

  return {
    total,
    issued,
    issuedNoEmail,
    notIssued,
    checkBeforeRetry,
    tone: 'success',
    titleKey: 'issue.results.summary.allIssuedTitle',
    descriptionKey: 'issue.results.summary.allIssuedBody',
  }
}

/**
 * Classify a top-level request failure (non-2xx HTTP response, network error, or malformed 200).
 *
 * Contract (PR #54 / #55):
 * - Retry is only known to be safe when:
 *   - HTTP 400 with `credentialCreated === false`, OR
 *   - HTTP 401, 403, or 404 (decided before anything is created).
 * - Any other answer (500 with `credentialCreated: true` or absent, other 4xx,
 *   5xx, network timeout, or unexpected payload) MUST ask the user to check
 *   existing credentials before repeating and MUST NOT claim "failed".
 */
export function classifyBatchRequestError(error: unknown): ClassifiedRequestError {
  const errObj = (error && typeof error === 'object') ? error as Record<string, unknown> : {}
  const httpStatus = typeof errObj.httpStatus === 'number' ? errObj.httpStatus : undefined
  const credentialCreated = typeof errObj.credentialCreated === 'boolean' ? errObj.credentialCreated : undefined
  const serverMessage = typeof errObj.serverMessage === 'string' && errObj.serverMessage.trim()
    ? errObj.serverMessage.trim()
    : undefined

  const confirmedNotCreated = (httpStatus === 400 && credentialCreated === false)
    || httpStatus === 401
    || httpStatus === 403
    || httpStatus === 404

  if (confirmedNotCreated) {
    return {
      status: 'not_issued',
      credentialCreated: false,
      shouldClearInputs: false,
      titleKey: 'issue.results.requestError.notIssuedTitle',
      descriptionKey: 'issue.results.requestError.notIssuedBody',
      detail: serverMessage,
    }
  }

  if (credentialCreated === true) {
    return {
      status: 'check_before_retry',
      credentialCreated: true,
      shouldClearInputs: true,
      titleKey: 'issue.results.requestError.createdUnfinishedTitle',
      descriptionKey: 'issue.results.requestError.createdUnfinishedBody',
    }
  }

  return {
    status: 'check_before_retry',
    credentialCreated: undefined,
    shouldClearInputs: true,
    titleKey: 'issue.results.requestError.unknownTitle',
    descriptionKey: 'issue.results.requestError.unknownBody',
  }
}

/**
 * Returns true only when there is at least one recipient with non-empty input,
 * preventing accidental re-submission after inputs are cleared.
 */
export function hasSubmittableRecipients(
  recipients: Array<{ name?: string, email?: string }>,
): boolean {
  if (!Array.isArray(recipients) || recipients.length === 0) {
    return false
  }
  return recipients.some(r => Boolean(r?.name?.trim() || r?.email?.trim()))
}
