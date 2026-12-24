/**
 * Real-HTTP integration test against a live Strapi 5 instance verifying that
 * public read routes (/api/achievements, /api/evidences, /api/endorsements,
 * single-item routes, and /api/v1/* alias) enforce query allowlists and page
 * size caps without breaking consumers or authenticated/service reads.
 */

import { fork, type ChildProcess } from 'node:child_process'
import path from 'node:path'

interface HarnessReady {
  type: 'ready'
  baseUrl: string
  tokens: {
    holder: string
    service: string
    apiToken: string
  }
  issuer: {
    id: number
    name: string
    url: string
    description: string
    did: string
    didSlug?: string
  }
  sharedImageId: number
  achievement0: { id: number; documentId: string }
  publicEvidence0: { id: number; documentId: string }
  privateEvidence: { id: number; documentId: string }
  endorsement0: { id: number; documentId: string }
  secrets: string[]
}

const SERVER_SCRIPT = path.resolve(__dirname, 'public-queries-http.server.cjs')

let child: ChildProcess | null = null
let env!: HarnessReady
let msgSeq = 0

function ipcQueries(type: 'reset-queries' | 'get-queries'): Promise<string[]> {
  return new Promise((resolve, reject) => {
    if (!child) return reject(new Error('Strapi harness not running'))
    const id = ++msgSeq
    const onMsg = (msg: any) => {
      if (msg?.type === 'queries' && msg.id === id) {
        child?.off('message', onMsg)
        resolve(msg.sql)
      }
    }
    child.on('message', onMsg)
    child.send({ type, id })
  })
}

