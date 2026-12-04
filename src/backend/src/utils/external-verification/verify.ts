/**
 * Verification of credentials issued by *other* issuers, on the server, with
 * `@digitalcredentials/verifier-core` (exact version in package.json).
 *
 * verifier-core runs the checks (structure, proof, validity period, Bitstring
 * status list); this module only supplies what it must not choose for itself:
 * - the cryptosuites: eddsa-rdfc-2022, ecdsa-sd-2023 (derived proofs),
 *   ecdsa-rdfc-2019 and Ed25519Signature2020;
 * - the document loader (closed list of contexts, SSRF-safe did:web and
 *   status list reads, see document-loader.ts);
 * - an HTTP service that refuses everything, so no schema or registry URL in
 *   the credential is ever fetched.
 * It then folds verifier-core's results into a short, brand-neutral list:
 * what was checked and, for each failure, why.
 */
import { externalDocumentLoader, type ExternalLoaderOptions } from './document-loader'

export type CheckId = 'format' | 'proof' | 'issuer' | 'valid_from' | 'expiration' | 'not_revoked'
export type CheckResult = 'success' | 'error' | 'warning' | 'skipped'
export interface VerificationCheck { check: CheckId; result: CheckResult; message?: string }

export interface ExternalVerification {
  verified: boolean
  /** The proof that was checked, e.g. `DataIntegrityProof/ecdsa-sd-2023`. */
  proof: string | null
  issuer: string | null
  checks: VerificationCheck[]
  /** First failure, in one sentence, when not verified. */
  error?: string
}

export interface ExternalVerifyOptions extends Omit<ExternalLoaderOptions, 'remoteDocuments'> {
  /** For tests: a fixed clock for validity checks. */
  now?: Date
}

/** Proof types this module verifies. JWS proofs keep their own path. */
export function isExternallyVerifiableProof(proof: any): boolean {
  return proof?.type === 'DataIntegrityProof' || (proof?.type === 'Ed25519Signature2020' && !!proof.proofValue)
}

const firstProof = (credential: any) => (Array.isArray(credential?.proof) ? credential.proof[0] : credential?.proof)
const issuerId = (credential: any): string | null => {
  const issuer = credential?.issuer
  const id = typeof issuer === 'string' ? issuer : issuer?.id
  return typeof id === 'string' ? id : null
}

/** An ecdsa-sd-2023 *base* proof (CBOR header 0xd9 0x5d 0x00) is the holder's
 * copy: the issuer's signature over it can only be checked after the holder
 * derives a disclosure (header 0xd9 0x5d 0x01). */
export function isEcdsaSdBaseProof(proof: any): boolean {
  return proof?.cryptosuite === 'ecdsa-sd-2023' && typeof proof.proofValue === 'string'
    && proof.proofValue.startsWith('u2V0A')
}

let suitesPromise: Promise<any[]> | undefined
function cryptoSuites() {
  suitesPromise ??= (async () => {
    const { DataIntegrityProof } = await import('@digitalcredentials/data-integrity')
    const { cryptosuite: eddsaRdfc2022 } = await import('@digitalcredentials/eddsa-rdfc-2022-cryptosuite')
    const { createVerifyCryptosuite } = await import('@digitalbazaar/ecdsa-sd-2023-cryptosuite')
    const { Ed25519Signature2020 } = await import('@digitalcredentials/ed25519-signature-2020')
    const { ecdsaRdfc2019 } = await import('@interop/ecdsa-signature/ecdsa-rdfc-2019')
    return [
      new DataIntegrityProof({ cryptosuite: eddsaRdfc2022 }),
      new DataIntegrityProof({ cryptosuite: createVerifyCryptosuite() }),
      new DataIntegrityProof({ cryptosuite: ecdsaRdfc2019 }),
      new Ed25519Signature2020(),
    ]
  })()
  return suitesPromise
}

/** Schemas and registries named by a credential are not fetched. */
const refuseHttp = {
  get: async (url: string) => { throw new Error(`Not fetched by this verifier: ${url}`) },
}

function statusListUrls(credential: any): string[] {
  return [].concat(credential?.credentialStatus || [])
    .map((entry: any) => entry?.statusListCredential)
    .filter((url: unknown): url is string => typeof url === 'string')
}

const problemsOf = (result: any): string => (result?.outcome?.problems || [])
  .map((problem: any) => problem.detail || problem.title).filter(Boolean).join(' ')
const typesOf = (result: any): string[] => (result?.outcome?.problems || []).map((problem: any) => String(problem.type))

