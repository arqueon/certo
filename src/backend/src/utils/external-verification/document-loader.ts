/**
 * JSON-LD document loader for credentials signed elsewhere.
 *
 * Closed list: JSON-LD contexts come only from the copies bundled in
 * `@digitalcredentials/security-document-loader` (VC 1.1/2.0, Data Integrity,
 * Multikey, DID, Ed25519 2020, Bitstring Status List, Open Badges 3.0.x...).
 * An unknown context is an error, never a download.
 *
 * Remote reads, all through `safeFetchJson` and a small time-bounded cache:
 * - `did:web` documents (and the verification methods inside them);
 * - the status list credentials the credential itself declares, nothing else.
 * `did:key` is computed locally. A DID the instance itself publishes is
 * answered by `resolveLocalDid`, without the network.
 */
import { didWebDocumentUrl } from '../did-web'
import { safeFetchJson } from './safe-fetch'

export type JsonFetcher = (url: string) => Promise<any>
export type LocalDidResolver = (did: string) => Promise<any | null>

export interface ExternalLoaderOptions {
  /** Status list URLs declared by the credential under verification. */
  remoteDocuments?: Iterable<string>
  fetchJson?: JsonFetcher
  resolveLocalDid?: LocalDidResolver
  /** Test vectors only: extra contexts added to the closed list. */
  extraContexts?: Record<string, any>
}

const CACHE_TTL_MS = 5 * 60 * 1000
const CACHE_MAX = 256
const cache = new Map<string, { expires: number; value: Promise<any> }>()

/** Remote documents are cached briefly so one credential cannot fan out repeated fetches. */
export function cachedFetchJson(fetchJson: JsonFetcher): JsonFetcher {
  return url => {
    const now = Date.now()
    const hit = cache.get(url)
    if (hit && hit.expires > now) return hit.value.then(value => structuredClone(value))
    const value = fetchJson(url)
    cache.set(url, { expires: now + CACHE_TTL_MS, value })
    value.catch(() => cache.delete(url))
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
    return value.then(result => structuredClone(result))
  }
}

export function clearExternalDocumentCache() {
  cache.clear()
}

const defaultFetchJson: JsonFetcher = async url => (await safeFetchJson(url, {
  accept: 'application/did+ld+json, application/did+json, application/vc+ld+json, application/ld+json, application/json',
})).body

let staticLoaderPromise: Promise<{ load: (url: string) => Promise<any>; urls: string[] }> | undefined

/** The bundled contexts, built once. No protocol handler: nothing is fetched. */
function staticContexts() {
  staticLoaderPromise ??= (async () => {
    const { securityLoader } = await import('@digitalcredentials/security-document-loader')
    const loader = securityLoader({ fetchRemoteContexts: false })
    // Its default DID resolver would fetch did:web itself; DIDs are resolved
    // below instead, so this one only ever refuses.
    loader.setDidResolver({ get: async () => { throw new Error('DID resolution is not done by the context loader') } })
    const urls = [...((loader as any).documents as Map<string, unknown>).keys()]
    const built = loader.build()
    return { load: async (url: string) => built(url), urls }
  })()
  return staticLoaderPromise
}

/** The context URLs the external verifier accepts (for documentation and tests). */
export async function bundledContextUrls(): Promise<string[]> {
  return (await staticContexts()).urls
}

const contextsBySuite: Record<string, string> = {
  Ed25519VerificationKey2020: 'https://w3id.org/security/suites/ed25519-2020/v1',
  Multikey: 'https://w3id.org/security/multikey/v1',
}

/** The node a DID URL names inside its DID document, in its own context. */
export function didDocumentNode(document: any, id: string) {
  const relations = ['verificationMethod', 'assertionMethod', 'authentication', 'capabilityInvocation',
    'capabilityDelegation', 'keyAgreement']
  for (const relation of relations) {
    const entries = [].concat(document?.[relation] || [])
    const match = entries.find((entry: any) => entry && typeof entry === 'object' && entry.id === id)
    if (match) {
      const context = contextsBySuite[(match as any).type] || document['@context']
      return { '@context': structuredClone(context), ...structuredClone(match) }
    }
  }
  throw new Error(`The DID document has no entry ${id}`)
}

let didKeyDriverPromise: Promise<any> | undefined
function didKeyDriver() {
  didKeyDriverPromise ??= (async () => {
    const didKey = await import('@digitalcredentials/did-method-key')
    const Ed25519Multikey = await import('@digitalbazaar/ed25519-multikey')
    const EcdsaMultikey = await import('@digitalbazaar/ecdsa-multikey')
    const driver = didKey.driver()
    driver.use({ multibaseMultikeyHeader: 'z6Mk', fromMultibase: Ed25519Multikey.from })
    // P-256 (zDna) and P-384 (z82L) keys: ecdsa-sd-2023 / ecdsa-rdfc-2019.
    for (const header of ['zDna', 'z82L']) driver.use({ multibaseMultikeyHeader: header, fromMultibase: EcdsaMultikey.from })
    return driver
  })()
  return didKeyDriverPromise
}

export async function externalDocumentLoader(options: ExternalLoaderOptions = {}) {
  const statics = await staticContexts()
  const fetchJson = cachedFetchJson(options.fetchJson ?? defaultFetchJson)
  const remote = new Set(options.remoteDocuments || [])
  const extra = new Map(Object.entries(options.extraContexts || {}))
  const wrap = (url: string, document: any) => ({ contextUrl: null, documentUrl: url, document })

  return async (url: string) => {
    if (typeof url !== 'string' || url.length > 2048) throw new Error('Invalid document URL')
    if (extra.has(url)) return wrap(url, structuredClone(extra.get(url)))
    if (url.startsWith('did:')) {
      const [did] = url.split('#', 1)
      const local = options.resolveLocalDid ? await options.resolveLocalDid(did) : null
      if (local) {
        if (local.id !== did) throw new Error('Local DID document does not match the DID')
        return wrap(url, url === did ? structuredClone(local) : didDocumentNode(local, url))
      }
      if (url.startsWith('did:key:')) {
        return wrap(url, await (await didKeyDriver()).get({ url }))
      }
      if (url.startsWith('did:web:')) {
        const location = didWebDocumentUrl(did)
        let document
        try {
          document = await fetchJson(location)
        } catch (error) {
          const wrapped: any = new Error(`The DID document of ${did} could not be read from ${location}: ${(error as Error).message}`)
          wrapped.cause = error
          throw wrapped
        }
        if (document?.id !== did) throw new Error(`The DID document does not describe ${did}`)
        return wrap(url, url === did ? document : didDocumentNode(document, url))
      }
      throw new Error(`Unsupported DID method: ${did.split(':').slice(0, 2).join(':')}`)
    }
    try {
      return await statics.load(url)
    } catch {
      // Not a bundled context: only the credential's own status lists may be read.
    }
    if (remote.has(url)) return wrap(url, await fetchJson(url))
    throw new Error(`Document is not in the closed list of contexts: ${url}`)
  }
}
