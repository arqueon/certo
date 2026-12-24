/**
 * What a caller is told when issuing fails, over real HTTP and a real
 * database (SQLite by default, PostgreSQL with TEST_DATABASE_CLIENT=postgres).
 * Each case makes one step fail and compares the answer with the rows that
 * are actually left: "nothing was created" must never be said of a live
 * credential, because the caller would retry and issue it twice.
 */
import { fork, type ChildProcess } from 'node:child_process'
import path from 'node:path'

const postgres = process.env.TEST_DATABASE_CLIENT === 'postgres'
const ISSUE = '/api/credentials/issue'
const BATCH = '/api/credentials/batch-issue'

let child: ChildProcess | null = null
let env: any
let sequence = 0
let people = 0

function ipc(message: Record<string, unknown>): Promise<any> {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const listen = (answer: any) => {
      if (answer?.id !== id) return
      child!.off('message', listen)
      if (answer.error) reject(new Error(answer.error))
      else resolve(answer.result)
    }
    child!.on('message', listen)
    child!.send({ ...message, id })
  })
}
const sql = (statement: string) => ipc({ type: 'sql', sql: statement })
const count = async (table: string, where = '1=1') => Number((await sql(`select count(*) as n from ${table} where ${where}`))[0].n)

/** Makes `event` on `table` fail inside the database; returns how to undo it. */
async function failOn(table: string, event: 'INSERT' | 'UPDATE', when = postgres ? 'true' : '1') {
  const message = 'internal detail leak@example.test'
  if (postgres) {
    await sql(`CREATE OR REPLACE FUNCTION outcome_fault() RETURNS trigger AS $$ BEGIN IF ${when} THEN RAISE EXCEPTION '${message}'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`)
    await sql(`CREATE TRIGGER outcome_fault BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION outcome_fault()`)
  } else {
    await sql(`CREATE TRIGGER outcome_fault BEFORE ${event} ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, '${message}'); END`)
  }
  return () => sql(`DROP TRIGGER outcome_fault${postgres ? ` ON ${table}` : ''}`)
}
async function patch(name: string) {
  await ipc({ type: 'patch', name, on: true })
  return () => ipc({ type: 'patch', name, on: false })
}
async function withoutTable(table: string) {
  await sql(`ALTER TABLE ${table} RENAME TO ${table}_away`)
  return () => sql(`ALTER TABLE ${table}_away RENAME TO ${table}`)
}

async function post(url: string, body: unknown, token: string | null = env.tokens.issuer) {
  const response = await fetch(env.baseUrl + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, text, body: text ? JSON.parse(text) : null }
}
const person = () => ({ name: 'Persona', email: `persona.${++people}@example.test` })
const request = (extra: Record<string, unknown> = {}) => ({ data: { achievementId: env.achievementId, recipient: person(), ...extra } })

/** Published rows only: a credential also keeps its draft row. */
const live = () => count('credentials', 'published_at is not null')
const signed = () => count('credentials', 'published_at is not null and signed_credential is not null')

/** Runs `act` with the fault in place and reports what it left in the database. */
async function during<T>(fault: Promise<() => Promise<unknown>> | null, act: () => Promise<T>) {
  const before = { live: await live(), signed: await signed() }
  const undo = await fault
  try {
    const answer = await act()
    return { answer, live: (await live()) - before.live, signed: (await signed()) - before.signed }
  } finally {
    await undo?.()
  }
}

