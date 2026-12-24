/**
 * What a failed issuance left behind.
 *
 * A caller that reads "it failed" as "nothing was issued" retries, and the
 * person ends up with two live credentials. So every failure says whether the
 * credential was created, and says nothing when that cannot be proven:
 *
 *   credentialCreated false      nothing was created: 4xx, safe to retry
 *   credentialCreated true       it exists, unfinished: 500, do not retry
 *   credentialCreated undefined  unknown: 500 without the field, do not retry
 */
import { errors } from '@strapi/utils'

const { ValidationError } = errors

const CREATED = 'The credential was created but its issuance did not finish. Check it before trying again.'
const UNKNOWN = 'The issuance failed and the credential may have been created. Check it before trying again.'

export class IssuanceError extends Error {
  constructor(readonly credentialCreated: boolean | undefined, readonly cause: any) {
    super(credentialCreated === false
      // Only a rejected request explains itself. Anything else (SQL, signing
      // keys, network) is internal and stays in the server log.
      ? (cause instanceof ValidationError ? cause.message : 'Failed to issue credential')
      : credentialCreated ? CREATED : UNKNOWN)
    this.name = 'IssuanceError'
  }
}

/** Runs input checks that throw plain errors and marks them as a rejected request. */
export async function rejectInvalid<T>(check: () => T | Promise<T>): Promise<T> {
  try {
    return await check()
  } catch (error: any) {
    throw error?.name === 'Error' ? new ValidationError(error.message) : error
  }
}

/**
 * The HTTP answer for a failed issuance. `attempted` is whether the issuing
 * service had been called: before that nothing can have been created, and
 * after it only an IssuanceError knows.
 */
export function issuanceFailure(error: any, attempted: boolean) {
  const outcome = error instanceof IssuanceError ? error : new IssuanceError(attempted ? undefined : false, error)
  const { credentialCreated, message } = outcome
  return {
    status: credentialCreated === false ? 400 : 500,
    message,
    details: credentialCreated === undefined ? {} : { credentialCreated },
  }
}

/** The internal reason, for the server log only. */
export const failureReason = (error: any): string => String(error?.cause?.message ?? error?.message ?? error)

/**
 * Runs a step that comes after the work is already done (audit log, webhooks,
 * events): its failure is logged and must not turn a success into an error.
 */
export async function bestEffort(strapi: any, step: string, run: () => unknown): Promise<void> {
  try {
    await run()
  } catch (error) {
    strapi.log.error(`[after-commit] ${step} failed: ${failureReason(error)}`)
  }
}
