/**
 * Battery for the external verification switch (M1 · Ola 2, tarjeta t_ee9062db).
 *
 * Complements external-verification.test.ts (fixed vectors) and
 * safe-fetch.test.ts (the SSRF filter in isolation) with end-to-end runs of
 * verifyExternalCredential / verifyForeignCredential:
 *
 * A. Synthetic external issuers signed *inside the test* with fresh keys
 *    (eddsa-rdfc-2022, ecdsa-rdfc-2019, Ed25519Signature2020, ecdsa-sd-2023),
 *    over did:key and did:web.
 * B. Negatives per suite: altered signature, altered claim, foreign key.
 * C. Invalid or unusable DIDs.
 * D. SSRF through the real default fetcher (no injected fetchJson), with a
 *    local TCP canary that must never receive a connection.
 * E. Timeouts end to end (slow DNS, a server that never answers).
 * F. The switch: off (default) vs on, over the same matrix.
 * G. Opt-in live network checks (CERTO_LIVE_NET=1): real DNS and real HTTPS egress.
 *
 * Every test is offline unless G is enabled.
 */
import { createServer, type Server } from 'node:net'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clearExternalDocumentCache } from '../external-verification/document-loader'
import { verifyExternalCredential } from '../external-verification/verify'
import { EXTERNAL_VERIFICATION_DISABLED, verifyForeignCredential } from '../external-verification'
import * as safeFetchModule from '../external-verification/safe-fetch'

jest.setTimeout(30000)

const vector = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'ecdsa-sd-2023', name), 'utf8'))
const check = (result: any, id: string) => result.checks.find((entry: any) => entry.check === id)
const offline = jest.fn(async (url: string) => { throw new Error(`unexpected fetch ${url}`) })
const portal: any = { config: { get: () => 'https://portal.example' }, db: { query: () => ({}) } }

const previousSwitch = process.env.EXTERNAL_VERIFICATION_ENABLED
const setSwitch = (value?: string) => {
  if (value === undefined) delete process.env.EXTERNAL_VERIFICATION_ENABLED
  else process.env.EXTERNAL_VERIFICATION_ENABLED = value
}
beforeEach(() => { clearExternalDocumentCache(); offline.mockClear(); setSwitch('true') })
afterAll(() => setSwitch(previousSwitch))

// ---------------------------------------------------------------------------
// Synthetic issuers
// ---------------------------------------------------------------------------

type Suite = 'eddsa-rdfc-2022' | 'ecdsa-rdfc-2019' | 'Ed25519Signature2020' | 'ecdsa-sd-2023'

const OB3_CONTEXTS = ['https://www.w3.org/ns/credentials/v2', 'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json']

function ob3(issuer: string, extra: Record<string, any> = {}) {
  return {
    '@context': [...OB3_CONTEXTS],
    id: 'urn:uuid:0b6b0c8e-2f5c-4f4e-9b65-6b1f3c7d9a01',
    type: ['VerifiableCredential', 'OpenBadgeCredential'],
    name: 'Insignia de prueba de un emisor externo',
    issuer: { id: issuer, type: ['Profile'], name: 'Emisor externo de prueba' },
    validFrom: '2026-01-01T00:00:00Z',
    validUntil: '2036-01-01T00:00:00Z',
    credentialSubject: {
      type: ['AchievementSubject'],
      identifier: [{ type: 'IdentityObject', identityHash: 'persona@example.test', identityType: 'emailAddress', hashed: false }],
      achievement: {
        id: 'urn:uuid:5d0a4d6e-1c3b-4a8f-9e7d-2b6c8a1f0e42', type: ['Achievement'],
        name: 'Logro de prueba', description: 'Solo para pruebas automatizadas.',
        criteria: { narrative: 'Completar la tarea de prueba.' },
      },
    },
    ...extra,
  }
}

interface Issued { credential: any; did: string; didDocument?: any; didUrl?: string }

