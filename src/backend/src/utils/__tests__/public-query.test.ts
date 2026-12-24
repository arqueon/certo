import fs from 'node:fs'
import path from 'node:path'
import {
  PUBLIC_DEFAULT_PAGE_SIZE,
  PUBLIC_MAX_PAGE_SIZE,
  PUBLIC_MEDIA_FIELDS,
  achievementPublicQueryPolicy,
  endorsementPublicQueryPolicy,
  evidencePublicQueryPolicy,
  parsePublicPagination,
  preparePublicQuery,
} from '../public-query'
import { PROFILE_FIELDS } from '../public-profile'

const basePolicy = () => achievementPublicQueryPolicy()
const tramaStrapi = {
  contentType: () => ({ attributes: { name: {}, url: {}, description: {}, did: {}, didSlug: {} } }),
}

describe('preparePublicQuery — achievements', () => {
  it('accepts empty query and consumer queries without altering semantics', () => {
    expect(preparePublicQuery({}, basePolicy())).toEqual({ ok: true, query: {} })

    // consola comprobarCreador
    expect(
      preparePublicQuery(
        { filters: { id: { $eq: '5' } }, fields: ['id'], populate: { creator: { fields: ['id'] } } },
        basePolicy(),
      ),
    ).toEqual({
      ok: true,
      query: {
        filters: { id: { $eq: '5' } },
        fields: ['id'],
        populate: { creator: { fields: ['id'] } },
      },
    })

    // consola imagenDeAchievement
    expect(
      preparePublicQuery(
        { filters: { id: { $eq: '5' } }, fields: ['id'], populate: { image: { fields: ['id'] } } },
        basePolicy(),
      ),
    ).toEqual({
      ok: true,
      query: {
        filters: { id: { $eq: '5' } },
        fields: ['id'],
        populate: { image: { fields: ['id'] } },
      },
    })

    // frontend getAvailableBadges + searchBadges + MCP status=published
    const frontend = preparePublicQuery(
      {
        populate: '*',
        filters: { publishedAt: { $notNull: 'true' } },
        _q: 'arquitectura',
        status: 'published',
      },
      basePolicy(),
    )
    expect(frontend.ok).toBe(true)
    expect(frontend.query?.populate).toEqual({
      image: true,
      criteria: true,
      alignment: true,
      skills: true,
      creator: { fields: ['id', 'name', 'url', 'description', 'did'] },
    })
  })

  it('ignores locale, publicationState, and unknown top-level keys without 400 or forwarding (H3)', () => {
    const res = preparePublicQuery(
      {
        locale: 'es',
        publicationState: 'live',
        _: '1734990000',
        unknownParam: 'ignored',
        fields: ['id'],
      },
      basePolicy(),
    )
    expect(res).toEqual({ ok: true, query: { fields: ['id'] } })
  })

  it('keeps validated filters on single-item routes instead of silently discarding them (H3)', () => {
    const singleOk = preparePublicQuery(
      { populate: '*', pagination: { pageSize: '100' }, filters: { name: { $eq: 'zzz' } } },
      basePolicy(),
      { single: true },
    )
    expect(singleOk.ok).toBe(true)
    expect(singleOk.query?.pagination).toBeUndefined()
    expect(singleOk.query?.filters).toEqual({ name: { $eq: 'zzz' } })

    const singleBadFilter = preparePublicQuery(
      { filters: { creator: { email: { $eq: 'a@b.c' } } } },
      basePolicy(),
      { single: true },
    )
    expect(singleBadFilter.ok).toBe(false)
  })

  it('includes didSlug automatically when profile schema declares it (certo-trama)', () => {
    const res = preparePublicQuery({ populate: '*' }, achievementPublicQueryPolicy(tramaStrapi))
    expect(res.ok).toBe(true)
    expect(res.query?.populate.creator.fields).toContain('didSlug')

    expect(
      preparePublicQuery(
        { filters: { creator: { didSlug: { $eq: 'org-a' } } } },
        achievementPublicQueryPolicy(tramaStrapi),
      ).ok,
    ).toBe(true)

    expect(
      preparePublicQuery({ filters: { creator: { didSlug: { $eq: 'org-a' } } } }, basePolicy()).ok,
    ).toBe(false)
  })

  it('rejects populate=deep, polymorphic on, media nesting, array dot-paths, and private relations', () => {
    const blocked: Array<[string, Record<string, any>]> = [
      ['populate=deep', { populate: 'deep' }],
      ['populate=deep,5', { populate: 'deep,5' }],
      ['populate[image][populate][related][populate]=*', { populate: { image: { populate: { related: { populate: '*' } } } } }],
      ['populate[image][populate]=*', { populate: { image: { populate: '*' } } }],
      ['populate[image]=*', { populate: { image: '*' } }],
      ['populate[image][populate][folder]=*', { populate: { image: { populate: { folder: '*' } } } }],
      ['populate[0]=image.related', { populate: ['image.related'] }],
      ['populate=image,image.related', { populate: 'image,image.related' }],
      ['populate[25]=image.related (qs sparse object)', { populate: { '25': 'image.related' } }],
      ['polymorphic on under image.related', { populate: { image: { populate: { related: { on: { 'api::achievement.achievement': { populate: '*' } } } } } } }],
      ['polymorphic on at top level', { populate: { on: { 'api::achievement.achievement': '*' } } }],
      ['polymorphic on under creator', { populate: { creator: { on: { 'api::profile.profile': '*' } } } }],
      ['creator.image.related dot path', { populate: ['creator.image.related'] }],
      ['creator.image nested populate', { populate: { creator: { populate: { image: { populate: { related: '*' } } } } } }],
      ['creator.image wildcard', { populate: { creator: { populate: { image: '*' } } } }],
      ['creator.createdAchievements nested populate', { populate: { creator: { populate: { createdAchievements: { populate: '*' } } } } }],
      ['populate[credentials]=true', { populate: { credentials: 'true' } }],
      ['populate[criteria][populate]=*', { populate: { criteria: { populate: '*' } } }],
      ['populate[image][filters]', { populate: { image: { filters: { id: { $gt: 0 } } } } }],
      ['populate[creator][filters]', { populate: { creator: { filters: { email: { $eq: 'a@b.c' } } } } }],
      ['populate[creator][sort]', { populate: { creator: { sort: 'email:asc' } } }],
      ['populate[image][fields][0]=related', { populate: { image: { fields: ['related'] } } }],
      ['populate[image][fields][0]=folderPath', { populate: { image: { fields: ['folderPath'] } } }],
    ]

    for (const [label, query] of blocked) {
      const res = preparePublicQuery(query, basePolicy())
      expect({ label, ok: res.ok }).toEqual({ label, ok: false })
    }
  })

  it('preserves PR #52 narrowing for direct creator sub-fields and level-2 creator populates', () => {
    expect(
      preparePublicQuery(
        { populate: { creator: { fields: ['email', 'telephone'], populate: ['owner', 'publicKey'] } } },
        basePolicy(),
      ),
    ).toEqual({
      ok: true,
      query: { populate: { creator: { fields: ['id'] } } },
    })

    expect(
      preparePublicQuery({ populate: { creator: { populate: '*' } } }, basePolicy()),
    ).toEqual({
      ok: true,
      query: {
        populate: {
          creator: {
            fields: ['id', 'name', 'url', 'description', 'did'],
            populate: { image: { fields: ['url'] } },
          },
        },
      },
    })

    expect(
      preparePublicQuery({ populate: ['creator.owner', 'creator.publicKey'] }, basePolicy()),
    ).toEqual({
      ok: true,
      query: {
        populate: {
          creator: { fields: ['id', 'name', 'url', 'description', 'did'] },
        },
      },
    })
  })

  it('validates fields, filters (excluding JSON tags), and sort on relations (H5)', () => {
    // Allowed
    expect(preparePublicQuery({ fields: ['id', 'name', 'tags'] }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ filters: { creator: { name: { $containsi: 'org' } } } }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ filters: { $or: [{ id: { $eq: 1 } }, { name: { $eq: 'A' } }] } }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ sort: 'creator.name:asc' }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ sort: { creator: { name: 'desc' } } }, basePolicy()).ok).toBe(true)

    // Blocked (including JSON `tags` filter/sort which would 500 on PostgreSQL)
    expect(preparePublicQuery({ filters: { tags: { $contains: 'pq' } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'tags:asc' }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ fields: ['metadata0023'] }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ fields: ['credentials'] }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { image: { related: { id: { $gt: 0 } } } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { image: { name: { $eq: 'x' } } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { creator: { email: { $eq: 'x@y.z' } } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { creator: { owner: { email: { $eq: 'x@y.z' } } } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { credentials: { id: { $gt: 0 } } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'image.name:asc' }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: { image: { name: 'asc' } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'creator.email:asc' }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: { creator: { email: 'asc' } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'creator.image.url:asc' }, basePolicy()).ok).toBe(false)
  })

  it('clamps pageSize and limit to PUBLIC_MAX_PAGE_SIZE and rejects invalid/negative pagination', () => {
    expect(parsePublicPagination({ page: '2', pageSize: '100' })).toEqual({
      ok: true,
      pagination: { page: 2, pageSize: PUBLIC_MAX_PAGE_SIZE },
    })

    expect(parsePublicPagination({ start: '0', limit: '500' })).toEqual({
      ok: true,
      pagination: { start: 0, limit: PUBLIC_MAX_PAGE_SIZE },
    })

    expect(parsePublicPagination({ start: '10' })).toEqual({
      ok: true,
      pagination: { start: 10, limit: PUBLIC_DEFAULT_PAGE_SIZE },
    })

    for (const pagination of [
      { limit: '-1' },
      { limit: '0' },
      { pageSize: '0' },
      { pageSize: '-5' },
      { page: '0' },
      { start: '-1' },
      { pageSize: 'abc' },
      { pageSize: ['10', '100'] },
      { unknown: '1' },
    ]) {
      expect(parsePublicPagination(pagination).ok).toBe(false)
    }
  })
})

