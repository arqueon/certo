// Real Strapi 5 HTTP server for issuance-outcome-http.test.ts. SQLite by
// default, PostgreSQL with `TEST_DATABASE_CLIENT=postgres` plus DATABASE_*.
// The test makes individual steps fail over IPC: `sql` runs statements (used
// to install triggers), `patch` breaks what has no table of its own.
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomBytes } = require('node:crypto')

const backendDir = path.resolve(__dirname, '../../../../..')
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'certo-issuance-outcome-'))
const dbClient = process.env.TEST_DATABASE_CLIENT || 'sqlite'
const secret = () => randomBytes(16).toString('hex')

Object.assign(process.env, {
  NODE_ENV: 'production',
  ENV_PATH: path.join(tmpDir, 'absent'),
  DATABASE_CLIENT: dbClient,
  ...(dbClient === 'sqlite'
    ? { DATABASE_FILENAME: path.relative(backendDir, path.join(tmpDir, 'test.db')) }
    : { DATABASE_HOST: process.env.DATABASE_HOST || '127.0.0.1', DATABASE_SSL: process.env.DATABASE_SSL || 'false' }),
  HOST: '127.0.0.1',
  PORT: '0',
  PUBLIC_URL: 'https://certo.example.test',
  FRONTEND_URL: 'https://portal.example.test',
  ISSUER_DID_WEB_HOST: 'certo.example.test',
  ISSUER_PROFILE_NAME: 'Example Issuer',
  ISSUER_PROFILE_URL: 'https://issuer.example.test',
  ISSUER_PROFILE_IMAGE: 'https://issuer.example.test/i.png',
  APP_KEYS: `${secret()},${secret()}`,
  API_TOKEN_SALT: secret(),
  ADMIN_JWT_SECRET: secret(),
  TRANSFER_TOKEN_SALT: secret(),
  JWT_SECRET: secret(),
  ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  STRAPI_TELEMETRY_DISABLED: 'true',
  XDG_CONFIG_HOME: tmpDir,
  RATE_LIMIT_MAX: '100000',
})

fs.mkdirSync(path.join(backendDir, 'public/uploads'), { recursive: true })
const { compileStrapi, createStrapi } = require('@strapi/strapi')

let app
let shuttingDown = false
async function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  try { if (app) await app.destroy() } catch { /* teardown only */ }
  fs.rmSync(tmpDir, { recursive: true, force: true })
  process.exit(code)
}
const reply = payload => { if (process.connected) process.send(payload) }
process.on('SIGTERM', () => void shutdown())
process.on('disconnect', () => void shutdown())

async function main() {
  const context = await compileStrapi({ appDir: backendDir })
  app = await createStrapi({ ...context, autoReload: false, serveAdminPanel: false }).load()

  const broken = new Set()
  const breakable = (name, target, method) => {
    const original = target[method].bind(target)
    target[method] = async (...args) => {
      if (broken.has(name)) throw new Error(`internal detail: ${name} leak@example.test`)
      return original(...args)
    }
  }
  const email = app.plugin('email').service('email')
  email.send = async () => ({})
  breakable('email', email, 'send')
  breakable('signing', app.service('api::credential.open-badge'), 'serializeCredential')
  breakable('eventBus', app.eventBus, 'publish')
  // The write is committed and only then the caller loses the answer.
  app.documents.use(async (ctx, next) => {
    const result = await next()
    if (broken.has('lostAnswer') && ctx.uid === 'api::credential.credential' && ctx.action === 'create') {
      throw new Error('internal detail: connection terminated leak@example.test')
    }
    return result
  })

  await app.server.mount()
  await new Promise(resolve => app.server.httpServer.listen(0, '127.0.0.1', resolve))

  const role = await app.query('plugin::users-permissions.role').findOne({ where: { type: 'authenticated' } })
  const permission = { action: 'api::credential.credential.batchIssue', role: role.id }
  if (!(await app.query('plugin::users-permissions.permission').findOne({ where: permission }))) {
    await app.query('plugin::users-permissions.permission').create({ data: permission })
  }
  const users = app.plugin('users-permissions').service('user')
  const addUser = name => users.add({ username: name, email: `${name}@example.test`, password: secret(), provider: 'local', confirmed: true, blocked: false, role: role.id })
  const token = user => app.plugin('users-permissions').service('jwt').issue({ id: user.id })
  const issuer = await addUser('issuer')
  const other = await addUser('other')
  const publishedAt = new Date()
  const profile = await app.entityService.create('api::profile.profile', {
    data: { name: 'Example Issuer', email: 'org@example.test', url: 'https://issuer.example.test', profileType: 'Issuer', owner: issuer.id, publishedAt },
  })
  const achievement = await app.entityService.create('api::achievement.achievement', {
    data: { name: 'Example', description: 'd', achievementId: 'example', achievementType: 'Badge', creator: profile.id, criteria: { narrative: 'x' }, publishedAt },
  })

  process.on('message', async ({ type, id, sql, name, on, data }) => {
    if (type === 'shutdown') return shutdown()
    try {
      let result = null
      if (type === 'sql') {
        const raw = await app.db.connection.raw(sql)
        result = raw?.rows ?? raw
      } else if (type === 'patch') {
        broken[on ? 'add' : 'delete'](name)
      } else if (type === 'schedule') {
        result = (await app.entityService.create('api::scheduled-issuance.scheduled-issuance', { data })).id
      }
      reply({ id, result })
    } catch (error) {
      reply({ id, error: error.message })
    }
  })

  reply({
    type: 'ready',
    baseUrl: `http://127.0.0.1:${app.server.httpServer.address().port}`,
    tokens: { issuer: token(issuer), other: token(other) },
    issuerUserId: issuer.id,
    achievementId: achievement.id,
  })
}

main().catch(error => {
  reply({ type: 'error', message: error?.stack || String(error) })
  void shutdown(1)
})
