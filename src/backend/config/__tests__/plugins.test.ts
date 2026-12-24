import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const nodemailerProvider = require('@strapi/provider-email-nodemailer')
import pluginsConfig from '../plugins'

type EnvMap = Record<string, string | undefined>

function makeEnv(values: EnvMap) {
  const env = ((key: string, defaultValue?: unknown) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : defaultValue) as any
  env.int = (key: string, defaultValue?: number) => {
    const raw = values[key]
    return raw === undefined ? defaultValue : Number.parseInt(raw, 10)
  }
  env.bool = (key: string, defaultValue?: boolean) => {
    const raw = values[key]
    return raw === undefined ? defaultValue : raw === 'true'
  }
  return env
}

function buildEmailConfig(values: EnvMap) {
  return (pluginsConfig as any)({ env: makeEnv(values) }).email.config
}

interface CertPair {
  certPath: string
  keyPath: string
  cert: Buffer
  key: Buffer
}

function createSelfSignedCert(
  dir: string,
  name: string,
  cn: string,
  options: { san?: string; expired?: boolean } = {},
): CertPair {
  const keyPath = path.join(dir, `${name}.key.pem`)
  const certPath = path.join(dir, `${name}.cert.pem`)
  const ext = options.san ? `subjectAltName=${options.san}` : undefined

  if (!options.expired) {
    const args = [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath,
      '-out', certPath,
      '-days', '2',
      '-subj', `/CN=${cn}`,
    ]
    if (ext) args.push('-addext', ext)
    execFileSync('openssl', args, { stdio: 'ignore' })
  } else {
    const caDir = path.join(dir, `${name}-ca`)
    fs.mkdirSync(caDir, { recursive: true })
    fs.writeFileSync(path.join(caDir, 'index.txt'), '')
    fs.writeFileSync(path.join(caDir, 'serial'), '01\n')
    const cfgPath = path.join(caDir, 'openssl.cnf')
    const extSection = ext ? `\n[v3_ext]\n${ext}\nbasicConstraints=critical,CA:TRUE\n` : '\n[v3_ext]\nbasicConstraints=critical,CA:TRUE\n'
    fs.writeFileSync(
      cfgPath,
      `
[ca]
default_ca = CA_default

[CA_default]
dir = ${caDir}
database = $dir/index.txt
new_certs_dir = $dir
certificate = ${certPath}
serial = $dir/serial
private_key = ${keyPath}
default_md = sha256
policy = policy_any
unique_subject = no
copy_extensions = none

[policy_any]
commonName = supplied
${extSection}`,
    )
    const csrPath = path.join(dir, `${name}.csr`)
    execFileSync('openssl', ['genrsa', '-out', keyPath, '2048'], { stdio: 'ignore' })
    execFileSync('openssl', ['req', '-new', '-key', keyPath, '-subj', `/CN=${cn}`, '-out', csrPath], { stdio: 'ignore' })
    execFileSync(
      'openssl',
      [
        'ca', '-batch', '-selfsign',
        '-config', cfgPath,
        '-extensions', 'v3_ext',
        '-startdate', '20200101000000Z',
        '-enddate', '20200102000000Z',
        '-in', csrPath,
        '-out', certPath,
      ],
      { stdio: 'ignore' },
    )
  }

  return {
    certPath,
    keyPath,
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath),
  }
}

function createCaSignedServerCert(dir: string, name: string, serverCn: string, san: string) {
  const caKeyPath = path.join(dir, `${name}-ca.key.pem`)
  const caCertPath = path.join(dir, `${name}-ca.cert.pem`)
  const srvKeyPath = path.join(dir, `${name}-srv.key.pem`)
  const srvCsrPath = path.join(dir, `${name}-srv.csr`)
  const srvCertPath = path.join(dir, `${name}-srv.cert.pem`)
  const extPath = path.join(dir, `${name}-srv.ext`)

  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', caKeyPath,
      '-out', caCertPath,
      '-days', '2',
      '-subj', `/CN=${name}-root-ca`,
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ],
    { stdio: 'ignore' },
  )
  execFileSync('openssl', ['genrsa', '-out', srvKeyPath, '2048'], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-new', '-key', srvKeyPath, '-subj', `/CN=${serverCn}`, '-out', srvCsrPath], { stdio: 'ignore' })
  fs.writeFileSync(extPath, `basicConstraints=CA:FALSE\nsubjectAltName=${san}\n`)
  execFileSync(
    'openssl',
    [
      'x509', '-req',
      '-in', srvCsrPath,
      '-CA', caCertPath,
      '-CAkey', caKeyPath,
      '-CAcreateserial',
      '-out', srvCertPath,
      '-days', '2',
      '-extfile', extPath,
    ],
    { stdio: 'ignore' },
  )

  return {
    caCertPath,
    cert: fs.readFileSync(srvCertPath),
    key: fs.readFileSync(srvKeyPath),
  }
}