async function signingLoader() {
  const { securityLoader } = await import('@digitalcredentials/security-document-loader')
  const loader = securityLoader({ fetchRemoteContexts: false })
  const multikey = await import('@digitalbazaar/multikey-context')
  for (const [url, context] of multikey.contexts) loader.addStatic(url, context)
  const built = loader.build()
  return async (url: string) => {
    if (url.startsWith('did:')) throw new Error(`No DID resolution while signing: ${url}`)
    return built(url)
  }
}

/** Issue an OB3 credential with a brand new key pair. `web` uses a did:web
 * identifier whose document the caller serves through `fetchJson`. */
async function issue(suite: Suite, { web = false, extra = {} as Record<string, any> } = {}): Promise<Issued> {
  const { default: jsigs } = await import('@digitalcredentials/jsonld-signatures') as any
  const purpose = () => new jsigs.purposes.AssertionProofPurpose()
  const documentLoader = await signingLoader()
  const ed = suite === 'eddsa-rdfc-2022' || suite === 'Ed25519Signature2020'
  let keyPair: any
  if (ed) {
    const Ed25519Multikey = await import('@digitalbazaar/ed25519-multikey') as any
    keyPair = await Ed25519Multikey.generate()
  } else {
    const EcdsaMultikey = await import('@digitalbazaar/ecdsa-multikey') as any
    keyPair = await EcdsaMultikey.generate({ curve: 'P-256' })
  }
  const fingerprint = keyPair.publicKeyMultibase
  const did = web ? `did:web:issuer-${suite.toLowerCase()}.external.example` : `did:key:${fingerprint}`
  const vmId = web ? `${did}#key-1` : `${did}#${fingerprint}`
  keyPair.id = vmId
  keyPair.controller = did
  const credential = ob3(did, extra)

  let signed: any
  if (suite === 'Ed25519Signature2020') {
    const { Ed25519Signature2020 } = await import('@digitalcredentials/ed25519-signature-2020')
    const { Ed25519VerificationKey2020 } = await import('@digitalcredentials/ed25519-verification-key-2020') as any
    const exported = await keyPair.export({ publicKey: true, secretKey: true, includeContext: true })
    const key2020 = await Ed25519VerificationKey2020.from({
      type: 'Ed25519VerificationKey2020', id: vmId, controller: did,
      publicKeyMultibase: exported.publicKeyMultibase,
      privateKeyMultibase: exported.secretKeyMultibase,
    })
    credential['@context'] = [...credential['@context'], 'https://w3id.org/security/suites/ed25519-2020/v1']
    signed = await jsigs.sign(credential, { suite: new Ed25519Signature2020({ key: key2020 }), purpose: purpose(), documentLoader })
  } else {
    const { DataIntegrityProof } = await import('@digitalcredentials/data-integrity')
    if (suite === 'ecdsa-sd-2023') {
      const { createSignCryptosuite, createDiscloseCryptosuite } = await import('@digitalbazaar/ecdsa-sd-2023-cryptosuite') as any
      const base = await jsigs.sign(credential, {
        suite: new DataIntegrityProof({ signer: keyPair.signer(), cryptosuite: createSignCryptosuite({
          mandatoryPointers: ['/issuer', '/validFrom', '/validUntil', '/name', '/credentialSubject/type', '/credentialSubject/achievement'],
        }) }),
        purpose: purpose(), documentLoader,
      })
      signed = await jsigs.derive(base, {
        suite: new DataIntegrityProof({ cryptosuite: createDiscloseCryptosuite({ selectivePointers: ['/credentialSubject/identifier'] }) }),
        purpose: purpose(), documentLoader,
      })
    } else {
      const cryptosuite = suite === 'eddsa-rdfc-2022'
        ? (await import('@digitalcredentials/eddsa-rdfc-2022-cryptosuite')).cryptosuite
        : (await import('@interop/ecdsa-signature/ecdsa-rdfc-2019' as any)).ecdsaRdfc2019
      signed = await jsigs.sign(credential, { suite: new DataIntegrityProof({ signer: keyPair.signer(), cryptosuite }), purpose: purpose(), documentLoader })
    }
  }

  if (!web) return { credential: signed, did }
  const publicKey = suite === 'Ed25519Signature2020'
    ? { id: vmId, type: 'Ed25519VerificationKey2020', controller: did, publicKeyMultibase: fingerprint }
    : { id: vmId, type: 'Multikey', controller: did, publicKeyMultibase: fingerprint }
  const didDocument = {
    '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/multikey/v1', 'https://w3id.org/security/suites/ed25519-2020/v1'],
    id: did, verificationMethod: [publicKey], assertionMethod: [vmId],
  }
  const host = did.slice('did:web:'.length)
  return { credential: signed, did, didDocument, didUrl: `https://${host}/.well-known/did.json` }
}