function fold(credential: any, core: any): VerificationCheck[] {
  const byId = new Map<string, any>((core.results || []).map((result: any) => [result.id, result]))
  const status = (id: string) => byId.get(id)?.outcome?.status as string | undefined
  const checks: VerificationCheck[] = []

  const structural = [...byId.values()].filter(result => String(result.id).startsWith('cryptographic.core.'))
  const badStructure = structural.find(result => result.outcome?.status === 'failure')
  checks.push(badStructure
    ? { check: 'format', result: 'error', message: problemsOf(badStructure) || 'The credential is not a well-formed Verifiable Credential' }
    : { check: 'format', result: 'success' })

  const signature = byId.get('cryptographic.proof.signature')
  const signatureMessage = problemsOf(signature)
  const issuerMismatch = /issuer must match the verification method controller/i.test(signatureMessage)
  if (status('cryptographic.proof.signature') === 'success') {
    checks.push({ check: 'proof', result: 'success' })
    checks.push({ check: 'issuer', result: 'success', message: `The signing key belongs to ${issuerId(credential)}` })
  } else if (issuerMismatch) {
    checks.push({ check: 'proof', result: 'error', message: 'The signature was made with a key the issuer does not control' })
    checks.push({ check: 'issuer', result: 'error', message: 'The credential issuer is not the controller of the signing key' })
  } else {
    const message = isEcdsaSdBaseProof(firstProof(credential))
      ? 'This is an ecdsa-sd-2023 base proof, which only its holder can use: present a derived (selectively disclosed) credential instead'
      : signatureMessage || (badStructure ? 'Not checked: the credential is malformed' : 'The signature is not valid')
    checks.push({ check: 'proof', result: 'error', message })
    checks.push({ check: 'issuer', result: 'skipped', message: 'Not checked without a valid signature' })
  }

  const validity = byId.get('cryptographic.proof.validity-period')
  const validityTypes = typesOf(validity)
  const expired = validityTypes.some(type => type.endsWith('#CREDENTIAL_EXPIRED'))
  const notYet = validityTypes.some(type => type.endsWith('#CREDENTIAL_NOT_YET_VALID'))
  const validityRan = ['success', 'failure'].includes(validity?.outcome?.status)
  checks.push(!validityRan ? { check: 'valid_from', result: 'skipped' }
    : notYet ? { check: 'valid_from', result: 'error', message: 'The credential is not valid yet' }
      : { check: 'valid_from', result: 'success' })
  checks.push(!validityRan ? { check: 'expiration', result: 'skipped' }
    : expired ? { check: 'expiration', result: 'error', message: 'The credential has expired' }
      : { check: 'expiration', result: 'success' })

  const revocation = byId.get('cryptographic.status.bitstring')
  if (revocation?.outcome?.status === 'success') {
    const listIssuer = byId.get('cryptographic.status.list-issuer')
    checks.push(listIssuer?.outcome?.status === 'failure'
      ? { check: 'not_revoked', result: 'warning', message: `Not revoked, but ${problemsOf(listIssuer) || 'the status list has another issuer'}` }
      : { check: 'not_revoked', result: 'success' })
  } else if (revocation?.outcome?.status === 'failure') {
    const types = typesOf(revocation)
    const message = types.some(type => type.endsWith('#CREDENTIAL_REVOKED')) ? 'The issuer has revoked the credential'
      : types.some(type => type.endsWith('#CREDENTIAL_SUSPENDED')) ? 'The issuer has suspended the credential'
        : `The status list could not be checked: ${problemsOf(revocation) || 'unknown error'}`
    checks.push({ check: 'not_revoked', result: 'error', message })
  } else if (statusListUrls(credential).length === 0 && credential?.credentialStatus === undefined) {
    checks.push({ check: 'not_revoked', result: 'skipped', message: 'The credential declares no revocation list' })
  } else {
    checks.push({ check: 'not_revoked', result: 'skipped', message: 'Not checked without a valid signature' })
  }
  return checks
}

/** Verify a credential signed by another issuer. Never throws for a bad credential. */
export async function verifyExternalCredential(credential: any, options: ExternalVerifyOptions = {}): Promise<ExternalVerification> {
  const proof = firstProof(credential)
  const base = {
    proof: proof ? [proof.type, proof.cryptosuite].filter(Boolean).join('/') : null,
    issuer: issuerId(credential),
  }
  try {
    if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
      throw new Error('The credential must be a JSON object')
    }
    const { createVerifier, DataIntegrityCryptoService, FakeTimeService } = await import('@digitalcredentials/verifier-core')
    const documentLoader = await externalDocumentLoader({ ...options, remoteDocuments: statusListUrls(credential) })
    const verifier = createVerifier({
      documentLoader,
      httpGetService: refuseHttp,
      cryptoServices: [DataIntegrityCryptoService({ suites: await cryptoSuites() })],
      ...(options.now ? { timeService: FakeTimeService({ baseDateMs: options.now.getTime() }) } : {}),
    } as any)
    const result = await verifier.verifyCredential({ credential })
    const checks = fold(credential, result)
    const verified = result.verified === true && checks.every(check => check.result !== 'error')
    const failure = checks.find(check => check.result === 'error')
    return { ...base, verified, checks, ...(verified ? {} : { error: failure?.message || 'The credential could not be verified' }) }
  } catch (error) {
    const message = `The credential could not be verified: ${(error as Error)?.message || 'unknown error'}`
    return { ...base, verified: false, checks: [{ check: 'proof', result: 'error', message }], error: message }
  }
}
