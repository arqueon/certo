/**
 * Query allowlist and size caps for public Strapi content-API read routes
 * (achievements, evidences, endorsements).
 *
 * Why this exists:
 * Strapi 5's `plugin::upload.file` schema exposes a polymorphic `related`
 * (`morphToMany`) relation without `private: true`. On any public read route
 * with a media attribute (or a relation to a profile with a media attribute),
 * a nested `populate` such as:
 *   `populate[image][populate][related][populate]=*&pagination[pageSize]=100`
 * joins every entity sharing that file and recursively expands them (tens of
 * megabytes per request, seconds of CPU/DB time, and exposure of private
 * profiles sharing the media asset).
 *
 * Policy (chosen to minimize breakage for existing consumers while failing
 * closed against query amplification and relation/field abuse):
 * - Allowed `populate`: explicit per-route allowlist. Top-level `populate=*`
 *   (used by the frontend, CLI and MCP) is expanded into a flat depth-1
 *   allowlist (no nested relations under media/components, public profile
 *   fields only on `creator`/`endorser`).
 * - Disallowed `populate` (unknown/private keys, `deep`, polymorphic `on`,
 *   nested `populate`/`filters`/`sort` under media or components, depth > 2
 *   or `related` under profile relations): REJECTED with 400 before hitting DB.
 *   Direct level-2 keys on public profile relations (`creator`, `endorser`)
 *   such as `populate[creator][populate]=*` or `owner`/`publicKey` keep #52's
 *   narrowing to public profile fields (+ optional `image.url`) so existing
 *   callers/tests keep working with zero disallowed SQL queries.
 * - `fields`, `filters`, `sort`: allowlist-only per route (public scalar
 *   fields, component scalar fields where configured, and public identity
 *   fields on `creator`/`endorser`). Anything else — including filtering or
 *   sorting on `image` or private profile fields — is REJECTED with 400.
 * - `pagination`: positive `pageSize`/`limit` above `PUBLIC_MAX_PAGE_SIZE`
 *   (50) are CLAMPED to 50 (matching Strapi's own `maxLimit` behavior so SDK
 *   pagination loops keep working). Non-positive (`<= 0`, e.g. `limit=-1`),
 *   non-integer, or malformed pagination values are REJECTED with 400.
 */

export const PUBLIC_DEFAULT_PAGE_SIZE = 25
export const PUBLIC_MAX_PAGE_SIZE = 50
export const PUBLIC_MAX_SEARCH_LENGTH = 200
export const PUBLIC_MAX_FILTER_DEPTH = 6
export const PUBLIC_MAX_FILTER_NODES = 50
export const PUBLIC_MAX_IN_ITEMS = 50

export const PUBLIC_MEDIA_FIELDS = [
  'id',
  'documentId',
  'name',
  'alternativeText',
  'caption',
  'width',
  'height',
  'formats',
  'hash',
  'ext',
  'mime',
  'size',
  'url',
  'previewUrl',
  'provider',
  'provider_metadata',
  'createdAt',
  'updatedAt',
  'publishedAt',
] as const

export const PUBLIC_PROFILE_FIELDS = ['id', 'name', 'url', 'description', 'did', 'didSlug'] as const
export const PUBLIC_PROFILE_FILTER_FIELDS = ['id', 'documentId', 'name', 'did', 'didSlug'] as const

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'populate',
  'fields',
  'filters',
  'sort',
  'pagination',
  '_q',
  'status',
])

const LOGICAL_FILTER_OPERATORS = new Set(['$and', '$or', '$not'])

const LEAF_FILTER_OPERATORS = new Set([
  '$eq',
  '$eqi',
  '$ne',
  '$nei',
  '$lt',
  '$lte',
  '$gt',
  '$gte',
  '$in',
  '$notIn',
  '$contains',
  '$notContains',
  '$containsi',
  '$notContainsi',
  '$null',
  '$notNull',
  '$between',
  '$startsWith',
  '$startsWithi',
  '$endsWith',
  '$endsWithi',
])