interface MockSmtpServer {
  port: number
  received: string[]
  sawTls: () => boolean
  close: () => Promise<void>
}

async function startMockSmtpServer(opts: {
  starttls?: boolean
  implicitTls?: boolean
  cert?: Buffer
  key?: Buffer
}): Promise<MockSmtpServer> {
  const received: string[] = []
  let usedTls = false
  const sockets = new Set<net.Socket>()

  function attachSmtpProtocol(socket: net.Socket, alreadyTls: boolean) {
    let buffer = ''
    let inData = false
    let dataChunks: string[] = []
    let upgraded = alreadyTls
    if (alreadyTls) usedTls = true

    const write = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`)
    }

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      if (inData) {
        const endIdx = buffer.indexOf('\r\n.\r\n')
        if (endIdx === -1) return
        dataChunks.push(buffer.slice(0, endIdx))
        buffer = buffer.slice(endIdx + 5)
        inData = false
        received.push(dataChunks.join(''))
        dataChunks = []
        write('250 2.0.0 OK')
      }

      let nl: number
      while ((nl = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 2)
        const upper = line.toUpperCase()

        if (upper.startsWith('EHLO ')) {
          const caps = ['250-mock.local']
          if (!upgraded && opts.starttls) caps.push('250-STARTTLS')
          caps.push('250-AUTH PLAIN LOGIN')
          caps.push('250 OK')
          for (const cap of caps) write(cap)
        } else if (upper.startsWith('HELO ')) {
          write('250 mock.local')
        } else if (upper === 'STARTTLS' && opts.starttls && !upgraded) {
          socket.removeListener('data', onData)
          write('220 2.0.0 Ready to start TLS')
          const tlsSocket = new tls.TLSSocket(socket, {
            isServer: true,
            key: opts.key,
            cert: opts.cert,
          })
          sockets.add(tlsSocket)
          tlsSocket.on('error', () => {
            tlsSocket.destroy()
          })
          tlsSocket.once('close', () => sockets.delete(tlsSocket))
          attachSmtpProtocol(tlsSocket, true)
          return
        } else if (upper === 'STARTTLS') {
          write('502 5.5.1 STARTTLS not supported')
        } else if (upper.startsWith('AUTH PLAIN')) {
          write('235 2.7.0 Authentication successful')
        } else if (upper.startsWith('MAIL FROM:')) {
          write('250 2.1.0 OK')
        } else if (upper.startsWith('RCPT TO:')) {
          write('250 2.1.5 OK')
        } else if (upper === 'DATA') {
          inData = true
          write('354 End data with <CR><LF>.<CR><LF>')
          if (buffer.includes('\r\n.\r\n')) {
            onData(Buffer.alloc(0))
          }
          return
        } else if (upper === 'QUIT') {
          write('221 2.0.0 Bye')
          socket.end()
          return
        } else {
          write('250 OK')
        }
      }
    }

    socket.on('data', onData)
    socket.on('error', () => {
      socket.destroy()
    })
    if (!alreadyTls) {
      write('220 mock.local ESMTP')
    }
  }

  const server = opts.implicitTls
    ? tls.createServer({ key: opts.key, cert: opts.cert }, (tlsSocket) => {
        sockets.add(tlsSocket)
        tlsSocket.once('close', () => sockets.delete(tlsSocket))
        tlsSocket.write('220 mock.local ESMTP\r\n')
        attachSmtpProtocol(tlsSocket, true)
      })
    : net.createServer((socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
        attachSmtpProtocol(socket, false)
      })

  if (opts.implicitTls) {
    server.on('tlsClientError', () => {
      // Expected on negative TLS verification tests
    })
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as net.AddressInfo

  return {
    port: address.port,
    received,
    sawTls: () => usedTls,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function sendViaConfig(envOverrides: EnvMap) {
  const emailConfig = buildEmailConfig({
    SMTP_HOST: '127.0.0.1',
    SMTP_USERNAME: 'user',
    SMTP_PASSWORD: 'secret',
    SMTP_FROM: 'sender@example.test',
    SMTP_REPLY_TO: 'sender@example.test',
    ...envOverrides,
  })
  const provider = nodemailerProvider.init(emailConfig.providerOptions, emailConfig.settings)
  return provider.send({
    to: 'recipient@example.test',
    subject: 'TLS test',
    text: 'hello over smtp',
  })
}

describe('config/plugins SMTP TLS configuration', () => {
  let tmpDir: string
  let selfSignedA: CertPair
  let selfSignedB: CertPair
  let expiredSelfSigned: CertPair
  let caSignedA: ReturnType<typeof createCaSignedServerCert>
  let caSignedB: ReturnType<typeof createCaSignedServerCert>

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'certo-smtp-tls-test-'))
    selfSignedA = createSelfSignedCert(tmpDir, 'ss-a', 'mail.internal.test', { san: 'DNS:mail.internal.test' })
    selfSignedB = createSelfSignedCert(tmpDir, 'ss-b', 'mail.internal.test', { san: 'DNS:mail.internal.test' })
    expiredSelfSigned = createSelfSignedCert(tmpDir, 'ss-expired', 'expired.internal.test', {
      san: 'DNS:expired.internal.test',
      expired: true,
    })
    caSignedA = createCaSignedServerCert(tmpDir, 'ca-a', 'mail.alpha.test', 'DNS:mail.alpha.test')
    caSignedB = createCaSignedServerCert(tmpDir, 'ca-b', 'mail.beta.test', 'DNS:mail.beta.test')
  })

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('configuration and fail-fast CA file validation', () => {
    it('leaves providerOptions unchanged (no tls property) when TLS vars are unset or blank', () => {
      const unset = buildEmailConfig({})
      expect(unset.providerOptions).not.toHaveProperty('tls')
      expect(unset.providerOptions.secure).toBe(false)
      expect(unset.providerOptions.requireTLS).toBe(false)
      expect(unset.providerOptions.ignoreTLS).toBe(false)

      const blank = buildEmailConfig({ SMTP_TLS_CA_FILE: '   ', SMTP_TLS_SERVERNAME: '' })
      expect(blank.providerOptions).not.toHaveProperty('tls')
    })

    it('never sets rejectUnauthorized', () => {
      const config = buildEmailConfig({
        SMTP_TLS_CA_FILE: selfSignedA.certPath,
        SMTP_TLS_SERVERNAME: 'mail.internal.test',
      })
      expect(config.providerOptions.tls).not.toHaveProperty('rejectUnauthorized')
    })

    it('trims env values and extracts valid PEM certificate(s) with comments and CRLF', () => {
      const bundlePath = path.join(tmpDir, 'bundle.pem')
      const crlfCertA = selfSignedA.cert.toString('utf8').replace(/\n/g, '\r\n')
      const keyNoise = fs.readFileSync(selfSignedA.keyPath, 'utf8')
      fs.writeFileSync(
        bundlePath,
        `# Institutional root\r\n${crlfCertA}\r\n# Second cert\n${selfSignedB.cert.toString('utf8')}\n${keyNoise}`,
      )

      const config = buildEmailConfig({
        SMTP_TLS_CA_FILE: `  ${bundlePath}  `,
        SMTP_TLS_SERVERNAME: '  mail.internal.test  ',
      })
      expect(config.providerOptions.tls.servername).toBe('mail.internal.test')
      expect(config.providerOptions.tls.ca).toContain('BEGIN CERTIFICATE')
      expect(config.providerOptions.tls.ca).not.toContain('PRIVATE KEY')
      expect((config.providerOptions.tls.ca.match(/BEGIN CERTIFICATE/g) ?? [])).toHaveLength(2)
    })

    it('sets only servername when SMTP_TLS_CA_FILE is not provided', () => {
      const config = buildEmailConfig({ SMTP_TLS_SERVERNAME: 'mail.example.org' })
      expect(config.providerOptions.tls).toEqual({ servername: 'mail.example.org' })
    })

    it('fails fast on missing file', () => {
      const missing = path.join(tmpDir, 'does-not-exist.pem')
      expect(() => buildEmailConfig({ SMTP_TLS_CA_FILE: missing })).toThrow(/SMTP_TLS_CA_FILE cannot be read/)
      expect(() => buildEmailConfig({ SMTP_TLS_CA_FILE: missing })).toThrow(/ENOENT/)
    })

    it('fails fast on directory path', () => {
      expect(() => buildEmailConfig({ SMTP_TLS_CA_FILE: tmpDir })).toThrow(/SMTP_TLS_CA_FILE must point to a regular file/)
    })

    it('fails fast on empty, plain-text, private-key-only, and DER binary files without leaking contents', () => {
      const emptyPath = path.join(tmpDir, 'empty.pem')
      const textPath = path.join(tmpDir, 'text.pem')
      const derPath = path.join(tmpDir, 'cert.der')
      fs.writeFileSync(emptyPath, '')
      fs.writeFileSync(textPath, 'NOT-A-CERT-SECRET-MARKER')
      execFileSync('openssl', ['x509', '-in', selfSignedA.certPath, '-outform', 'DER', '-out', derPath], { stdio: 'ignore' })

      for (const badPath of [emptyPath, textPath, selfSignedA.keyPath, derPath]) {
        expect(() => buildEmailConfig({ SMTP_TLS_CA_FILE: badPath })).toThrow(/SMTP_TLS_CA_FILE contains no PEM certificate/)
      }
      expect(() => buildEmailConfig({ SMTP_TLS_CA_FILE: textPath })).not.toThrow(/SECRET-MARKER/)
    })

    it('fails fast on truncated or corrupted PEM certificate blocks', () => {
      const truncatedPath = path.join(tmpDir, 'truncated.pem')
      const corruptedPath = path.join(tmpDir, 'corrupted.pem')
      fs.writeFileSync(
        truncatedPath,
        `${selfSignedA.cert.toString('utf8')}\n-----BEGIN CERTIFICATE-----\nMIIB`,
      )
      fs.writeFileSync(
        corruptedPath,
        '-----BEGIN CERTIFICATE-----\nNOTVALIDBASE64DATA\n-----END CERTIFICATE-----\n',
      )

      expect(() => buildEmailConfig({ SMTP_TLS_CA_FILE: truncatedPath })).toThrow(/truncated PEM certificate block/)
      expect(() => buildEmailConfig({ SMTP_TLS_CA_FILE: corruptedPath })).toThrow(/invalid X\.509 certificate/)
    })
  })

  describe('live local STARTTLS and TLS verification with nodemailer', () => {
    it('self-signed cert with another name: fails without vars, fails with only one var, succeeds with both', async () => {
      const server = await startMockSmtpServer({ starttls: true, cert: selfSignedA.cert, key: selfSignedA.key })
      try {
        await expect(sendViaConfig({ SMTP_PORT: String(server.port), SMTP_REQUIRE_TLS: 'true' })).rejects.toThrow(
          /self-signed certificate/i,
        )

        await expect(
          sendViaConfig({
            SMTP_PORT: String(server.port),
            SMTP_REQUIRE_TLS: 'true',
            SMTP_TLS_CA_FILE: selfSignedA.certPath,
          }),
        ).rejects.toThrow(/Hostname\/IP does not match certificate/i)

        await expect(
          sendViaConfig({
            SMTP_PORT: String(server.port),
            SMTP_REQUIRE_TLS: 'true',
            SMTP_TLS_SERVERNAME: 'mail.internal.test',
          }),
        ).rejects.toThrow(/self-signed certificate/i)

        await sendViaConfig({
          SMTP_PORT: String(server.port),
          SMTP_REQUIRE_TLS: 'true',
          SMTP_TLS_CA_FILE: selfSignedA.certPath,
          SMTP_TLS_SERVERNAME: 'mail.internal.test',
        })
        expect(server.sawTls()).toBe(true)
        expect(server.received).toHaveLength(1)
      } finally {
        await server.close()
      }
    })

    it('rejects a certificate different from the pinned one', async () => {
      const server = await startMockSmtpServer({ starttls: true, cert: selfSignedB.cert, key: selfSignedB.key })
      try {
        await expect(
          sendViaConfig({
            SMTP_PORT: String(server.port),
            SMTP_REQUIRE_TLS: 'true',
            SMTP_TLS_CA_FILE: selfSignedA.certPath,
            SMTP_TLS_SERVERNAME: 'mail.internal.test',
          }),
        ).rejects.toThrow(/self-signed certificate/i)
        expect(server.received).toHaveLength(0)
      } finally {
        await server.close()
      }
    })

    it('rejects a wrong SMTP_TLS_SERVERNAME', async () => {
      const server = await startMockSmtpServer({ starttls: true, cert: selfSignedA.cert, key: selfSignedA.key })
      try {
        await expect(
          sendViaConfig({
            SMTP_PORT: String(server.port),
            SMTP_REQUIRE_TLS: 'true',
            SMTP_TLS_CA_FILE: selfSignedA.certPath,
            SMTP_TLS_SERVERNAME: 'wrong.internal.test',
          }),
        ).rejects.toThrow(/Hostname\/IP does not match certificate/i)
        expect(server.received).toHaveLength(0)
      } finally {
        await server.close()
      }
    })

    it('rejects an expired certificate even when pinned via SMTP_TLS_CA_FILE', async () => {
      const server = await startMockSmtpServer({
        starttls: true,
        cert: expiredSelfSigned.cert,
        key: expiredSelfSigned.key,
      })
      try {
        await expect(
          sendViaConfig({
            SMTP_PORT: String(server.port),
            SMTP_REQUIRE_TLS: 'true',
            SMTP_TLS_CA_FILE: expiredSelfSigned.certPath,
            SMTP_TLS_SERVERNAME: 'expired.internal.test',
          }),
        ).rejects.toThrow(/certificate has expired/i)
        expect(server.received).toHaveLength(0)
      } finally {
        await server.close()
      }
    })

    it('rejects a server without STARTTLS when SMTP_REQUIRE_TLS=true', async () => {
      const server = await startMockSmtpServer({ starttls: false })
      try {
        await expect(
          sendViaConfig({
            SMTP_PORT: String(server.port),
            SMTP_REQUIRE_TLS: 'true',
            SMTP_TLS_CA_FILE: selfSignedA.certPath,
            SMTP_TLS_SERVERNAME: 'mail.internal.test',
          }),
        ).rejects.toMatchObject({ code: 'ETLS' })
        expect(server.received).toHaveLength(0)
      } finally {
        await server.close()
      }
    })

    it('allows plain SMTP without STARTTLS when variables and SMTP_REQUIRE_TLS are unset (unchanged behavior)', async () => {
      const server = await startMockSmtpServer({ starttls: false })
      try {
        await sendViaConfig({ SMTP_PORT: String(server.port) })
        expect(server.sawTls()).toBe(false)
        expect(server.received).toHaveLength(1)
      } finally {
        await server.close()
      }
    })

    it('replaces Node default CA trust store when SMTP_TLS_CA_FILE is set', async () => {
      const server = await startMockSmtpServer({ starttls: true, cert: caSignedA.cert, key: caSignedA.key })
      const script = `
        const nodemailer = require('nodemailer');
        const fs = require('node:fs');
        const opts = {
          host: '127.0.0.1',
          port: ${server.port},
          secure: false,
          requireTLS: true,
          auth: { user: 'u', pass: 'p' },
          tls: { servername: 'mail.alpha.test' }
        };
        if (process.env.PINNED_CA) {
          opts.tls.ca = fs.readFileSync(process.env.PINNED_CA, 'utf8');
        }
        nodemailer.createTransport(opts).sendMail({
          from: 'a@example.test', to: 'b@example.test', subject: 's', text: 't'
        }).then(() => console.log('OK')).catch(err => {
          console.log('ERR:' + (err.code || '') + ':' + err.message);
          process.exit(1);
        });
      `
      const runChild = (extraEnv: NodeJS.ProcessEnv) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(process.execPath, ['-e', script], {
            cwd: path.resolve(__dirname, '../..'),
            env: { ...process.env, ...extraEnv },
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (d) => { stdout += d.toString() })
          child.stderr.on('data', (d) => { stderr += d.toString() })
          child.on('close', (code) => resolve({ code, stdout, stderr }))
        })

      try {
        const ok = await runChild({ NODE_EXTRA_CA_CERTS: caSignedA.caCertPath })
        expect(ok.code).toBe(0)
        expect(ok.stdout.trim()).toBe('OK')

        const fail = await runChild({
          NODE_EXTRA_CA_CERTS: caSignedA.caCertPath,
          PINNED_CA: caSignedB.caCertPath,
        })
        expect(fail.code).not.toBe(0)
        expect(fail.stdout).toMatch(/unable to get local issuer certificate|unable to verify/i)
      } finally {
        await server.close()
      }
    })

    it('works with implicit TLS (SMTP_SECURE=true) and preserves servername', async () => {
      const server = await startMockSmtpServer({ implicitTls: true, cert: selfSignedA.cert, key: selfSignedA.key })
      try {
        await sendViaConfig({
          SMTP_PORT: String(server.port),
          SMTP_SECURE: 'true',
          SMTP_TLS_CA_FILE: selfSignedA.certPath,
          SMTP_TLS_SERVERNAME: 'mail.internal.test',
        })
        expect(server.sawTls()).toBe(true)
        expect(server.received).toHaveLength(1)
      } finally {
        await server.close()
      }
    })
  })
})
