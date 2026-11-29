/**
 * Google Drive client against an in-process mock of Google's OAuth + Drive v3 endpoints.
 * Verifies: PKCE loopback linking, token refresh, folder creation, multi-chunk resumable upload
 * (byte-exact), listing, download, pruning, unlinking, and expired-token handling.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GoogleDrive, type DriveEndpoints, type TokenStore } from '../src/main/cloud/gdrive'

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const body = (req: IncomingMessage) =>
  new Promise<Buffer>((res) => {
    const parts: Buffer[] = []
    req.on('data', (c) => parts.push(c))
    req.on('end', () => res(Buffer.concat(parts)))
  })

interface MockFile {
  id: string
  name: string
  parents: string[]
  mimeType?: string
  data: Buffer
  createdTime: string
  appProperties?: Record<string, string>
}

let server: Server
let base = ''
const files = new Map<string, MockFile>()
const sessions = new Map<string, { meta: Partial<MockFile>; total: number; data: Buffer }>()
const codes = new Map<string, string>() // code -> challenge
let refreshValid = true
let putCount = 0
let seq = 0

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const u = new URL(req.url!, base)
    const json = (status: number, obj: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
      res.end(JSON.stringify(obj))
    }
    const authed = () => req.headers.authorization === 'Bearer ACCESS'
    if (u.pathname === '/token') {
      const p = new URLSearchParams((await body(req)).toString())
      if (p.get('client_secret') !== 'secret') return json(401, { error: 'invalid_client' })
      if (p.get('grant_type') === 'authorization_code') {
        const ch = codes.get(p.get('code')!)
        const ok = ch && b64url(createHash('sha256').update(p.get('code_verifier')!).digest()) === ch
        return ok ? json(200, { access_token: 'ACCESS', expires_in: 3600, refresh_token: 'REFRESH' }) : json(400, { error: 'invalid_grant' })
      }
      if (p.get('grant_type') === 'refresh_token') return refreshValid && p.get('refresh_token') === 'REFRESH' ? json(200, { access_token: 'ACCESS', expires_in: 3600 }) : json(400, { error: 'invalid_grant' })
    }
    if (u.pathname === '/revoke') return json(200, {})
    if (!authed()) return json(401, { error: 'unauthorized' })
    if (u.pathname === '/api/about') return json(200, { user: { emailAddress: 'owner@example.com', displayName: 'Owner' } })
    if (u.pathname === '/api/files' && req.method === 'GET') {
      const q = u.searchParams.get('q') ?? ''
      let list = [...files.values()]
      const nameM = q.match(/name='([^']+)'/)
      if (nameM) list = list.filter((f) => f.name === nameM[1] && f.mimeType === 'application/vnd.google-apps.folder')
      const parentM = q.match(/'([^']+)' in parents/)
      if (parentM) list = list.filter((f) => f.parents.includes(parentM[1]))
      list.sort((a, b) => b.createdTime.localeCompare(a.createdTime))
      return json(200, { files: list.map((f) => ({ id: f.id, name: f.name, size: String(f.data.length), createdTime: f.createdTime, appProperties: f.appProperties })) })
    }
    if (u.pathname === '/api/files' && req.method === 'POST') {
      const meta = JSON.parse((await body(req)).toString())
      const id = `f${++seq}`
      files.set(id, { id, name: meta.name, parents: [], mimeType: meta.mimeType, data: Buffer.alloc(0), createdTime: new Date(Date.now() + seq).toISOString() })
      return json(200, { id })
    }
    if (u.pathname === '/upload/files' && req.method === 'POST') {
      const meta = JSON.parse((await body(req)).toString())
      const sid = `s${++seq}`
      sessions.set(sid, { meta, total: Number(req.headers['x-upload-content-length']), data: Buffer.alloc(0) })
      res.writeHead(200, { Location: `${base}/session/${sid}` })
      return res.end()
    }
    if (u.pathname.startsWith('/session/')) {
      putCount++
      const s = sessions.get(u.pathname.split('/')[2])!
      s.data = Buffer.concat([s.data, await body(req)])
      if (s.data.length < s.total) {
        res.writeHead(308, { Range: `bytes=0-${s.data.length - 1}` })
        return res.end()
      }
      const id = `f${++seq}`
      files.set(id, { id, name: s.meta.name!, parents: s.meta.parents!, data: s.data, createdTime: new Date(Date.now() + seq).toISOString(), appProperties: s.meta.appProperties })
      return json(200, { id })
    }
    const fm = u.pathname.match(/^\/api\/files\/([^/]+)$/)
    if (fm && req.method === 'GET' && u.searchParams.get('alt') === 'media') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      return res.end(files.get(fm[1])!.data)
    }
    if (fm && req.method === 'DELETE') {
      files.delete(fm[1])
      res.writeHead(204)
      return res.end()
    }
    json(404, { error: 'not found' })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(() => server.close())

function makeDrive() {
  let stored: string | null = null
  const store: TokenStore = {
    load: async () => stored,
    save: async (t) => void (stored = t),
    clear: async () => void (stored = null)
  }
  const ep: DriveEndpoints = { auth: `${base}/auth`, token: `${base}/token`, revoke: `${base}/revoke`, api: `${base}/api`, upload: `${base}/upload` }
  // "browser": the user approves → Google redirects to the loopback URL with a code
  const browser = async (url: string) => {
    const u = new URL(url)
    expect(u.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.file')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
    const code = `code${++seq}`
    codes.set(code, u.searchParams.get('code_challenge')!)
    setTimeout(() => fetch(`${u.searchParams.get('redirect_uri')}/?code=${code}&state=${u.searchParams.get('state')}`), 10)
  }
  const drive = new GoogleDrive(() => ({ clientId: 'id', clientSecret: 'secret' }), store, browser, ep)
  return { drive, store }
}

describe('Google Drive backup client', () => {
  const dir = mkdtempSync(join(tmpdir(), 'almostafa-gd-'))
  let drive: GoogleDrive
  let store: TokenStore
  beforeAll(() => {
    ;({ drive, store } = makeDrive())
  })

  it('links the account with PKCE over a loopback redirect and stores only the refresh token', async () => {
    expect(await drive.isLinked()).toBe(false)
    const email = await drive.link(5000)
    expect(email).toBe('owner@example.com')
    expect(await store.load()).toBe('REFRESH')
  })

  it('uploads a multi-chunk file byte-for-byte into its own folder', async () => {
    const src = join(dir, 'AlmostafaStore_20261129_120000_AUTO.bak')
    const data = randomBytes(9 * 1024 * 1024 + 123) // > 1 chunk
    writeFileSync(src, data)
    putCount = 0
    const up = await drive.upload(src, 'AUTO')
    expect(putCount).toBe(2)
    expect(files.get(up.id)!.data.equals(data)).toBe(true)
    const folder = [...files.values()].find((f) => f.mimeType === 'application/vnd.google-apps.folder')!
    expect(folder.name).toBe('Almostafa System Backups')
    expect(files.get(up.id)!.parents).toEqual([folder.id])
  })

  it('lists, downloads (identical bytes) and prunes old automatic uploads only', async () => {
    for (let i = 0; i < 3; i++) {
      const p = join(dir, `a${i}.bak`)
      writeFileSync(p, randomBytes(1000))
      await drive.upload(p, 'AUTO')
    }
    const manual = join(dir, 'm.bak')
    writeFileSync(manual, randomBytes(500))
    await drive.upload(manual, 'MANUAL')
    const list = await drive.list()
    expect(list).toHaveLength(5)
    const dest = join(dir, 'down.bak')
    await drive.download(list[0].id, dest)
    expect(readFileSync(dest).equals(readFileSync(manual))).toBe(true)
    expect(await drive.prune(2)).toBe(2)
    const after = await drive.list()
    expect(after.filter((f) => f.kind === 'AUTO')).toHaveLength(2)
    expect(after.filter((f) => f.kind === 'MANUAL')).toHaveLength(1)
  })

  it('reports an expired link clearly and forgets the token', async () => {
    const { drive: d2, store: s2 } = makeDrive()
    await s2.save('REFRESH')
    refreshValid = false
    await expect(d2.list()).rejects.toThrow(/أعد|مرة أخرى/)
    expect(await s2.load()).toBeNull()
    refreshValid = true
  })

  it('unlinks', async () => {
    await drive.unlink()
    expect(await drive.isLinked()).toBe(false)
  })
})
