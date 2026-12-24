import {
  PUBLIC_DEFAULT_PAGE_SIZE,
  PUBLIC_MAX_PAGE_SIZE,
  achievementPublicQueryPolicy,
  endorsementPublicQueryPolicy,
  evidencePublicQueryPolicy,
  preparePublicQuery,
} from '../public-query'

const basePolicy = () => achievementPublicQueryPolicy()
const tramaStrapi = {
  contentType: () => ({ attributes: { name: {}, url: {}, description: {}, did: {}, didSlug: {} } }),
}

describe('preparePublicQuery — achievements', () => {
  it('accepts empty query and consumer queries without altering semantics', () => {
    expect(preparePublicQuery({}, basePolicy())).toEqual({ ok: true, query: {} })

    // consola comprobarCreador
    const creador = preparePublicQuery(
      { filters: { id: { $eq: '5' } }, fields: ['id'], populate: { creator: { fields: ['id'] } } },
      basePolicy(),
    )
    expect(creador).toEqual({
      ok: true,
      query: {
        filters: { id: { $eq: '5' } },
        fields: ['id'],
        populate: { creator: { fields: ['id'] } },
      },
    })

    // consola imagenDeAchievement
    const imagen = preparePublicQuery(
      { filters: { id: { $eq: '5' } }, fields: ['id'], populate: { image: { fields: ['id'] } } },
      basePolicy(),
    )
    expect(imagen).toEqual({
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

  it('includes didSlug automatically when profile schema declares it (certo-trama)', () => {
    const res = preparePublicQuery({ populate: '*' }, achievementPublicQueryPolicy(tramaStrapi))
    expect(res.ok).toBe(true)
    expect(res.query?.populate.creator.fields).toContain('didSlug')

    const filterRes = preparePublicQuery(
      { filters: { creator: { didSlug: { $eq: 'org-a' } } } },
      achievementPublicQueryPolicy(tramaStrapi),
    )
    expect(filterRes.ok).toBe(true)

    const filterOnBase = preparePublicQuery(
      { filters: { creator: { didSlug: { $eq: 'org-a' } } } },
      basePolicy(),
    )
    expect(filterOnBase.ok).toBe(false)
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
    const res1 = preparePublicQuery(
      { populate: { creator: { fields: ['email', 'telephone'], populate: ['owner', 'publicKey'] } } },
      basePolicy(),
    )
    expect(res1).toEqual({
      ok: true,
      query: { populate: { creator: { fields: ['id'] } } },
    })

    const res2 = preparePublicQuery(
      { populate: { creator: { populate: '*' } } },
      basePolicy(),
    )
    expect(res2).toEqual({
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

    const res3 = preparePublicQuery(
      { populate: ['creator.owner', 'creator.publicKey'] },
      basePolicy(),
    )
    expect(res3).toEqual({
      ok: true,
      query: {
        populate: {
          creator: { fields: ['id', 'name', 'url', 'description', 'did'] },
        },
      },
    })
  })

  it('validates fields, filters, and sort on relations', () => {
    // Allowed
    expect(preparePublicQuery({ fields: ['id', 'name'] }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ filters: { creator: { name: { $containsi: 'org' } } } }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ filters: { $or: [{ id: { $eq: 1 } }, { name: { $eq: 'A' } }] } }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ sort: 'creator.name:asc' }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ sort: { creator: { name: 'desc' } } }, basePolicy()).ok).toBe(true)

    // Blocked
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
    const clampedPage = preparePublicQuery(
      { pagination: { page: '2', pageSize: '100' } },
      basePolicy(),
    )
    expect(clampedPage).toEqual({
      ok: true,
      query: { pagination: { page: 2, pageSize: PUBLIC_MAX_PAGE_SIZE } },
    })

    const clampedLimit = preparePublicQuery(
      { pagination: { start: '0', limit: '500' } },
      basePolicy(),
    )
    expect(clampedLimit).toEqual({
      ok: true,
      query: { pagination: { start: 0, limit: PUBLIC_MAX_PAGE_SIZE } },
    })

    const startWithoutLimit = preparePublicQuery(
      { pagination: { start: '10' } },
      basePolicy(),
    )
    expect(startWithoutLimit).toEqual({
      ok: true,
      query: { pagination: { start: 10, limit: PUBLIC_DEFAULT_PAGE_SIZE } },
    })

    // Rejected pagination values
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
      expect(preparePublicQuery({ pagination }, basePolicy()).ok).toBe(false)
    }
  })

  it('strips pagination/filters/sort on single-item routes while still rejecting forbidden filters/sort', () => {
    const singleOk = preparePublicQuery(
      { populate: '*', pagination: { pageSize: '100' }, filters: { id: { $eq: 1 } } },
      basePolicy(),
      { single: true },
    )
    expect(singleOk.ok).toBe(true)
    expect(singleOk.query?.pagination).toBeUndefined()
    expect(singleOk.query?.filters).toBeUndefined()

    const singleBadFilter = preparePublicQuery(
      { filters: { creator: { email: { $eq: 'a@b.c' } } } },
      basePolicy(),
      { single: true },
    )
    expect(singleBadFilter.ok).toBe(false)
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
    expect(
      preparePublicQuery({ populate: { credential: 'true' } }, evidencePublicQueryPolicy()).ok,
    ).toBe(false)
    expect(
      preparePublicQuery({ filters: { credential: { id: { $gt: 0 } } } }, evidencePublicQueryPolicy()).ok,
    ).toBe(false)
    expect(
      preparePublicQuery({ sort: 'image.name:asc' }, evidencePublicQueryPolicy()).ok,
    ).toBe(false)
  })

  it('enforces endorsement allowlist (proof + public endorser only, no private email filter/sort or deep nesting)', () => {
    const star = preparePublicQuery({ populate: '*' }, endorsementPublicQueryPolicy())
    expect(star).toEqual({
      ok: true,
      query: {
        populate: {
          proof: true,
          endorser: { fields: ['id', 'name', 'url', 'description', 'did'] },
        },
      },
    })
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
    expect(
      preparePublicQuery({ filters: { endorser: { email: { $contains: '@' } } } }, endorsementPublicQueryPolicy()).ok,
    ).toBe(false)
    expect(
      preparePublicQuery({ sort: 'endorser.email:asc' }, endorsementPublicQueryPolicy()).ok,
    ).toBe(false)
  })
})