function expectNoInternals(text: string) {
  expect(text).not.toMatch(/internal detail|leak@|persona\.\d+@|insert into|update "|update `|select /i)
}

describe('outcome of a failed issuance', () => {
  beforeAll(async () => {
    env = await new Promise((resolve, reject) => {
      const stderr: string[] = []
      child = fork(path.resolve(__dirname, 'issuance-outcome-http.server.cjs'), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      child.stdout?.resume()
      child.stderr?.on('data', chunk => stderr.push(chunk.toString()))
      child.on('message', (message: any) => {
        if (message?.type === 'ready') resolve(message)
        else if (message?.type === 'error') reject(new Error(message.message))
      })
      child.once('exit', code => reject(new Error(`server exited (${code}): ${stderr.join('')}`)))
    })
  }, 120_000)

  afterAll(async () => {
    const server = child
    if (!server) return
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { server.kill('SIGKILL'); resolve() }, 10_000)
      server.once('exit', () => { clearTimeout(timer); resolve() })
      if (server.connected) server.send({ type: 'shutdown' })
    })
  }, 15_000)

  test('a complete issuance keeps its answer', async () => {
    const { answer, ...left } = await during(null, () => post(ISSUE, request({ evidence: [{ name: 'E', description: 'd' }] })))
    expect(answer.status).toBe(200)
    expect(Object.keys(answer.body).sort()).toEqual(['credential', 'notification', 'openBadge'])
    expect(answer.body.notification).toEqual({ sent: true, error: null })
    expect(answer.body.openBadge.proof.type).toBe('DataIntegrityProof')
    expect(left).toEqual({ live: 1, signed: 1 })
  })

  describe('nothing was created: 4xx and credentialCreated false', () => {
    test.each<[string, () => unknown, string | RegExp]>([
      ['no data', () => ({}), 'Missing required data'],
      ['no achievement', () => ({ data: { recipient: person() } }), 'Achievement ID is required'],
      ['invalid email', () => request({ recipient: { name: 'x', email: '@@ ' } }), 'email must be a valid email'],
      ['no recipient', () => request({ recipient: {} }), 'Unable to find or create recipient profile'],
      ['invalid metadata', () => request({ subject: 'text' }), /^Metadatos: /],
      ['incomplete results', () => request({ result: [{}] }), 'result requires resultDescription'],
      ['invalid expiration date', () => request({ expirationDate: 'never' }), 'expirationDate must be a valid date'],
      ['invalid awarded date', () => request({ awardedDate: 'never' }), 'awardedDate must be a valid date'],
      ['null evidence item', () => request({ evidence: [null] }), 'evidence[0] must be an object'],
      ['evidence name that cannot be stored', () => request({ evidence: [{ name: { a: 1 } }] }), 'evidence[0].name must be a string'],
      ['evidence name that does not fit', () => request({ evidence: [{ name: 'x'.repeat(256) }] }), 'evidence[0].name must have at most 255 characters'],
      ['evidence that is not a list', () => request({ evidence: { length: 1 } }), 'evidence must be an array'],
    ])('%s', async (_name, body, message) => {
      const { answer, ...left } = await during(null, () => post(ISSUE, body()))
      expect(answer.status).toBe(400)
      expect(answer.body.error.details).toEqual({ credentialCreated: false })
      if (typeof message === 'string') expect(answer.body.error.message).toBe(message)
      else expect(answer.body.error.message).toMatch(message)
      expect(left).toEqual({ live: 0, signed: 0 })
    })

    test.each<[string, () => Promise<() => Promise<unknown>>]>([
      ['the recipient profile cannot be saved', () => failOn('profiles', 'INSERT')],
      ['the status list slot cannot be reserved', () => failOn('revocation_lists', 'UPDATE')],
      ['the achievement cannot be read', () => withoutTable('achievements')],
    ])('%s, without leaking why', async (_name, fault) => {
      const { answer, ...left } = await during(fault(), () => post(ISSUE, request()))
      expect(answer.status).toBe(400)
      expect(answer.body.error).toMatchObject({ message: 'Failed to issue credential', details: { credentialCreated: false } })
      expectNoInternals(answer.text)
      expect(left).toEqual({ live: 0, signed: 0 })
    })
  })

  test('401, 403 and 404 are the same as before', async () => {
    expect((await post(ISSUE, request(), 'not-a-token')).status).toBe(401)
    const forbidden = await post(ISSUE, request(), env.tokens.other)
    expect(forbidden.body.error).toEqual({ status: 403, name: 'ForbiddenError', message: 'Only the owner of the issuer profile can issue this achievement', details: {} })
    const missing = await post(ISSUE, request({ achievementId: 999999 }))
    expect(missing.body.error).toEqual({ status: 404, name: 'NotFoundError', message: 'Published achievement not found', details: {} })
  })

  describe('it was created but not finished: 500 and credentialCreated true', () => {
    test.each<[string, () => Promise<() => Promise<unknown>>]>([
      ['linking it to the recipient', () => failOn('profiles', 'UPDATE')],
      ['saving the evidence', () => failOn('evidences', 'INSERT')],
      ['signing it', () => patch('signing')],
      ['saving the signature', () => failOn('credentials', 'UPDATE', 'NEW.signed_credential IS NOT NULL')],
    ])('%s fails', async (_name, fault) => {
      // The profile already has an owner, so only the link updates it.
      const recipient = person()
      expect((await post(ISSUE, request({ recipient }))).status).toBe(200)
      const { answer, ...left } = await during(fault(), () => post(ISSUE, request({ recipient, evidence: [{ name: 'E' }] })))
      expect(answer.status).toBe(500)
      expect(answer.body.error.details).toEqual({ credentialCreated: true })
      expectNoInternals(answer.text)
      expect(left).toEqual({ live: 1, signed: 0 })
    })
  })

  describe('nobody can tell: 500 without credentialCreated', () => {
    test.each<[string, () => Promise<() => Promise<unknown>>, number]>([
      ['the row was committed but the answer was lost', () => patch('lostAnswer'), 1],
      ['the database refuses the row', () => failOn('credentials', 'INSERT'), 0],
    ])('%s', async (_name, fault, rows) => {
      const { answer, ...left } = await during(fault(), () => post(ISSUE, request()))
      expect(answer.status).toBe(500)
      expect(answer.body.error.details).toEqual({})
      expectNoInternals(answer.text)
      expect(left).toEqual({ live: rows, signed: 0 })
    })
  })

  describe('a finished issuance stays a success', () => {
    test.each<[string, () => Promise<() => Promise<unknown>>]>([
      ['the audit entry', () => failOn('audit_log_entries', 'INSERT')],
      ['the email', () => patch('email')],
      ['the webhooks', () => withoutTable('webhook_subscriptions')],
    ])('%s fails', async (_name, fault) => {
      const { answer, ...left } = await during(fault(), () => post(ISSUE, request()))
      expect(answer.status).toBe(200)
      expect(answer.body.openBadge.proof.type).toBe('DataIntegrityProof')
      expect(left).toEqual({ live: 1, signed: 1 })
      const id = encodeURIComponent(answer.body.credential.credentialId)
      const verified: any = await (await fetch(`${env.baseUrl}/api/credentials/${id}/verify`)).json()
      expect(verified.verified).toBe(true)
    })
  })

  describe('batch', () => {
    const batch = (recipients: unknown[]) => ({ data: { achievementId: env.achievementId, recipients } })

    test('each recipient says what was left', async () => {
      const { answer, ...left } = await during(null, () => post(BATCH, batch([{ name: 'x', email: '@@ ' }, null, person()])))
      expect(answer.status).toBe(200)
      expect(answer.body.results).toEqual([
        { success: false, recipient: '@@ ', error: 'email must be a valid email', credentialCreated: false },
        { success: false, error: 'Failed to issue credential', credentialCreated: false },
        expect.objectContaining({ success: true }),
      ])
      expect(left).toEqual({ live: 1, signed: 1 })
    })
    test('an unsigned credential is reported as created, without the reason', async () => {
      const { answer, ...left } = await during(patch('signing'), () => post(BATCH, batch([person()])))
      const [result] = answer.body.results
      expect(result).toMatchObject({ success: false, credentialCreated: true })
      expectNoInternals(result.error)
      expect(left).toEqual({ live: 1, signed: 0 })
    })
    test('an unknown outcome carries no credentialCreated', async () => {
      const { answer } = await during(patch('lostAnswer'), () => post(BATCH, batch([person()])))
      expect(answer.body.results[0].success).toBe(false)
      expect(answer.body.results[0]).not.toHaveProperty('credentialCreated')
    })
    test('the audit entry failing does not hide what was issued', async () => {
      const { answer, ...left } = await during(failOn('audit_log_entries', 'INSERT'), () => post(BATCH, batch([person()])))
      expect(answer.status).toBe(200)
      expect(answer.body.results[0].success).toBe(true)
      expect(left).toEqual({ live: 1, signed: 1 })
    })
    test('a rejected batch issues nothing', async () => {
      const { answer, ...left } = await during(null, () => post(BATCH, batch([])))
      expect(answer.status).toBe(400)
      expect(answer.body.error.details).toEqual({ credentialCreated: false })
      expect(left).toEqual({ live: 0, signed: 0 })
    })
  })

  describe('scheduled', () => {
    const schedule = async () => {
      const id = await ipc({ type: 'schedule', data: {
        status: 'pending', achievementId: env.achievementId, recipientEmail: person().email, recipientName: 'Persona',
        scheduledDate: new Date(Date.now() - 60_000).toISOString(), scheduledById: env.issuerUserId,
      } })
      return async () => (await sql(`select status, issued_credential_id, failure_reason from scheduled_issuances where id = ${id}`))[0]
    }
    const scan = () => post('/api/scheduled-issuances/run-check', {})

    test('records which credential was issued', async () => {
      const item = await schedule()
      const { answer } = await during(null, scan)
      expect(answer.body.data).toEqual({ processed: 1, issued: 1, failed: 0 })
      expect(await item()).toEqual({ status: 'issued', issued_credential_id: expect.stringMatching(/^urn:uuid:/), failure_reason: null })
    })
    test('is not issued twice when its result cannot be saved', async () => {
      const item = await schedule()
      const first = await during(failOn('scheduled_issuances', 'UPDATE', `NEW.status = 'issued'`), scan)
      expect(first.live).toBe(1)
      expect((await item()).status).toBe('failed')
      expect((await item()).failure_reason).toMatch(/Check whether the credential exists/)
      expect((await during(null, scan)).live).toBe(0)
    })
    test('issues nothing when it cannot be taken out of the queue', async () => {
      const item = await schedule()
      expect((await during(failOn('scheduled_issuances', 'UPDATE'), scan)).live).toBe(0)
      expect((await item()).status).toBe('pending')
      expect((await during(null, scan)).live).toBe(1)
    })
    test('an unfinished credential says it exists, without the reason', async () => {
      const item = await schedule()
      const { answer, live: created } = await during(patch('signing'), scan)
      expect(answer.body.data).toEqual({ processed: 1, issued: 0, failed: 1 })
      expect(created).toBe(1)
      const { status, failure_reason: reason } = await item()
      expect(status).toBe('failed')
      expect(reason).toMatch(/^The credential was created/)
      expectNoInternals(reason)
    })
  })

  describe('renew and revoke', () => {
    const issued = async () => (await post(ISSUE, request())).body.credential.id
    const revoke = (id: number) => post(`/api/credentials/${id}/revoke`, { reason: 'test' })

    test('a rejected renewal says that nothing was created', async () => {
      const id = await issued()
      const { answer, ...left } = await during(null, () => post(`/api/credentials/${id}/renew`, { newExpirationDate: 'never' }))
      expect(answer.status).toBe(400)
      expect(answer.body.error.details).toEqual({ credentialCreated: false })
      expect(left).toEqual({ live: 0, signed: 0 })
    })
    test('revoking stays a success when the audit entry or the event fail', async () => {
      for (const fault of [() => failOn('audit_log_entries', 'INSERT'), () => patch('eventBus')]) {
        const id = await issued()
        const { answer } = await during(fault(), () => revoke(id))
        expect(answer.status).toBe(200)
      }
    })
    test('revoking is an error while the status list is not updated, and can be repeated', async () => {
      const id = await issued()
      const { answer } = await during(failOn('revocation_lists', 'UPDATE'), () => revoke(id))
      expect(answer.status).toBe(500)
      expect(answer.body.error.details).toEqual({ credentialRevoked: true })
      expectNoInternals(answer.text)
      expect((await revoke(id)).status).toBe(200)
    })
  })
})