const SORT_DIRECTIONS = new Set(['asc', 'desc'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface PublicPopulateTarget {
  kind: 'media' | 'component' | 'public-profile'
  fields: readonly string[]
}

export interface PublicQueryPolicy {
  /** Allowed top-level scalar fields for `fields` and `sort`. */
  scalarFields: readonly string[]
  /** Allowed top-level filterable scalar fields (defaults to scalarFields). */
  filterScalarFields?: readonly string[]
  /** Allowed top-level sortable scalar fields (defaults to scalarFields). */
  sortScalarFields?: readonly string[]
  /** Component attributes whose scalar fields may appear in `filters`. */
  filterComponents?: Record<string, readonly string[]>
  /** Public profile relation names (e.g. `creator`, `endorser`) allowed in `filters`/`sort`. */
  profileFilterFields?: Record<string, readonly string[]>
  /** Allowed top-level `populate` targets. */
  populate: Record<string, PublicPopulateTarget>
  /** Maximum items per page on collection reads. */
  maxPageSize?: number
}

export interface PreparePublicQueryResult {
  ok: boolean
  query?: Record<string, any>
  error?: string
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function isTruthyFlag(value: unknown): boolean {
  return value === true || value === 'true' || value === '1'
}

function isFalsyFlag(value: unknown): boolean {
  return value === false || value === 'false' || value === '0'
}

function parseStrictInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : null
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) ? parsed : null
  }
  return null
}

function splitStringList(value: unknown, label: string): { ok: boolean; items?: string[]; error?: string } {
  const rawList = Array.isArray(value) ? value : typeof value === 'string' ? [value] : null
  if (!rawList) return { ok: false, error: `Unsupported ${label} parameter` }
  const items: string[] = []
  for (const entry of rawList) {
    if (typeof entry !== 'string') return { ok: false, error: `Unsupported ${label} entry` }
    for (const part of entry.split(',')) {
      const trimmed = part.trim()
      if (!trimmed) return { ok: false, error: `Empty ${label} entry` }
      items.push(trimmed)
    }
  }
  return { ok: true, items }
}

/**
 * Resolve the public profile fields that actually exist on the running Strapi
 * instance (e.g. `didSlug` exists on certo-trama, not on base certo).
 */
export function availablePublicProfileFields(strapi?: any): string[] {
  const attrs = strapi?.contentType?.('api::profile.profile')?.attributes
  if (!attrs || typeof attrs !== 'object') {
    // Fallback when called without Strapi (e.g. unit tests): exclude optional didSlug unless present.
    return PUBLIC_PROFILE_FIELDS.filter((f) => f !== 'didSlug')
  }
  return PUBLIC_PROFILE_FIELDS.filter((f) => f === 'id' || Object.prototype.hasOwnProperty.call(attrs, f))
}

export function availablePublicProfileFilterFields(strapi?: any): string[] {
  const attrs = strapi?.contentType?.('api::profile.profile')?.attributes
  if (!attrs || typeof attrs !== 'object') {
    return PUBLIC_PROFILE_FILTER_FIELDS.filter((f) => f !== 'didSlug')
  }
  return PUBLIC_PROFILE_FILTER_FIELDS.filter(
    (f) => f === 'id' || f === 'documentId' || Object.prototype.hasOwnProperty.call(attrs, f),
  )
}

function validateFieldsList(
  rawFields: unknown,
  allowedFields: readonly string[],
  label: string,
): { ok: boolean; fields?: string[]; error?: string } {
  if (rawFields === undefined) return { ok: true }
  if (rawFields === '*') return { ok: true }
  const parsed = splitStringList(rawFields, label)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  const allowed = new Set(allowedFields)
  const unique: string[] = []
  const seen = new Set<string>()
  for (const field of parsed.items!) {
    if (field === '*') return { ok: true }
    if (!allowed.has(field)) {
      return { ok: false, error: `Field "${field}" is not allowed in ${label}` }
    }
    if (!seen.has(field)) {
      seen.add(field)
      unique.push(field)
    }
  }
  return { ok: true, fields: unique }
}

function validateLeafPopulateOption(
  name: string,
  rawOption: unknown,
  target: PublicPopulateTarget,
): { ok: boolean; option?: any; error?: string } {
  if (isFalsyFlag(rawOption)) return { ok: true, option: undefined }
  if (isTruthyFlag(rawOption)) return { ok: true, option: true }
  if (rawOption === '*') {
    return { ok: false, error: `Nested wildcard populate on "${name}" is not allowed` }
  }
  if (!isPlainObject(rawOption)) {
    return { ok: false, error: `Unsupported populate option for "${name}"` }
  }
  for (const key of Object.keys(rawOption)) {
    if (FORBIDDEN_KEYS.has(key) || key !== 'fields') {
      return { ok: false, error: `Nested populate option "${key}" on "${name}" is not allowed` }
    }
  }
  const fieldsResult = validateFieldsList(rawOption.fields, target.fields, `populate.${name}.fields`)
  if (!fieldsResult.ok) return { ok: false, error: fieldsResult.error }
  return { ok: true, option: fieldsResult.fields ? { fields: fieldsResult.fields } : true }
}

