/**
 * The one place that decides whether a DID belongs to this instance.
 *
 * Credentials from a local DID keep the original verification path
 * (`utils/data-integrity.ts`: local DID document, local status lists, key
 * ownership by profile). Every other credential goes to verifier-core through
 * `verify.ts`.
 *
 * certo: the only local DID is the platform's did:web (`issuerDid`).
 * certo-trama: replace both bodies with `isLocalDid` and the per-organization
 * DID document (`did:web:<host>:org:<slug>`, decisión 0005). Nothing else in
 * this directory needs to change there.
 */
import { issuerDid, issuerDidDocument } from '../issuer-did'

const bareDid = (did: unknown) => (typeof did === 'string' ? did.split('#', 1)[0] : '')

export function isLocalIssuerDid(strapi: any, did: unknown): boolean {
  return !!bareDid(did) && bareDid(did) === issuerDid(strapi)
}

/** The DID document this instance publishes for `did`, or null for any other DID. */
export async function resolveLocalDid(strapi: any, did: string): Promise<any | null> {
  return isLocalIssuerDid(strapi, did) ? issuerDidDocument(strapi) : null
}