describe('preparePublicQuery — evidences and endorsements', () => {
  it('enforces evidence allowlist (image only, no credential, no image.related)', () => {
    expect(preparePublicQuery({ populate: '*' }, evidencePublicQueryPolicy())).toEqual({
      ok: true,
      query: { populate: { image: true } },
    })
    expect(
      preparePublicQuery({ populate: { image: { populate: { related: { populate: '*' } } } } }, evidencePublicQueryPolicy()).ok,
    ).toBe(false)
    expect(preparePublicQuery({ populate: { credential: 'true' } }, evidencePublicQueryPolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { credential: { id: { $gt: 0 } } } }, evidencePublicQueryPolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'image.name:asc' }, evidencePublicQueryPolicy()).ok).toBe(false)
  })

  it('enforces endorsement allowlist (proof + public endorser only, JSON fields excluded from filters)', () => {
    expect(preparePublicQuery({ populate: '*' }, endorsementPublicQueryPolicy())).toEqual({
      ok: true,
      query: {
        populate: {
          proof: true,
          endorser: { fields: ['id', 'name', 'url', 'description', 'did'] },
        },
      },
    })
    expect(preparePublicQuery({ filters: { type: { $contains: 'Endorsement' } } }, endorsementPublicQueryPolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { claim: { $contains: 'x' } } }, endorsementPublicQueryPolicy()).ok).toBe(false)
    expect(
      preparePublicQuery(
        { populate: { endorser: { populate: { image: { populate: { related: { populate: '*' } } } } } } },
        endorsementPublicQueryPolicy(),
      ).ok,
    ).toBe(false)
    expect(
      preparePublicQuery(
        { populate: { endorser: { populate: { createdAchievements: { populate: '*' } } } } },
        endorsementPublicQueryPolicy(),
      ).ok,
    ).toBe(false)
    expect(preparePublicQuery({ filters: { endorser: { email: { $contains: '@' } } } }, endorsementPublicQueryPolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'endorser.email:asc' }, endorsementPublicQueryPolicy()).ok).toBe(false)
  })
})