function validateProfileImageNestedOption(
  relationName: string,
  rawImageOpt: unknown,
): { ok: boolean; includeImage?: boolean; error?: string } {
  if (isFalsyFlag(rawImageOpt)) return { ok: true, includeImage: false }
  if (isTruthyFlag(rawImageOpt)) return { ok: true, includeImage: true }
  if (rawImageOpt === '*') {
    return { ok: false, error: `Nested wildcard populate on "${relationName}.image" is not allowed` }
  }
  if (!isPlainObject(rawImageOpt)) {
    return { ok: false, error: `Unsupported populate option for "${relationName}.image"` }
  }
  for (const key of Object.keys(rawImageOpt)) {
    if (FORBIDDEN_KEYS.has(key) || key !== 'fields') {
      return { ok: false, error: `Nested populate option "${key}" on "${relationName}.image" is not allowed` }
    }
  }
  const fieldsResult = validateFieldsList(rawImageOpt.fields, ['id', 'url'], `populate.${relationName}.image.fields`)
  if (!fieldsResult.ok) return { ok: false, error: fieldsResult.error }
  return { ok: true, includeImage: true }
}

function validateProfilePopulateOption(
  name: string,
  rawOption: unknown,
  target: PublicPopulateTarget,
): { ok: boolean; option?: any; error?: string } {
  const defaultFields = [...target.fields]
  if (isFalsyFlag(rawOption)) return { ok: true, option: undefined }
  if (isTruthyFlag(rawOption)) {
    return { ok: true, option: { fields: defaultFields } }
  }
  if (rawOption === '*') {
    return {
      ok: true,
      option: {
        fields: defaultFields,
        populate: { image: { fields: ['url'] } },
      },
    }
  }
  if (!isPlainObject(rawOption)) {
    return { ok: false, error: `Unsupported populate option for "${name}"` }
  }

  // Only `fields` and `populate` are permitted inside a profile relation;
  // `filters`, `sort`, `on`, `pagination`, etc. are rejected.
  for (const key of Object.keys(rawOption)) {
    if (FORBIDDEN_KEYS.has(key) || (key !== 'fields' && key !== 'populate')) {
      return { ok: false, error: `Nested option "${key}" on "${name}" is not allowed` }
    }
  }

  let fields: string[] = defaultFields
  if (rawOption.fields !== undefined && rawOption.fields !== '*') {
    const parsed = splitStringList(rawOption.fields, `populate.${name}.fields`)
    if (!parsed.ok) return { ok: false, error: parsed.error }
    const allowed = new Set(target.fields)
    // Preserve PR #52 behavior: private profile fields requested on `creator`
    // (e.g. email, telephone) are narrowed to the public allowlist (falling back
    // to ['id']) rather than breaking callers, while never selecting private data.
    const kept = Array.from(new Set(parsed.items!.filter((f) => allowed.has(f))))
    fields = kept.length ? kept : ['id']
  }

  let includeImage = false
  if (rawOption.populate !== undefined && !isFalsyFlag(rawOption.populate)) {
    const nested = rawOption.populate
    if (nested === '*' || isTruthyFlag(nested)) {
      includeImage = true
    } else if (typeof nested === 'string' || Array.isArray(nested)) {
      const parsed = splitStringList(nested, `populate.${name}.populate`)
      if (!parsed.ok) return { ok: false, error: parsed.error }
      for (const item of parsed.items!) {
        if (item.includes('.') || item === 'related' || item === 'on') {
          return { ok: false, error: `Nested populate "${item}" on "${name}" is not allowed` }
        }
        if (item === '*' || item === 'image') includeImage = true
      }
    } else if (isPlainObject(nested)) {
      for (const [nestedKey, nestedVal] of Object.entries(nested)) {
        if (FORBIDDEN_KEYS.has(nestedKey) || nestedKey === 'related' || nestedKey === 'on') {
          return { ok: false, error: `Nested populate "${nestedKey}" on "${name}" is not allowed` }
        }
        if (nestedKey === 'image') {
          const imgRes = validateProfileImageNestedOption(name, nestedVal)
          if (!imgRes.ok) return { ok: false, error: imgRes.error }
          includeImage = Boolean(imgRes.includeImage)
        } else {
          // Reject depth-3 nesting or polymorphic fragments under any other key
          // (e.g. `endorser.createdAchievements.populate=*` or `on`), while
          // safely dropping flat depth-2 non-public keys (e.g. `owner: true`)
          // so PR #52's narrowing remains intact.
          if (isPlainObject(nestedVal) && ('populate' in nestedVal || 'on' in nestedVal || 'filters' in nestedVal || 'sort' in nestedVal)) {
            return { ok: false, error: `Nested populate under "${name}.${nestedKey}" is not allowed` }
          }
        }
      }
    } else {
      return { ok: false, error: `Unsupported nested populate on "${name}"` }
    }
  }

  return {
    ok: true,
    option: {
      fields,
      ...(includeImage ? { populate: { image: { fields: ['url'] } } } : {}),
    },
  }
}