const serve = (documents: Record<string, any>) => jest.fn(async (url: string) => {
  if (!(url in documents)) throw new Error(`unexpected fetch ${url}`)
  return structuredClone(documents[url])
})

const SUITES: Suite[] = ['eddsa-rdfc-2022', 'ecdsa-rdfc-2019', 'Ed25519Signature2020', 'ecdsa-sd-2023']
const PROOF_LABEL: Record<Suite, string> = {
  'eddsa-rdfc-2022': 'DataIntegrityProof/eddsa-rdfc-2022',
  'ecdsa-rdfc-2019': 'DataIntegrityProof/ecdsa-rdfc-2019',
  Ed25519Signature2020: 'Ed25519Signature2020',
  'ecdsa-sd-2023': 'DataIntegrityProof/ecdsa-sd-2023',
}

// ---------------------------------------------------------------------------
// A + B. Synthetic issuers, positive and negative, per suite
// ---------------------------------------------------------------------------

describe.each(SUITES)('A/B · emisor externo sintético con %s', suite => {
  test('did:key: verifica sin red', async () => {
    const { credential, did } = await issue(suite)
    const result = await verifyExternalCredential(credential, { fetchJson: offline })
    expect(result).toMatchObject({ verified: true, proof: PROOF_LABEL[suite], issuer: did })
    expect(offline).not.toHaveBeenCalled()
  // First test of the file: it pays the cold load of the verifier modules
  // (~1.9 s with an empty Jest cache here, several times that on a slow CI
  // runner), so it needs more than Jest's default 5 s. The others run warm.
  }, 30_000)

  test('did:web: verifica leyendo solo el documento DID del emisor', async () => {
    const { credential, didDocument, didUrl } = await issue(suite, { web: true })
    const fetchJson = serve({ [didUrl!]: didDocument })
    const result = await verifyExternalCredential(credential, { fetchJson })
    expect(result.verified).toBe(true)
    expect(new Set(fetchJson.mock.calls.map(([url]) => url))).toEqual(new Set([didUrl]))
  })

  test('firma alterada: rechazada', async () => {
    const { credential } = await issue(suite)
    const value: string = credential.proof.proofValue
    const at = Math.floor(value.length / 2)
    credential.proof.proofValue = value.slice(0, at) + (value[at] === 'A' ? 'B' : 'A') + value.slice(at + 1)
    const result = await verifyExternalCredential(credential, { fetchJson: offline })
    expect(result.verified).toBe(false)
    expect(check(result, 'proof').result).toBe('error')
  })

  test('afirmación alterada tras firmar: rechazada', async () => {
    const { credential } = await issue(suite)
    credential.credentialSubject.achievement.name = 'Logro inflado'
    const result = await verifyExternalCredential(credential, { fetchJson: offline })
    expect(result.verified).toBe(false)
    expect(check(result, 'proof').result).toBe('error')
  })

  test('emisor suplantado (did:web que publica la clave de otro): rechazada', async () => {
    const real = await issue(suite, { web: true })
    const attacker = await issue(suite, { web: true })
    // The attacker's DID document is served at the real issuer's URL.
    const fetchJson = serve({ [real.didUrl!]: { ...attacker.didDocument, id: real.did,
      verificationMethod: attacker.didDocument.verificationMethod.map((vm: any) => ({ ...vm, id: `${real.did}#key-1`, controller: real.did })),
      assertionMethod: [`${real.did}#key-1`] } })
    const result = await verifyExternalCredential(real.credential, { fetchJson })
    expect(result.verified).toBe(false)
    expect(check(result, 'proof').result).toBe('error')
  })
})