async function getJson(urlPath: string, token?: string) {
  const res = await fetch(`${env.baseUrl}${urlPath}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  const text = await res.text()
  return {
    status: res.status,
    bytes: Buffer.byteLength(text, 'utf8'),
    text,
    body: text ? JSON.parse(text) : null,
  }
}

function assertNoPrivateData(text: string, allowPrivateEvidence = false) {
  for (const secret of env.secrets) {
    if (allowPrivateEvidence && secret === 'Evidencia Privada PQ') continue
    expect(text).not.toContain(secret)
  }
  expect(text).not.toMatch(/"email"|"telephone"|"owner"|"publicKey"|"privateKey"|"metadata0023"/)
}

describe('Public read query allowlists and pagination caps over real Strapi HTTP', () => {
  beforeAll(async () => {
    env = await new Promise<HarnessReady>((resolve, reject) => {
      const stderrChunks: string[] = []
      child = fork(SERVER_SCRIPT, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      child.stderr?.on('data', (chunk) => stderrChunks.push(chunk.toString()))
      child.on('message', (msg: any) => {
        if (msg?.type === 'ready') resolve(msg as HarnessReady)
        else if (msg?.type === 'error') reject(new Error(msg.message))
      })
      child.once('exit', (code) => {
        if (!env) reject(new Error(`Strapi test server exited (${code}): ${stderrChunks.join('')}`))
      })
    })
  }, 120_000)

  afterAll(async () => {
    if (!child) return
    const proc = child
    child = null
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill('SIGKILL')
        resolve()
      }, 10_000)
      proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      if (proc.connected) proc.send('shutdown')
      else proc.kill('SIGTERM')
    })
  }, 15_000)

  it('rejects nested image.related amplification variants on achievements (find, findOne, and /api/v1) with 0 DB queries', async () => {
    const attacks = [
      '/api/achievements?populate[image][populate][related][populate]=*&pagination[pageSize]=100',
      '/api/achievements?populate[image][populate][related][populate]=*&pagination[limit]=100',
      `/api/achievements/${env.achievement0.documentId}?populate[image][populate][related][populate]=*`,
      '/api/achievements?populate[0]=image.related&pagination[pageSize]=100',
      '/api/achievements?populate=image.related',
      '/api/achievements?populate[25]=image.related',
      '/api/achievements?populate[image][populate][related][on][api::achievement.achievement][populate]=*&pagination[pageSize]=100',
      '/api/achievements?populate=deep&pagination[pageSize]=100',
      '/api/achievements?populate[image][populate]=*',
      '/api/achievements?populate[image]=*',
      '/api/achievements?populate[image][populate][folder]=*',
      '/api/achievements?populate[creator][populate][image][populate][related][populate]=*',
      '/api/achievements?populate[0]=creator.image.related',
      '/api/achievements?populate[creator][populate][createdAchievements][populate]=*',
      '/api/v1/achievements?populate[image][populate][related][populate]=*&pagination[pageSize]=100',
    ]

    for (const url of attacks) {
      await ipcQueries('reset-queries')
      const res = await getJson(url)
      const sqls = await ipcQueries('get-queries')

      expect({ url, status: res.status }).toEqual({ url, status: 400 })
      expect(res.bytes).toBeLessThan(1024)
      expect(sqls).toEqual([])
      assertNoPrivateData(res.text)
    }
  })

  it('rejects disallowed fields, filters, and sort on relations across achievements, evidences, and endorsements', async () => {
    const blocked = [
      '/api/achievements?fields[0]=metadata0023',
      '/api/achievements?populate[image][fields][0]=related',
      '/api/achievements?populate[image][fields][0]=folderPath',
      '/api/achievements?filters[image][related][id][$gt]=0',
      '/api/achievements?filters[image][name][$eq]=insignia-compartida.png',
      '/api/achievements?sort=image.name:asc',
      '/api/achievements?sort[image][name]=asc',
      '/api/achievements?sort=creator.image.url:asc',
      '/api/achievements?pagination[limit]=-1',
      '/api/achievements?pagination[pageSize]=0',
      '/api/achievements?pagination[pageSize]=10&pagination[pageSize]=100',
      '/api/evidences?populate[image][populate][related][populate]=*&pagination[pageSize]=100',
      `/api/evidences/${env.publicEvidence0.documentId}?populate[image][populate][related][populate]=*`,
      '/api/evidences?populate[0]=image.related',
      '/api/evidences?filters[credential][id][$gt]=0',
      '/api/evidences?sort=image.name:asc',
      '/api/evidences?pagination[limit]=-1',
      '/api/endorsements?populate[endorser][populate][image][populate][related][populate]=*&pagination[pageSize]=100',
      '/api/endorsements?populate[endorser][populate][createdAchievements][populate]=*&pagination[pageSize]=100',
      `/api/endorsements/${env.endorsement0.documentId}?populate[endorser][populate][image][populate][related][populate]=*`,
      '/api/endorsements?filters[endorser][email][$contains]=emisor',
      '/api/endorsements?sort=endorser.email:asc',
      '/api/endorsements?sort[endorser][email]=asc',
      '/api/endorsements?pagination[limit]=-1',
    ]

    for (const url of blocked) {
      await ipcQueries('reset-queries')
      const res = await getJson(url)
      const sqls = await ipcQueries('get-queries')

      expect({ url, status: res.status }).toEqual({ url, status: 400 })
      expect(sqls.some((s) => s.includes('files_related_mph') || s.includes('achievements') || s.includes('evidences') || s.includes('endorsements'))).toBe(false)
      assertNoPrivateData(res.text)
    }
  })

  it('clamps pagination[pageSize] and pagination[limit] to 50 on all public collections', async () => {
    for (const route of ['/api/achievements', '/api/evidences', '/api/endorsements']) {
      const byPageSize = await getJson(`${route}?populate=*&pagination[pageSize]=100`)
      expect(byPageSize.status).toBe(200)
      expect(byPageSize.body.data).toHaveLength(50)
      expect(byPageSize.body.meta.pagination.pageSize).toBe(50)
      assertNoPrivateData(byPageSize.text)

      const byLimit = await getJson(`${route}?populate=*&pagination[limit]=100`)
      expect(byLimit.status).toBe(200)
      expect(byLimit.body.data).toHaveLength(50)
      expect(byLimit.body.meta.pagination.limit).toBe(50)
      assertNoPrivateData(byLimit.text)
    }
  })

  it('keeps consumer queries working identically for anonymous, holder JWT, service JWT, and API token callers', async () => {
    const identities: Array<[string, string | undefined]> = [
      ['anon', undefined],
      ['holder', env.tokens.holder],
      ['service', env.tokens.service],
      ['apiToken', env.tokens.apiToken],
    ]

    for (const [who, token] of identities) {
      // Frontend getBadges / CLI / MCP
      const star = await getJson('/api/achievements?populate=*', token)
      expect({ who, status: star.status }).toEqual({ who, status: 200 })
      expect(star.body.data).toHaveLength(25)
      expect(star.body.data[0].image?.url).toBe('/uploads/insignia-compartida.png')
      expect(star.body.data[0].image?.related).toBeUndefined()
      expect(star.body.data[0].criteria?.narrative).toBeTruthy()
      expect(star.body.data[0].creator).toEqual({ ...env.issuer, image: null })
      assertNoPrivateData(star.text)

      // Frontend getBadge (findOne)
      const one = await getJson(`/api/achievements/${env.achievement0.documentId}?populate=*`, token)
      expect(one.status).toBe(200)
      expect(one.body.data.id).toBe(env.achievement0.id)
      expect(one.body.data.image?.url).toBe('/uploads/insignia-compartida.png')
      expect(one.body.data.creator).toEqual({ ...env.issuer, image: null })
      assertNoPrivateData(one.text)

      // Consola comprobarCreador & imagenDeAchievement
      const creador = await getJson(
        `/api/achievements?filters[id][$eq]=${env.achievement0.id}&fields[0]=id&populate[creator][fields][0]=id`,
        token,
      )
      expect(creador.status).toBe(200)
      expect(creador.body.data[0].creator).toEqual({ id: env.issuer.id, image: null })

      const img = await getJson(
        `/api/achievements?filters[id][$eq]=${env.achievement0.id}&fields[0]=id&populate[image][fields][0]=id`,
        token,
      )
      expect(img.status).toBe(200)
      expect(img.body.data[0].image?.id).toBe(env.sharedImageId)

      // Frontend getAvailableBadges & searchBadges
      const avail = await getJson('/api/achievements?populate=*&filters[publishedAt][$notNull]=true', token)
      expect(avail.status).toBe(200)
      expect(avail.body.data.length).toBe(25)

      const search = await getJson('/api/achievements?_q=Logro&populate=*', token)
      expect(search.status).toBe(200)
      expect(search.body.data.length).toBeGreaterThan(0)

      // SDK list pagination & get
      const sdkPage = await getJson('/api/achievements?pagination[page]=2&pagination[pageSize]=10', token)
      expect(sdkPage.status).toBe(200)
      expect(sdkPage.body.data).toHaveLength(10)
      expect(sdkPage.body.meta.pagination.page).toBe(2)

      // Evidences & endorsements with populate=*
      const ev = await getJson('/api/evidences?populate=*', token)
      expect({ who, status: ev.status }).toEqual({ who, status: 200 })
      expect(ev.body.data).toHaveLength(25)
      expect(ev.body.data[0].image?.url).toBe('/uploads/insignia-compartida.png')
      expect(ev.body.data[0].image?.related).toBeUndefined()
      assertNoPrivateData(ev.text, who === 'holder')

      const end = await getJson('/api/endorsements?populate=*', token)
      expect({ who, status: end.status }).toEqual({ who, status: 200 })
      expect(end.body.data).toHaveLength(25)
      expect(end.body.data[0].endorser).toEqual({ ...env.issuer, image: null })
      assertNoPrivateData(end.text)

      const endOne = await getJson(`/api/endorsements/${env.endorsement0.documentId}?populate[endorser][populate]=*`, token)
      expect(endOne.status).toBe(200)
      expect(endOne.body.data.endorser).toEqual({
        ...env.issuer,
        image: { url: '/uploads/insignia-compartida.png' },
      })
      assertNoPrivateData(endOne.text)
    }
  })

  it('preserves evidence holder visibility filter and custom achievement routes', async () => {
    // Private evidence hidden from anonymous, visible to holder owner
    const anonPrivate = await getJson(`/api/evidences/${env.privateEvidence.documentId}?populate=*`)
    expect(anonPrivate.status).toBe(404)

    const ownerPrivate = await getJson(`/api/evidences/${env.privateEvidence.documentId}?populate=*`, env.tokens.holder)
    expect(ownerPrivate.status).toBe(200)
    expect(ownerPrivate.body.data.name).toBe('Evidencia Privada PQ')
    expect(ownerPrivate.body.data.image?.related).toBeUndefined()

    // Custom achievement routes reject bad creatorId and hide private data
    const badCreator = await getJson('/api/achievements/creator/not-a-number')
    expect(badCreator.status).toBe(400)

    const byCreator = await getJson(`/api/achievements/creator/${env.issuer.id}?populate=*`)
    expect(byCreator.status).toBe(200)
    expect(byCreator.body.data.length).toBe(65)
    assertNoPrivateData(byCreator.text)

    const withCreds = await getJson(`/api/achievements/${env.achievement0.id}/credentials`)
    expect(withCreds.status).toBe(200)
    expect(withCreds.body.data.credentials).toEqual([])
    assertNoPrivateData(withCreds.text)
  })
})