function expandWildcardPopulate(policy: PublicQueryPolicy): Record<string, any> {
  const expanded: Record<string, any> = {}
  for (const [key, target] of Object.entries(policy.populate)) {
    expanded[key] = target.kind === 'public-profile'
      ? { fields: [...target.fields] }
      : true
  }
  return expanded
}

function mergePopulateOption(existing: any, incoming: any): any {
  if (incoming === undefined) return existing
  if (existing === undefined) return incoming
  if (isPlainObject(existing) && isPlainObject(incoming)) {
    return {
      ...existing,
      ...incoming,
      ...(existing.populate || incoming.populate
        ? { populate: { ...(existing.populate || {}), ...(incoming.populate || {}) } }
        : {}),
    }
  }
  return incoming
}

function validatePopulate(
  rawPopulate: unknown,
  policy: PublicQueryPolicy,
): { ok: boolean; populate?: Record<string, any>; error?: string } {
  if (rawPopulate === undefined || isFalsyFlag(rawPopulate)) return { ok: true }

  if (rawPopulate === '*' || isTruthyFlag(rawPopulate)) {
    return { ok: true, populate: expandWildcardPopulate(policy) }
  }

  if (typeof rawPopulate === 'string' || Array.isArray(rawPopulate)) {
    const parsed = splitStringList(rawPopulate, 'populate')
    if (!parsed.ok) return { ok: false, error: parsed.error }
    const result: Record<string, any> = {}
    for (const rawEntry of parsed.items!) {
      if (rawEntry === '*') {
        Object.assign(result, expandWildcardPopulate(policy))
        continue
      }
      const segments = rawEntry.split('.')
      if (segments.some((s) => !s || FORBIDDEN_KEYS.has(s))) {
        return { ok: false, error: `Invalid populate path "${rawEntry}"` }
      }
      const [root, second, ...rest] = segments
      const target = policy.populate[root]
      if (!target) {
        return { ok: false, error: `Populate target "${root}" is not allowed` }
      }
      if (segments.length === 1) {
        const defaultOpt = target.kind === 'public-profile' ? { fields: [...target.fields] } : true
        result[root] = mergePopulateOption(result[root], defaultOpt)
        continue
      }
      if (target.kind !== 'public-profile') {
        return { ok: false, error: `Nested populate "${rawEntry}" is not allowed` }
      }
      if (rest.length > 0 || second === 'related' || second === 'on') {
        return { ok: false, error: `Nested populate "${rawEntry}" is not allowed` }
      }
      const nextOpt = second === 'image' || second === '*'
        ? { fields: [...target.fields], populate: { image: { fields: ['url'] } } }
        : { fields: [...target.fields] }
      result[root] = mergePopulateOption(result[root], nextOpt)
    }
    return Object.keys(result).length ? { ok: true, populate: result } : { ok: true }
  }

  if (isPlainObject(rawPopulate)) {
    const result: Record<string, any> = {}
    for (const [key, value] of Object.entries(rawPopulate)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return { ok: false, error: `Invalid populate key "${key}"` }
      }
      if (key === 'on') {
        return { ok: false, error: 'Polymorphic "on" populate is not allowed' }
      }
      const target = policy.populate[key]
      if (!target) {
        return { ok: false, error: `Populate target "${key}" is not allowed` }
      }
      const optRes = target.kind === 'public-profile'
        ? validateProfilePopulateOption(key, value, target)
        : validateLeafPopulateOption(key, value, target)
      if (!optRes.ok) return { ok: false, error: optRes.error }
      if (optRes.option !== undefined) {
        result[key] = optRes.option
      }
    }
    return Object.keys(result).length ? { ok: true, populate: result } : { ok: true }
  }

  return { ok: false, error: 'Unsupported populate parameter' }
}

