export type IssuanceRowStatus = 'issued' | 'issued_no_email' | 'not_issued' | 'check_before_retry'

export type BatchSummaryTone = 'success' | 'warning' | 'caution' | 'error'

export interface SubmittedRecipientSnapshot {
  name?: string
  email?: string
  organization?: string
  expirationDate?: string
}

export interface BatchIssueResultRow {
  success?: boolean | null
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
  recipientName?: string
  organization?: string
  expirationDate?: string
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
  requiresLogin?: boolean
  titleKey: string
  descriptionKey: string
  detail?: string
}

export interface ParsedBatchErrorPayload {
  credentialCreated?: boolean
  serverMessage?: string
  /** True only when the response matches Strapi's 401/403/404 JSON error envelope. */
  isStrapiPreCreationError: boolean
}

export interface ParsedRecipientRow {
  name: string
  email: string
  organization: string
  expirationDate: string
}

export type ParseRecipientsCsvResult
  = | { ok: true, recipients: ParsedRecipientRow[] }
    | { ok: false, errorCode: 'check_list_not_importable' | 'empty_or_invalid' }

const STRAPI_PRE_CREATION_ERROR_NAMES: Record<number, string> = {
  401: 'UnauthorizedError',
  403: 'ForbiddenError',
  404: 'NotFoundError',
}

const CHECK_LIST_FORBIDDEN_HEADERS = new Set(['status', 'check_status', 'estado'])

export class BatchIssueRequestError extends Error {
  readonly httpStatus: number
  readonly credentialCreated?: boolean
  readonly serverMessage?: string
  readonly isStrapiPreCreationError: boolean