describe('schema parity with public query allowlists (H4)', () => {
  // Every attribute declared in these Strapi schemas must be accounted for:
  // either explicitly allowed by the public policy OR explicitly listed below
  // as private/excluded. Adding a new attribute to any schema fails this test
  // until the author decides whether it should be public.
  const srcRoot = path.resolve(__dirname, '../..')
  const readAttrs = (relPath: string): string[] => {
    const raw = JSON.parse(fs.readFileSync(path.join(srcRoot, relPath), 'utf8'))
    return Object.keys(raw.attributes || {}).sort()
  }

  it('accounts for every attribute on achievement, evidence, endorsement, and badge components', () => {
    const achPolicy = achievementPublicQueryPolicy()
    const achExcluded = ['credentials', 'metadata0023']
    const achAccounted = new Set([...achPolicy.scalarFields, ...Object.keys(achPolicy.populate), ...achExcluded])
    for (const attr of readAttrs('api/achievement/content-types/achievement/schema.json')) {
      expect({ model: 'achievement', attr, accounted: achAccounted.has(attr) }).toEqual({
        model: 'achievement',
        attr,
        accounted: true,
      })
    }

    const evPolicy = evidencePublicQueryPolicy()
    const evExcluded = ['credential']
    const evAccounted = new Set([...evPolicy.scalarFields, ...Object.keys(evPolicy.populate), ...evExcluded])
    for (const attr of readAttrs('api/evidence/content-types/evidence/schema.json')) {
      expect({ model: 'evidence', attr, accounted: evAccounted.has(attr) }).toEqual({
        model: 'evidence',
        attr,
        accounted: true,
      })
    }

    const endPolicy = endorsementPublicQueryPolicy()
    const endAccounted = new Set([...endPolicy.scalarFields, ...Object.keys(endPolicy.populate)])
    for (const attr of readAttrs('api/endorsement/content-types/endorsement/schema.json')) {
      expect({ model: 'endorsement', attr, accounted: endAccounted.has(attr) }).toEqual({
        model: 'endorsement',
        attr,
        accounted: true,
      })
    }

    // Badge components
    expect(readAttrs('components/badge/criteria.json')).toEqual(
      achPolicy.populate.criteria.fields.filter((f) => f !== 'id').sort(),
    )
    expect(readAttrs('components/badge/alignment.json')).toEqual(
      achPolicy.populate.alignment.fields.filter((f) => f !== 'id').sort(),
    )
    expect(readAttrs('components/badge/skill.json')).toEqual(
      achPolicy.populate.skills.fields.filter((f) => f !== 'id').sort(),
    )
    expect(readAttrs('components/badge/proof.json')).toEqual(
      endPolicy.populate.proof.fields.filter((f) => f !== 'id').sort(),
    )
  })

  it('accounts for every attribute on profile and plugin::upload.file', () => {
    const profileExcluded = [
      'email',
      'telephone',
      'image', // exposed selectively via creator/endorser.populate.image.url
      'publicKey',
      'profileType',
      'owner',
      'createdAchievements',
      'issuedCredentials',
      'receivedCredentials',
      'revocationLists',
    ]
    const profileAccounted = new Set([...PROFILE_FIELDS, ...profileExcluded])
    for (const attr of readAttrs('api/profile/content-types/profile/schema.json')) {
      expect({ model: 'profile', attr, accounted: profileAccounted.has(attr) }).toEqual({
        model: 'profile',
        attr,
        accounted: true,
      })
    }

    const uploadFile = require(path.resolve(srcRoot, '../node_modules/@strapi/upload/dist/server/content-types/file.js'))
    const fileAttrs = Object.keys(uploadFile.schema.attributes)
    const mediaExcluded = ['related', 'folder', 'folderPath']
    const mediaAccounted = new Set([...PUBLIC_MEDIA_FIELDS, ...mediaExcluded])
    for (const attr of fileAttrs) {
      expect({ model: 'plugin::upload.file', attr, accounted: mediaAccounted.has(attr) }).toEqual({
        model: 'plugin::upload.file',
        attr,
        accounted: true,
      })
    }
  })
})