function validateLeafFilterValue(
  value: unknown,
  depth: number,
  state: { nodes: number },
): { ok: boolean; error?: string } {
  state.nodes += 1
  if (state.nodes > PUBLIC_MAX_FILTER_NODES) {
    return { ok: false, error: 'Filter query exceeds maximum complexity' }
  }
  if (depth > PUBLIC_MAX_FILTER_DEPTH) {
    return { ok: false, error: 'Filter query exceeds maximum nesting depth' }
  }
  if (value === null || isPrimitive(value)) return { ok: true }
  if (!isPlainObject(value)) return { ok: false, error: 'Unsupported filter value' }

  const entries = Object.entries(value)
  if (!entries.length) return { ok: true }

  for (const [op, opVal] of entries) {
    if (FORBIDDEN_KEYS.has(op)) return { ok: false, error: 'Invalid filter operator' }
    if (LOGICAL_FILTER_OPERATORS.has(op)) {
      if (op === '$not') {
        const res = validateLeafFilterValue(opVal, depth + 1, state)
        if (!res.ok) return res
      } else {
        if (!Array.isArray(opVal) || opVal.length > PUBLIC_MAX_IN_ITEMS) {
          return { ok: false, error: `Operator "${op}" expects a bounded array` }
        }
        for (const item of opVal) {
          const res = validateLeafFilterValue(item, depth + 1, state)
          if (!res.ok) return res
        }
      }
      continue
    }
    if (!LEAF_FILTER_OPERATORS.has(op)) {
      return { ok: false, error: `Unsupported filter operator "${op}"` }
    }
    if (op === '$in' || op === '$notIn' || op === '$between') {
      if (!Array.isArray(opVal) || opVal.length > PUBLIC_MAX_IN_ITEMS || !opVal.every((v) => v === null || isPrimitive(v))) {
        return { ok: false, error: `Operator "${op}" expects a bounded list of scalar values` }
      }
      if (op === '$between' && opVal.length !== 2) {
        return { ok: false, error: 'Operator "$between" expects exactly two values' }
      }
    } else if (opVal !== null && !isPrimitive(opVal)) {
      return { ok: false, error: `Operator "${op}" expects a scalar value` }
    }
  }
  return { ok: true }
}

function validateNestedFilterFields(
  node: unknown,
  allowedFields: Set<string>,
  containerName: string,
  depth: number,
  state: { nodes: number },
): { ok: boolean; error?: string } {
  state.nodes += 1
  if (state.nodes > PUBLIC_MAX_FILTER_NODES) {
    return { ok: false, error: 'Filter query exceeds maximum complexity' }
  }
  if (depth > PUBLIC_MAX_FILTER_DEPTH) {
    return { ok: false, error: 'Filter query exceeds maximum nesting depth' }
  }
  if (!isPlainObject(node)) {
    return { ok: false, error: `Unsupported filter on "${containerName}"` }
  }
  for (const [key, value] of Object.entries(node)) {
    if (FORBIDDEN_KEYS.has(key)) return { ok: false, error: 'Invalid filter key' }
    if (LOGICAL_FILTER_OPERATORS.has(key)) {
      if (key === '$not') {
        const res = validateNestedFilterFields(value, allowedFields, containerName, depth + 1, state)
        if (!res.ok) return res
      } else {
        if (!Array.isArray(value) || value.length > PUBLIC_MAX_IN_ITEMS) {
          return { ok: false, error: `Operator "${key}" on "${containerName}" expects a bounded array` }
        }
        for (const item of value) {
          const res = validateNestedFilterFields(item, allowedFields, containerName, depth + 1, state)
          if (!res.ok) return res
        }
      }
      continue
    }
    if (!allowedFields.has(key)) {
      return { ok: false, error: `Filtering on "${containerName}.${key}" is not allowed` }
    }
    const leafRes = validateLeafFilterValue(value, depth + 1, state)
    if (!leafRes.ok) return leafRes
  }
  return { ok: true }
}