// ---------------------------------------------------------------------------
// C. Invalid DIDs
// ---------------------------------------------------------------------------

describe('C · DID inválido o inutilizable', () => {
  async function withVerificationMethod(vm: string, issuer = vm.split('#', 1)[0]) {
    const { credential } = await issue('eddsa-rdfc-2022')
    credential.proof.verificationMethod = vm
    credential.issuer.id = issuer
    return credential
  }

  test.each([
    ['método DID no soportado (did:ion)', 'did:ion:EiClkZMDxPKqC9c-umQfTkR8vvZ9JPhl_xLDI9Nfk38w5w#key-1', /Unsupported DID method: did:ion/],
    ['did:key con multibase corrupto', 'did:key:zNotAValidKey#zNotAValidKey', /Unsupported "multibaseMultikeyHeader"/],
    ['did:web con host vacío', 'did:web:#key-1', /Invalid did:web host/],
    ['did:web con path traversal', 'did:web:issuer.example:..#key-1', /Invalid did:web path/],
    ['did:web que no existe (404 simulado)', 'did:web:missing.external.example#key-1', /could not be read from https:\/\/missing\.external\.example\/\.well-known\/did\.json/],
  ])('%s: rechazada, sin excepción', async (_label, vm, message) => {
    const credential = await withVerificationMethod(vm)
    const result = await verifyExternalCredential(credential, { fetchJson: offline })
    expect(result.verified).toBe(false)
    expect(check(result, 'proof').result).toBe('error')
    expect(result.error).toMatch(message)
  })

  test('did:web cuyo documento usa un contexto fuera de la lista cerrada', async () => {
    const { credential, didDocument, didUrl } = await issue('eddsa-rdfc-2022', { web: true })
    const fetchJson = serve({ [didUrl!]: { ...didDocument, '@context': [...didDocument['@context'], 'https://evil.example/ctx.jsonld'] } })
    const result = await verifyExternalCredential(credential, { fetchJson })
    expect(result.verified).toBe(false)
    expect(result.error).toMatch(/closed list/)
  })

  test('did:web cuyo documento dice ser otro DID', async () => {
    const { credential, didDocument, didUrl } = await issue('ecdsa-sd-2023', { web: true })
    const fetchJson = serve({ [didUrl!]: { ...didDocument, id: 'did:web:otro.example' } })
    const result = await verifyExternalCredential(credential, { fetchJson })
    expect(result.verified).toBe(false)
    expect(result.error).toMatch(/does not describe/)
  })

  test('did:web sin la clave en assertionMethod', async () => {
    const { credential, didDocument, didUrl } = await issue('ecdsa-sd-2023', { web: true })
    const fetchJson = serve({ [didUrl!]: { ...didDocument, assertionMethod: [] } })
    expect((await verifyExternalCredential(credential, { fetchJson })).verified).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// D. SSRF through the real default fetcher, with a TCP canary
// ---------------------------------------------------------------------------

describe('D · SSRF: direcciones privadas bloqueadas antes de conectar', () => {
  let canary: Server
  let port = 0
  let connections = 0
  beforeAll(async () => {
    canary = createServer(socket => { connections++; socket.destroy() })
    await new Promise<void>(resolve => canary.listen(0, '127.0.0.1', resolve))
    port = (canary.address() as any).port
  })
  afterAll(() => new Promise<void>(resolve => canary.close(() => resolve())))

  const didWebTargets = () => [
    ['loopback con puerto (canario TCP)', `did:web:127.0.0.1%3A${port}`],
    ['localhost con puerto (canario TCP)', `did:web:localhost%3A${port}`],
    ['loopback', 'did:web:127.0.0.1'],
    ['red privada 10/8', 'did:web:10.0.0.8'],
    ['red privada 192.168/16', 'did:web:192.168.1.10'],
    ['metadatos de nube', 'did:web:169.254.169.254'],
    ['CGNAT / Tailscale', 'did:web:100.107.89.3'],
    ['IPv6 loopback', 'did:web:%5B%3A%3A1%5D'],
    ['IPv4 mapeada en IPv6', 'did:web:%5B%3A%3Affff%3A7f00%3A1%5D'],
    ['nombre .internal', 'did:web:vault.internal'],
    ['nombre .local', 'did:web:nas.local'],
    ['nombre de una sola etiqueta', 'did:web:intranet'],
  ]

  test('cada destino de did:web interno es rechazado y el canario no recibe conexiones', async () => {
    const network = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Network forbidden'))
    try {
      for (const [label, did] of didWebTargets()) {
        const { credential } = await issue('eddsa-rdfc-2022')
        credential.issuer.id = did
        credential.proof.verificationMethod = `${did}#key-1`
        // No fetchJson injected: the production fetcher (safeFetchJson) is used.
        const result = await verifyExternalCredential(credential)
        expect({ label, verified: result.verified }).toEqual({ label, verified: false })
        expect({ label, error: result.error }).toEqual({ label, error: expect.stringMatching(/is not public|Only the default https port/) })
      }
      expect(connections).toBe(0)
      expect(network).not.toHaveBeenCalled()
    } finally { network.mockRestore() }
  })

  test('lista de estado declarada en una IP privada: no se solicita', async () => {
    const { credential } = await issue('eddsa-rdfc-2022', {
      extra: { credentialStatus: { id: 'https://10.0.0.8/status/1#4', type: 'BitstringStatusListEntry',
        statusPurpose: 'revocation', statusListIndex: '4', statusListCredential: 'https://10.0.0.8/status/1' } },
    })
    const result = await verifyExternalCredential(credential)
    expect(result.verified).toBe(false)
    expect(check(result, 'not_revoked')).toMatchObject({ result: 'error', reason: 'unavailable', message: expect.stringMatching(/address is not public/) })
    expect(connections).toBe(0)
  })

  test('nombre público que resuelve a IP privada (rebinding): bloqueado tras DNS', async () => {
    const real = safeFetchModule.safeFetchJson
    const lookup = jest.fn(async () => [{ address: '192.168.0.20', family: 4 }])
    const spy = jest.spyOn(safeFetchModule, 'safeFetchJson').mockImplementation((url, options) => real(url, { ...options, lookup }))
    try {
      const { credential } = await issue('ecdsa-sd-2023')
      credential.issuer.id = 'did:web:looks-public.example.com'
      credential.proof.verificationMethod = 'did:web:looks-public.example.com#key-1'
      const result = await verifyExternalCredential(credential)
      expect(result.verified).toBe(false)
      expect(result.error).toMatch(/non-public address/)
      expect(lookup).toHaveBeenCalledWith('looks-public.example.com')
    } finally { spy.mockRestore() }
  })
})

// ---------------------------------------------------------------------------
// E. Timeouts end to end
// ---------------------------------------------------------------------------

describe('E · tiempos de espera', () => {
  const silentRequest = (() => {
    const req: any = new EventEmitter()
    req.destroy = () => {}
    req.end = () => {}
    return req
  })
  function wrap(options: Partial<safeFetchModule.SafeFetchOptions>) {
    const real = safeFetchModule.safeFetchJson
    return jest.spyOn(safeFetchModule, 'safeFetchJson').mockImplementation((url, given) => real(url, { ...given, ...options }))
  }

  test('servidor que acepta y nunca responde: falla limpio dentro del plazo', async () => {
    const request = jest.fn((_url: URL, options: any) => {
      const req = silentRequest()
      options.signal?.addEventListener('abort', () => req.emit('error', new Error('aborted')))
      return req
    }) as any
    const spy = wrap({ timeoutMs: 400, lookup: async () => [{ address: '93.184.216.34', family: 4 }], request })
    try {
      const { credential } = await issue('eddsa-rdfc-2022', { web: true })
      const started = Date.now()
      const result = await verifyExternalCredential(credential)
      const elapsed = Date.now() - started
      expect(result.verified).toBe(false)
      expect(result.error).toMatch(/timed out/)
      expect(elapsed).toBeLessThan(3000)
      expect(request).toHaveBeenCalledTimes(1)
    } finally { spy.mockRestore() }
  })

  test('DNS que nunca contesta: el plazo también lo cubre', async () => {
    const spy = wrap({ timeoutMs: 300, lookup: () => new Promise(() => {}) })
    try {
      const { credential } = await issue('ecdsa-sd-2023', { web: true })
      const started = Date.now()
      const result = await verifyExternalCredential(credential)
      expect(result.verified).toBe(false)
      expect(result.error).toMatch(/timed out/)
      expect(Date.now() - started).toBeLessThan(3000)
    } finally { spy.mockRestore() }
  })
})

// ---------------------------------------------------------------------------
// F. Switch off vs on over the same matrix
// ---------------------------------------------------------------------------

describe('F · interruptor EXTERNAL_VERIFICATION_ENABLED', () => {
  test.each([
    ['sin definir', undefined, false],
    ['false', 'false', false],
    ['typo «ture»', 'ture', false],
    ['true', 'true', true],
    ['on', 'on', true],
  ])('valor %s', async (_label, value, enabled) => {
    const issued = await Promise.all(SUITES.map(suite => issue(suite, { web: true })))
    const documents = Object.fromEntries(issued.map(entry => [entry.didUrl!, entry.didDocument]))
    const remote = jest.spyOn(safeFetchModule, 'safeFetchJson').mockImplementation(async url => {
      if (!(url in documents)) throw new Error(`unexpected fetch ${url}`)
      return { url, body: structuredClone(documents[url]) }
    })
    setSwitch(value)
    try {
      for (const { credential } of issued) {
        const result = await verifyForeignCredential(portal, credential)
        if (enabled) expect(result.verified).toBe(true)
        else expect(result).toMatchObject({ verified: false, code: EXTERNAL_VERIFICATION_DISABLED, proof: null })
      }
      expect(remote).toHaveBeenCalledTimes(enabled ? issued.length : 0)
    } finally { remote.mockRestore() }
  })

  test('vectores fijos (W3C y OB3 ecdsa-sd-2023): mismo contraste apagado/encendido', async () => {
    setSwitch(undefined)
    const off = await verifyForeignCredential(portal, vector('ob3-did-key-disclosed.json'))
    expect(off).toMatchObject({ verified: false, code: EXTERNAL_VERIFICATION_DISABLED })
    setSwitch('true')
    const on = await verifyForeignCredential(portal, vector('ob3-did-key-disclosed.json'))
    expect(on).toMatchObject({ verified: true, proof: 'DataIntegrityProof/ecdsa-sd-2023' })
  })
})

// ---------------------------------------------------------------------------
// G. Live network (opt-in): CERTO_LIVE_NET=1
// ---------------------------------------------------------------------------

const live = process.env.CERTO_LIVE_NET === '1' ? describe : describe.skip
live('G · red real (CERTO_LIVE_NET=1)', () => {
  test('salida HTTPS real: se lee un JSON-LD público por el fetcher seguro', async () => {
    const { url, body } = await safeFetchModule.safeFetchJson('https://www.w3.org/ns/credentials/v2', { timeoutMs: 8000 })
    expect(url).toBe('https://www.w3.org/ns/credentials/v2')
    expect(body['@context']).toBeDefined()
  })

  test('DNS real: un nombre público que resuelve a loopback (localtest.me) es bloqueado', async () => {
    await expect(safeFetchModule.safeFetchJson('https://localtest.me/did.json'))
      .rejects.toMatchObject({ code: 'blocked_address' })
  })

  test('did:web real inexistente: falla limpio por DNS', async () => {
    const { credential } = await issue('eddsa-rdfc-2022')
    credential.issuer.id = 'did:web:certo-no-existe-7f3a.example.com'
    credential.proof.verificationMethod = 'did:web:certo-no-existe-7f3a.example.com#key-1'
    const result = await verifyExternalCredential(credential)
    expect(result.verified).toBe(false)
    expect(result.error).toMatch(/could not be resolved|could not be read/)
  })
})