  constructor(
    message: string,
    options: {
      httpStatus: number
      credentialCreated?: boolean
      serverMessage?: string
      isStrapiPreCreationError?: boolean
    },
  ) {
    super(message)
    this.name = 'BatchIssueRequestError'
    this.httpStatus = options.httpStatus
    this.credentialCreated = options.credentialCreated
    this.serverMessage = options.serverMessage
    this.isStrapiPreCreationError = options.isStrapiPreCreationError === true
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Safely parse a Strapi error response body from POST /api/credentials/batch-issue.
 * Preserves boolean `credentialCreated` (PR #54 / #55 contract), the server message,
 * and whether a 401/403/404 response matches Strapi's exact JSON error envelope
 * (rejecting proxy HTML/plain-text/generic-JSON errors).
 */
export function parseBatchIssueErrorPayload(
  rawBody: string,
  options?: { httpStatus?: number, contentType?: string | null },
): ParsedBatchErrorPayload {
  if (!rawBody || !rawBody.trim()) {
    return { isStrapiPreCreationError: false }
  }
  const contentType = options?.contentType
  const contentTypeRejectsJson = typeof contentType === 'string'
    && contentType.trim().length > 0
    && !/\bjson\b/i.test(contentType)

  try {
    const parsed = JSON.parse(rawBody) as Record<string, any>
    if (!isPlainObject(parsed)) {
      return { isStrapiPreCreationError: false }
    }

    const rawCreated = parsed?.error?.details?.credentialCreated
      ?? parsed?.details?.credentialCreated
      ?? parsed?.credentialCreated
    const credentialCreated = typeof rawCreated === 'boolean' ? rawCreated : undefined

    const rawMessage = parsed?.error?.message ?? parsed?.message
    const serverMessage = typeof rawMessage === 'string' && rawMessage.trim()
      ? rawMessage.trim()
      : undefined

    const expectedName = options?.httpStatus !== undefined
      ? STRAPI_PRE_CREATION_ERROR_NAMES[options.httpStatus]
      : undefined
    const errObj = isPlainObject(parsed.error) ? parsed.error : null
    const detailsObj = errObj && isPlainObject(errObj.details) ? errObj.details : null

    const isStrapiPreCreationError = Boolean(
      !contentTypeRejectsJson
      && expectedName
      && parsed.data === null
      && errObj
      && errObj.status === options?.httpStatus
      && errObj.name === expectedName
      && typeof errObj.message === 'string'
      && errObj.message.trim().length > 0
      && detailsObj
      && detailsObj.credentialCreated !== true,
    )

    return { credentialCreated, serverMessage, isStrapiPreCreationError }
  }
  catch {
    return { isStrapiPreCreationError: false }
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
  fallback: string | SubmittedRecipientSnapshot = '',
): ClassifiedIssuanceRow {
  const snapshot: SubmittedRecipientSnapshot = typeof fallback === 'string'
    ? { email: fallback }
    : (fallback || {})

  const recipient = (typeof row?.recipient === 'string' && row.recipient.trim())
    ? row.recipient.trim()
    : (snapshot.email || '').trim()
  const recipientName = (snapshot.name && snapshot.name.trim()) ? snapshot.name : undefined
  const organization = (snapshot.organization && snapshot.organization.trim()) ? snapshot.organization : undefined
  const expirationDate = (snapshot.expirationDate || '').trim() || undefined

  const meta = {
    ...(recipientName ? { recipientName } : {}),
    ...(organization ? { organization } : {}),
    ...(expirationDate ? { expirationDate } : {}),
  }

  if (row?.success === true) {
    if (row.data?.notification?.sent === false) {
      return {
        recipient,
        ...meta,
        status: 'issued_no_email',
      }
    }
    return {
      recipient,
      ...meta,
      status: 'issued',
    }
  }

  if (row?.credentialCreated === false) {
    const errorReason = typeof row.error === 'string' && row.error.trim()
      ? row.error.trim()
      : undefined
    return {
      recipient,
      ...meta,
      status: 'not_issued',
      credentialCreated: false,
      errorReason,
    }
  }

  return {
    recipient,
    ...meta,
    status: 'check_before_retry',
    credentialCreated: row?.credentialCreated === true ? true : undefined,
  }
}

/**
 * Build per-recipient `check_before_retry` rows when a batch request ends with an
 * uncertain outcome (offline, 500, 502, 504, 429, proxy 401/403/404, malformed 200)
 * so the issuer never loses who was attempted and can copy/export their review list.
 */
export function buildUncertainRows(
  submittedRecipients: SubmittedRecipientSnapshot[],
  credentialCreated?: boolean,
): ClassifiedIssuanceRow[] {
  if (!Array.isArray(submittedRecipients)) {
    return []
  }
  return submittedRecipients.map((item) => {
    const recipient = (item?.email || '').trim()
    const recipientName = (item?.name && item.name.trim()) ? item.name : undefined
    const organization = (item?.organization && item.organization.trim()) ? item.organization : undefined
    const expirationDate = (item?.expirationDate || '').trim() || undefined
    return {
      recipient,
      ...(recipientName ? { recipientName } : {}),
      ...(organization ? { organization } : {}),
      ...(expirationDate ? { expirationDate } : {}),
      status: 'check_before_retry',
      credentialCreated: credentialCreated === true ? true : undefined,
    }
  })
}

/**
 * Neutralize spreadsheet formula triggers (`=`, `+`, `-`, `@`, `\t`, `\r`) with a
 * leading apostrophe (`'`). Prefixes any run of leading apostrophes before a trigger
 * character so `unneutralizeSpreadsheetCell` is a lossless bijection on re-import.
 */
export function neutralizeSpreadsheetCell(value: string): string {
  if (/^'*[=+\-@\t\r]/.test(value)) {
    return `'${value}`
  }
  return value
}

/**
 * Reverse `neutralizeSpreadsheetCell` on re-import without altering ordinary strings
 * or hand-written CSV values that were never escaped.
 */
export function unneutralizeSpreadsheetCell(value: string): string {
  if (/^'(?='*[=+\-@\t\r])/.test(value)) {
    return value.slice(1)
  }
  return value
}

function escapeCsvCell(value: string): string {
  const safe = neutralizeSpreadsheetCell(value)
  if (/[",\r\n\t]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`
  }
  return safe
}

/**
 * Export ONLY confirmed `not_issued` rows into an importable RFC 4180 CSV
 * (`name,email,organization,expirationDate`). Issued, issued_no_email, and
 * check_before_retry rows are NEVER included so reloading cannot duplicate credentials.
 */
export function formatNotIssuedCsv(rows: ClassifiedIssuanceRow[]): string {
  const notIssued = rows.filter(row => row.status === 'not_issued')
  if (notIssued.length === 0) {
    return ''
  }
  const header = 'name,email,organization,expirationDate'
  const lines = notIssued.map(row => [
    escapeCsvCell(row.recipientName || ''),
    escapeCsvCell(row.recipient || ''),
    escapeCsvCell(row.organization || ''),
    escapeCsvCell(row.expirationDate || ''),
  ].join(','))
  return [header, ...lines].join('\n')
}

/**
 * Export ONLY `check_before_retry` rows into a review-only CSV with explicit status
 * and detail columns. Uses `status,recipient_name,recipient_email,...` headers so
 * the batch importer refuses it instead of loading unverified recipients as a batch.
 * Issued and issued_no_email rows are NEVER included.
 */
export function formatCheckBeforeRetryCsv(
  rows: ClassifiedIssuanceRow[],
  options: {
    statusLabel: string
    detailForRow: (row: ClassifiedIssuanceRow) => string
  },
): string {
  const toCheck = rows.filter(row => row.status === 'check_before_retry')
  if (toCheck.length === 0) {
    return ''
  }
  const header = 'status,recipient_name,recipient_email,organization,expirationDate,detail'
  const lines = toCheck.map(row => [
    escapeCsvCell(options.statusLabel),
    escapeCsvCell(row.recipientName || ''),
    escapeCsvCell(row.recipient || ''),
    escapeCsvCell(row.organization || ''),
    escapeCsvCell(row.expirationDate || ''),
    escapeCsvCell(options.detailForRow(row)),
  ].join(','))
  return [header, ...lines].join('\n')
}

interface CsvToken {
  value: string
  quoted: boolean
}

/**
 * RFC 4180 CSV parser preserving commas, escaped double quotes, accents, embedded
 * newlines, and formula-neutralized cells, while remaining backwards-compatible
 * with simple unquoted CSV files.
 */
function parseCsvRecords(rawContent: string): CsvToken[][] {
  const text = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent
  const records: CsvToken[][] = []
  let row: CsvToken[] = []
  let field = ''
  let inQuotes = false
  let wasQuoted = false
  let i = 0

  const pushField = () => {
    row.push({ value: field, quoted: wasQuoted })
    field = ''
    wasQuoted = false
  }

  const pushRow = () => {
    // Skip completely empty rows outside quoted content
    if (row.length > 1 || (row.length === 1 && (row[0]!.quoted || row[0]!.value.trim() !== ''))) {
      records.push(row)
    }
    row = []
  }

  while (i < text.length) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i += 1
        continue
      }
      field += ch
      i += 1
      continue
    }

    if (ch === '"' && field === '' && !wasQuoted) {
      inQuotes = true
      wasQuoted = true
      i += 1
      continue
    }

    if (ch === ',') {
      pushField()
      i += 1
      continue
    }

    if (ch === '\r' && text[i + 1] === '\n') {
      pushField()
      pushRow()
      i += 2
      continue
    }

    if (ch === '\n' || ch === '\r') {
      pushField()
      pushRow()
      i += 1
      continue
    }

    field += ch
    i += 1
  }

  if (field !== '' || wasQuoted || row.length > 0) {
    pushField()
    pushRow()
  }

  return records
}

/**
 * Parse a recipient batch CSV (`name,email[,organization,expirationDate]`).
 * - Accepts standard unquoted and RFC 4180 quoted CSVs (with or without UTF-8 BOM).
 * - Restores cells neutralized by `neutralizeSpreadsheetCell` losslessly.
 * - Rejects check-before-retry review lists (`status`/`check_status`/`estado` column).
 */
export function parseRecipientsCsv(content: string): ParseRecipientsCsvResult {
  const records = parseCsvRecords(content)
  if (records.length < 1) {
    return { ok: false, errorCode: 'empty_or_invalid' }
  }

  const header = records[0]!.map(cell => cell.value.trim().toLowerCase())
  if (header.some(col => CHECK_LIST_FORBIDDEN_HEADERS.has(col))) {
    return { ok: false, errorCode: 'check_list_not_importable' }
  }

  if (records.length < 2) {
    return { ok: false, errorCode: 'empty_or_invalid' }
  }

  const nameIdx = header.indexOf('name')
  const emailIdx = header.indexOf('email')
  const orgIdx = header.indexOf('organization')
  const expIdx = header.indexOf('expirationdate')

  if (nameIdx === -1 || emailIdx === -1) {
    return { ok: false, errorCode: 'empty_or_invalid' }
  }

  const readCell = (record: CsvToken[], idx: number, trimAlways: boolean): string => {
    if (idx === -1 || idx >= record.length) {
      return ''
    }
    const token = record[idx]!
    const unescaped = unneutralizeSpreadsheetCell(token.value)
    return (trimAlways || !token.quoted) ? unescaped.trim() : unescaped
  }

  const parsedRecipients: ParsedRecipientRow[] = []
  for (let i = 1; i < records.length; i++) {
    const record = records[i]!
    const name = readCell(record, nameIdx, false)
    const email = readCell(record, emailIdx, true)
    const organization = readCell(record, orgIdx, false)
    const expirationDate = readCell(record, expIdx, true)
    if (name.trim() && email) {
      parsedRecipients.push({
        name,
        email,
        organization,
        expirationDate,
      })
    }
  }

  if (parsedRecipients.length === 0) {
    return { ok: false, errorCode: 'empty_or_invalid' }
  }

  return { ok: true, recipients: parsedRecipients }
}

/**
 * Extract ONLY confirmed `not_issued` rows into editable recipient records for the form.
 */
export function extractNotIssuedRecipients(rows: ClassifiedIssuanceRow[]): ParsedRecipientRow[] {
  return rows
    .filter(row => row.status === 'not_issued')
    .map(row => ({
      name: row.recipientName || '',
      email: row.recipient || '',
      organization: row.organization || '',
      expirationDate: row.expirationDate || '',
    }))
}

/**
 * Map known English/backend validation & auth strings to i18n keys so users in any
 * locale see translated reasons while unknown messages still fall back cleanly.
 */
export function translateServerReasonKey(reason?: string): string | null {
  if (!reason || !reason.trim()) {
    return null
  }
  const text = reason.trim()
  if (/email must be a valid email|recipient email is invalid|valid email is required/i.test(text)) {
    return 'issue.results.serverReasons.invalidEmail'
  }
  if (/missing or invalid recipients/i.test(text)) {
    return 'issue.results.serverReasons.invalidRecipients'
  }
  if (/achievement id is required/i.test(text)) {
    return 'issue.results.serverReasons.missingAchievement'
  }
  if (/achievement not found/i.test(text)) {
    return 'issue.results.serverReasons.achievementNotFound'
  }
  if (/achievement creator not found/i.test(text)) {
    return 'issue.results.serverReasons.creatorNotFound'
  }
  if (/only the owner of the issuer profile can issue|^forbidden$/i.test(text)) {
    return 'issue.results.serverReasons.forbidden'
  }
  if (/missing or invalid credentials|invalid credentials|^unauthorized$/i.test(text)) {
    return 'issue.results.serverReasons.unauthorized'
  }
  if (/expiration date/i.test(text)) {
    return 'issue.results.serverReasons.invalidExpirationDate'
  }
  return null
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
 * Contract (PR #54 / #55 + proxy hardening):
 * - Retry is only known to be safe when:
 *   - HTTP 400 with `credentialCreated === false`, OR
 *   - HTTP 401, 403, or 404 carrying Strapi's verified JSON error envelope
 *     (`isStrapiPreCreationError === true`, rejecting proxy/WAF/generic errors).
 * - Any other answer (500 with `credentialCreated: true` or absent, proxy 401/403/404,
 *   429, 502, 504, other 4xx/5xx, network timeout/offline, or unexpected payload)
 *   MUST ask the user to check existing credentials before repeating, list the
 *   attempted recipients, and MUST NOT claim "failed" or "not issued".
 */
export function classifyBatchRequestError(error: unknown): ClassifiedRequestError {
  const errObj = (error && typeof error === 'object') ? error as Record<string, unknown> : {}
  const httpStatus = typeof errObj.httpStatus === 'number' ? errObj.httpStatus : undefined
  const credentialCreated = typeof errObj.credentialCreated === 'boolean' ? errObj.credentialCreated : undefined
  const isStrapiPreCreationError = errObj.isStrapiPreCreationError === true
  const serverMessage = typeof errObj.serverMessage === 'string' && errObj.serverMessage.trim()
    ? errObj.serverMessage.trim()
    : undefined

  const confirmedPreCreationAuthOrMissing = isStrapiPreCreationError
    && (httpStatus === 401 || httpStatus === 403 || httpStatus === 404)
  const confirmedNotCreated = (httpStatus === 400 && credentialCreated === false)
    || confirmedPreCreationAuthOrMissing

  if (confirmedNotCreated) {
    if (httpStatus === 401) {
      return {
        status: 'not_issued',
        credentialCreated: false,
        shouldClearInputs: false,
        requiresLogin: true,
        titleKey: 'issue.results.requestError.sessionExpiredTitle',
        descriptionKey: 'issue.results.requestError.sessionExpiredBody',
        detail: serverMessage,
      }
    }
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