function validateFilters(
  rawFilters: unknown,
  policy: PublicQueryPolicy,
): { ok: boolean; error?: string } {
  if (rawFilters === undefined) return { ok: true }
  const scalarAllowed = new Set(policy.filterScalarFields ?? policy.scalarFields)
  const componentAllowed = new Map(
    Object.entries(policy.filterComponents ?? {}).map(([k, v]) => [k, new Set(v)]),
  )
  const profileAllowed = new Map(
    Object.entries(policy.profileFilterFields ?? {}).map(([k, v]) => [k, new Set(v)]),
  )
  const state = { nodes: 0 }

  const walk = (node: unknown, depth: number): { ok: boolean; error?: string } => {
    state.nodes += 1
    if (state.nodes > PUBLIC_MAX_FILTER_NODES) {
      return { ok: false, error: 'Filter query exceeds maximum complexity' }
    }
    if (depth > PUBLIC_MAX_FILTER_DEPTH) {
      return { ok: false, error: 'Filter query exceeds maximum nesting depth' }
    }
    if (!isPlainObject(node)) {
      return { ok: false, error: 'Filters must be an object' }
    }
    for (const [key, value] of Object.entries(node)) {
      if (FORBIDDEN_KEYS.has(key)) return { ok: false, error: 'Invalid filter key' }
      if (LOGICAL_FILTER_OPERATORS.has(key)) {
        if (key === '$not') {
          const res = walk(value, depth + 1)
          if (!res.ok) return res
        } else {
          if (!Array.isArray(value) || value.length > PUBLIC_MAX_IN_ITEMS) {
            return { ok: false, error: `Operator "${key}" expects a bounded array` }
          }
          for (const item of value) {
            const res = walk(item, depth + 1)
            if (!res.ok) return res
          }
        }
        continue
      }
      if (scalarAllowed.has(key)) {
        const leafRes = validateLeafFilterValue(value, depth + 1, state)
        if (!leafRes.ok) return leafRes
        continue
      }
      const compFields = componentAllowed.get(key)
      if (compFields) {
        const compRes = validateNestedFilterFields(value, compFields, key, depth + 1, state)
        if (!compRes.ok) return compRes
        continue
      }
      const profFields = profileAllowed.get(key)
      if (profFields) {
        const profRes = validateNestedFilterFields(value, profFields, key, depth + 1, state)
        if (!profRes.ok) return profRes
        continue
      }
      return { ok: false, error: `Filtering on "${key}" is not allowed` }
    }
    return { ok: true }
  }

  return walk(rawFilters, 0)
}

function validateSort(
  rawSort: unknown,
  policy: PublicQueryPolicy,
): { ok: boolean; error?: string } {
  if (rawSort === undefined) return { ok: true }
  const scalarAllowed = new Set(policy.sortScalarFields ?? policy.scalarFields)
  const profileAllowed = new Map(
    Object.entries(policy.profileFilterFields ?? {}).map(([k, v]) => [k, new Set(v)]),
  )

  const validateSortString = (entry: string): { ok: boolean; error?: string } => {
    const parts = entry.split(',').map((p) => p.trim())
    for (const part of parts) {
      if (!part) return { ok: false, error: 'Empty sort entry' }
      const colonParts = part.split(':')
      if (colonParts.length > 2) return { ok: false, error: `Invalid sort entry "${part}"` }
      const [rawField, rawDir] = colonParts
      if (rawDir !== undefined && !SORT_DIRECTIONS.has(rawDir.trim().toLowerCase())) {
        return { ok: false, error: `Invalid sort direction "${rawDir}"` }
      }
      const segments = rawField.trim().split('.')
      if (segments.some((s) => !s || FORBIDDEN_KEYS.has(s))) {
        return { ok: false, error: `Invalid sort field "${rawField}"` }
      }
      if (segments.length === 1) {
        if (!scalarAllowed.has(segments[0])) {
          return { ok: false, error: `Sorting on "${segments[0]}" is not allowed` }
        }
      } else if (segments.length === 2) {
        const profFields = profileAllowed.get(segments[0])
        if (!profFields || !profFields.has(segments[1])) {
          return { ok: false, error: `Sorting on "${segments[0]}.${segments[1]}" is not allowed` }
        }
      } else {
        return { ok: false, error: `Nested sort "${rawField}" is not allowed` }
      }
    }
    return { ok: true }
  }

  const validateSortObject = (obj: Record<string, any>): { ok: boolean; error?: string } => {
    const entries = Object.entries(obj)
    if (!entries.length) return { ok: true }
    for (const [key, val] of entries) {
      if (FORBIDDEN_KEYS.has(key)) return { ok: false, error: 'Invalid sort key' }
      if (typeof val === 'string') {
        if (!SORT_DIRECTIONS.has(val.trim().toLowerCase())) {
          return { ok: false, error: `Invalid sort direction "${val}"` }
        }
        if (!scalarAllowed.has(key)) {
          return { ok: false, error: `Sorting on "${key}" is not allowed` }
        }
      } else if (isPlainObject(val)) {
        const profFields = profileAllowed.get(key)
        if (!profFields) {
          return { ok: false, error: `Sorting on "${key}" is not allowed` }
        }
        for (const [subKey, subVal] of Object.entries(val)) {
          if (FORBIDDEN_KEYS.has(subKey) || !profFields.has(subKey)) {
            return { ok: false, error: `Sorting on "${key}.${subKey}" is not allowed` }
          }
          if (typeof subVal !== 'string' || !SORT_DIRECTIONS.has(subVal.trim().toLowerCase())) {
            return { ok: false, error: `Invalid sort direction on "${key}.${subKey}"` }
          }
        }
      } else {
        return { ok: false, error: `Invalid sort value for "${key}"` }
      }
    }
    return { ok: true }
  }

  const items = Array.isArray(rawSort) ? rawSort : [rawSort]
  if (items.length > 10) return { ok: false, error: 'Too many sort clauses' }
  for (const item of items) {
    if (typeof item === 'string') {
      const res = validateSortString(item)
      if (!res.ok) return res
    } else if (isPlainObject(item)) {
      const res = validateSortObject(item)
      if (!res.ok) return res
    } else {
      return { ok: false, error: 'Unsupported sort parameter' }
    }
  }
  return { ok: true }
}

function validateAndClampPagination(
  rawPagination: unknown,
  maxPageSize: number,
): { ok: boolean; pagination?: Record<string, any>; error?: string } {
  if (rawPagination === undefined) return { ok: true }
  if (!isPlainObject(rawPagination)) {
    return { ok: false, error: 'Pagination must be an object' }
  }
  const allowedKeys = new Set(['page', 'pageSize', 'start', 'limit', 'withCount'])
  const out: Record<string, any> = {}

  for (const [key, val] of Object.entries(rawPagination)) {
    if (FORBIDDEN_KEYS.has(key) || !allowedKeys.has(key)) {
      return { ok: false, error: `Unsupported pagination parameter "${key}"` }
    }
    if (key === 'withCount') {
      if (isTruthyFlag(val)) out.withCount = true
      else if (isFalsyFlag(val)) out.withCount = false
      else return { ok: false, error: 'Invalid pagination.withCount value' }
      continue
    }
    const parsed = parseStrictInt(val)
    if (parsed === null) {
      return { ok: false, error: `Invalid pagination.${key} value` }
    }
    if (key === 'start') {
      if (parsed < 0) return { ok: false, error: 'pagination.start must be >= 0' }
      out.start = parsed
    } else if (key === 'page') {
      if (parsed < 1) return { ok: false, error: 'pagination.page must be >= 1' }
      out.page = parsed
    } else if (key === 'pageSize' || key === 'limit') {
      if (parsed < 1) return { ok: false, error: `pagination.${key} must be >= 1` }
      out[key] = Math.min(parsed, maxPageSize)
    }
  }

  // If offset pagination sets `start` without `limit`, enforce default page size explicitly.
  if (out.start !== undefined && out.limit === undefined && out.pageSize === undefined) {
    out.limit = PUBLIC_DEFAULT_PAGE_SIZE
  }

  return { ok: true, pagination: out }
}

/**
 * Validate and normalize `ctx.query` for a public content-API read route.
 * Returns `{ ok: false, error }` when the query must be rejected (HTTP 400),
 * or `{ ok: true, query }` with expanded/narrowed `populate` and clamped
 * `pagination` ready for Strapi's query validator/sanitizer.
 */
export function preparePublicQuery(
  rawQuery: unknown,
  policy: PublicQueryPolicy,
  options: { single?: boolean } = {},
): PreparePublicQueryResult {
  if (rawQuery === undefined || rawQuery === null) {
    return { ok: true, query: {} }
  }
  if (!isPlainObject(rawQuery)) {
    return { ok: false, error: 'Invalid query parameters' }
  }

  for (const key of Object.keys(rawQuery)) {
    if (FORBIDDEN_KEYS.has(key) || !ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      return { ok: false, error: `Query parameter "${key}" is not allowed` }
    }
  }

  const out: Record<string, any> = {}

  if (rawQuery.status !== undefined) {
    if (typeof rawQuery.status !== 'string' || !['published', 'draft'].includes(rawQuery.status)) {
      return { ok: false, error: 'Unsupported status parameter' }
    }
    out.status = rawQuery.status
  }

  if (rawQuery._q !== undefined) {
    if (typeof rawQuery._q !== 'string' || rawQuery._q.length > PUBLIC_MAX_SEARCH_LENGTH) {
      return { ok: false, error: 'Invalid search query parameter' }
    }
    out._q = rawQuery._q
  }

  const fieldsRes = validateFieldsList(rawQuery.fields, policy.scalarFields, 'fields')
  if (!fieldsRes.ok) return { ok: false, error: fieldsRes.error }
  if (fieldsRes.fields) out.fields = fieldsRes.fields

  const filtersRes = validateFilters(rawQuery.filters, policy)
  if (!filtersRes.ok) return { ok: false, error: filtersRes.error }
  if (rawQuery.filters !== undefined && !options.single) {
    out.filters = rawQuery.filters
  }

  const sortRes = validateSort(rawQuery.sort, policy)
  if (!sortRes.ok) return { ok: false, error: sortRes.error }
  if (rawQuery.sort !== undefined && !options.single) {
    out.sort = rawQuery.sort
  }

  const populateRes = validatePopulate(rawQuery.populate, policy)
  if (!populateRes.ok) return { ok: false, error: populateRes.error }
  if (populateRes.populate) out.populate = populateRes.populate

  const maxPageSize = policy.maxPageSize ?? PUBLIC_MAX_PAGE_SIZE
  const paginationRes = validateAndClampPagination(rawQuery.pagination, maxPageSize)
  if (!paginationRes.ok) return { ok: false, error: paginationRes.error }
  if (paginationRes.pagination && !options.single) {
    out.pagination = paginationRes.pagination
  }

  return { ok: true, query: out }
}

/**
 * Create a lightweight Koa context view whose `query` is shadowed with the
 * sanitized query without invoking Koa's `ctx.query` setter (which would
 * rewrite `ctx.url` / `ctx.querystring` in access logs).
 */
export function withPreparedQuery<T extends object>(ctx: T, query: Record<string, any>): T {
  const view = Object.create(ctx)
  Object.defineProperty(view, 'query', {
    value: query,
    enumerable: true,
    configurable: true,
    writable: true,
  })
  return view
}

// ── Per-content-type policies ──────────────────────────────────────────────

export function achievementPublicQueryPolicy(strapi?: any): PublicQueryPolicy {
  const profileFields = availablePublicProfileFields(strapi)
  const profileFilterFields = availablePublicProfileFilterFields(strapi)
  return {
    scalarFields: [
      'id',
      'documentId',
      'name',
      'description',
      'achievementType',
      'tags',
      'achievementId',
      'createdAt',
      'updatedAt',
      'publishedAt',
    ],
    sortScalarFields: [
      'id',
      'documentId',
      'name',
      'description',
      'achievementType',
      'achievementId',
      'createdAt',
      'updatedAt',
      'publishedAt',
    ],
    filterComponents: {
      criteria: ['narrative', 'url'],
      alignment: ['targetName', 'targetUrl', 'targetDescription', 'targetFramework', 'targetCode'],
      skills: ['skillName', 'skillDescription', 'skillUrl', 'skillType', 'level'],
    },
    profileFilterFields: {
      creator: profileFilterFields,
    },
    populate: {
      image: { kind: 'media', fields: PUBLIC_MEDIA_FIELDS },
      criteria: { kind: 'component', fields: ['id', 'narrative', 'url'] },
      alignment: {
        kind: 'component',
        fields: ['id', 'targetName', 'targetUrl', 'targetDescription', 'targetFramework', 'targetCode'],
      },
      skills: {
        kind: 'component',
        fields: ['id', 'skillName', 'skillDescription', 'skillUrl', 'skillType', 'level'],
      },
      creator: { kind: 'public-profile', fields: profileFields },
    },
    maxPageSize: PUBLIC_MAX_PAGE_SIZE,
  }
}

export function evidencePublicQueryPolicy(): PublicQueryPolicy {
  return {
    scalarFields: [
      'id',
      'documentId',
      'name',
      'description',
      'narrative',
      'genre',
      'audience',
      'url',
      'evidenceId',
      'createdAt',
      'updatedAt',
      'publishedAt',
    ],
    populate: {
      image: { kind: 'media', fields: PUBLIC_MEDIA_FIELDS },
    },
    maxPageSize: PUBLIC_MAX_PAGE_SIZE,
  }
}

export function endorsementPublicQueryPolicy(strapi?: any): PublicQueryPolicy {
  const profileFields = availablePublicProfileFields(strapi)
  const profileFilterFields = availablePublicProfileFilterFields(strapi)
  return {
    scalarFields: [
      'id',
      'documentId',
      'endorsementId',
      'type',
      'name',
      'description',
      'issuanceDate',
      'endorsedObject',
      'claim',
      'createdAt',
      'updatedAt',
      'publishedAt',
    ],
    sortScalarFields: [
      'id',
      'documentId',
      'endorsementId',
      'name',
      'description',
      'issuanceDate',
      'endorsedObject',
      'createdAt',
      'updatedAt',
      'publishedAt',
    ],
    filterComponents: {
      proof: ['type', 'created', 'verificationMethod', 'proofPurpose', 'cryptosuite'],
    },
    profileFilterFields: {
      endorser: profileFilterFields,
    },
    populate: {
      proof: {
        kind: 'component',
        fields: ['id', 'type', 'created', 'verificationMethod', 'proofPurpose', 'proofValue', 'jws', 'cryptosuite'],
      },
      endorser: { kind: 'public-profile', fields: profileFields },
    },
    maxPageSize: PUBLIC_MAX_PAGE_SIZE,
  }
}
