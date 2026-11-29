/**
 * Google Drive backup client (no SDK — plain HTTPS via fetch).
 *
 *  - OAuth 2.0 for installed apps: loopback redirect (127.0.0.1) + PKCE, scope `drive.file`
 *    (the app can only see files it created itself — never the rest of the user's Drive).
 *  - The refresh token is persisted through an injected TokenStore (Electron safeStorage / DPAPI).
 *  - Uploads use the resumable protocol in 8 MB chunks, so large databases upload reliably.
 *  - Endpoints and the browser opener are injectable so the whole flow is testable offline.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { basename } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { AddressInfo } from 'node:net'

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
const FOLDER_NAME = 'Almostafa System Backups'
const FOLDER_MIME = 'application/vnd.google-apps.folder'
const CHUNK = 8 * 1024 * 1024 // must be a multiple of 256 KiB

export interface DriveEndpoints {
  auth: string
  token: string
  revoke: string
  api: string
  upload: string
}

export const GOOGLE_ENDPOINTS: DriveEndpoints = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  api: 'https://www.googleapis.com/drive/v3',
  upload: 'https://www.googleapis.com/upload/drive/v3'
}

export interface TokenStore {
  load(): Promise<string | null>
  save(refreshToken: string): Promise<void>
  clear(): Promise<void>
}

export interface DriveCredentials {
  clientId: string
  clientSecret: string
}

export interface CloudBackup {
  id: string
  name: string
  size: number
  created: string
  kind: string
}

export class CloudError extends Error {
  constructor(
    message: string,
    readonly reauth = false
  ) {
    super(message)
    this.name = 'AppError' // shown to the user as-is
  }
}

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32))
  const challenge = b64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

export class GoogleDrive {
  private accessToken: string | null = null
  private accessExpiry = 0
  private folderId: string | null = null

  constructor(
    private creds: () => DriveCredentials | null,
    private tokens: TokenStore,
    private openBrowser: (url: string) => Promise<void> | void,
    private ep: DriveEndpoints = GOOGLE_ENDPOINTS
  ) {}

  private requireCreds(): DriveCredentials {
    const c = this.creds()
    if (!c?.clientId || !c?.clientSecret) throw new CloudError('أدخل بيانات Google (Client ID و Client Secret) أولاً من شاشة النسخ الاحتياطي')
    return c
  }

  async isLinked(): Promise<boolean> {
    return !!(await this.tokens.load())
  }

  // ---------------------------------------------------------------- OAuth
  /** Opens the browser for consent and waits for the loopback redirect. Returns the linked account email. */
  async link(timeoutMs = 5 * 60_000): Promise<string> {
    const c = this.requireCreds()
    const { verifier, challenge } = pkcePair()
    const state = b64url(randomBytes(16))

    const server = createServer()
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const codePromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new CloudError('انتهت مهلة ربط حساب جوجل. حاول مرة أخرى.')), timeoutMs)
      server.on('request', (req, res) => {
        const u = new URL(req.url ?? '/', redirect)
        const code = u.searchParams.get('code')
        const err = u.searchParams.get('error')
        if (!code && !err) {
          res.writeHead(404).end()
          return
        }
        const ok = !!code && u.searchParams.get('state') === state
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(
          `<!doctype html><html dir="rtl" lang="ar"><body style="font-family:Segoe UI,Tahoma;text-align:center;padding-top:80px">
           <h2>${ok ? 'تم ربط حساب جوجل بنجاح ✔' : 'لم يتم الربط'}</h2><p>يمكنك إغلاق هذه الصفحة والعودة للبرنامج.</p></body></html>`
        )
        clearTimeout(timer)
        if (ok) resolve(code!)
        else reject(new CloudError(err === 'access_denied' ? 'تم رفض الإذن من حساب جوجل' : 'فشل ربط حساب جوجل (رد غير صالح)'))
      })
    })

    const url = new URL(this.ep.auth)
    url.search = new URLSearchParams({
      client_id: c.clientId,
      redirect_uri: redirect,
      response_type: 'code',
      scope: DRIVE_SCOPE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
      state
    }).toString()

    try {
      await this.openBrowser(url.toString())
      const code = await codePromise
      const tok = await this.tokenRequest({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: redirect,
        client_id: c.clientId,
        client_secret: c.clientSecret
      })
      if (!tok.refresh_token) throw new CloudError('لم يُرسل جوجل تصريحاً دائماً. ألغِ وصول التطبيق من حساب جوجل ثم أعد الربط.')
      await this.tokens.save(tok.refresh_token)
      this.setAccess(tok)
      this.folderId = null
      return (await this.account()).email
    } finally {
      server.close()
    }
  }

  async unlink(): Promise<void> {
    const rt = await this.tokens.load()
    if (rt) await fetch(`${this.ep.revoke}?token=${encodeURIComponent(rt)}`, { method: 'POST' }).catch(() => undefined)
    await this.tokens.clear()
    this.accessToken = null
    this.folderId = null
  }

  private setAccess(tok: { access_token: string; expires_in?: number }): void {
    this.accessToken = tok.access_token
    this.accessExpiry = Date.now() + ((tok.expires_in ?? 3600) - 60) * 1000
  }

  private async tokenRequest(body: Record<string, string>): Promise<{ access_token: string; expires_in?: number; refresh_token?: string }> {
    let r: Response
    try {
      r = await fetch(this.ep.token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) })
    } catch {
      throw new CloudError('تعذر الاتصال بجوجل — تأكد من الإنترنت')
    }
    const j = (await r.json().catch(() => ({}))) as { error?: string; error_description?: string; access_token?: string; expires_in?: number; refresh_token?: string }
    if (!r.ok || !j.access_token) {
      if (j.error === 'invalid_grant') {
        await this.tokens.clear()
        throw new CloudError('انتهى ربط حساب جوجل أو تم إلغاؤه. اضغط "ربط حساب جوجل" مرة أخرى.', true)
      }
      if (j.error === 'invalid_client') throw new CloudError('بيانات Client ID / Client Secret غير صحيحة')
      throw new CloudError(`خطأ من جوجل: ${j.error_description ?? j.error ?? r.status}`)
    }
    return j as { access_token: string; expires_in?: number; refresh_token?: string }
  }

  private async token(): Promise<string> {
    if (this.accessToken && Date.now() < this.accessExpiry) return this.accessToken
    const c = this.requireCreds()
    const rt = await this.tokens.load()
    if (!rt) throw new CloudError('حساب جوجل غير مربوط', true)
    this.setAccess(await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: rt, client_id: c.clientId, client_secret: c.clientSecret }))
    return this.accessToken!
  }

  private async call(url: string, init: RequestInit = {}, okStatuses: number[] = []): Promise<Response> {
    const doFetch = async () =>
      fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${await this.token()}` } })
    let r: Response
    try {
      r = await doFetch()
      if (r.status === 401) {
        this.accessToken = null
        r = await doFetch()
      }
    } catch (e) {
      if (e instanceof CloudError) throw e
      throw new CloudError('تعذر الاتصال بجوجل درايف — تأكد من الإنترنت')
    }
    if (!r.ok && !okStatuses.includes(r.status)) {
      const t = await r.text().catch(() => '')
      if (r.status === 403 && /storageQuota/i.test(t)) throw new CloudError('مساحة جوجل درايف ممتلئة')
      throw new CloudError(`خطأ من جوجل درايف (${r.status}): ${t.slice(0, 200)}`)
    }
    return r
  }

  // ---------------------------------------------------------------- Drive operations
  async account(): Promise<{ email: string; name: string }> {
    const r = await this.call(`${this.ep.api}/about?fields=${encodeURIComponent('user(emailAddress,displayName)')}`)
    const j = (await r.json()) as { user?: { emailAddress?: string; displayName?: string } }
    return { email: j.user?.emailAddress ?? '', name: j.user?.displayName ?? '' }
  }

  private async folder(): Promise<string> {
    if (this.folderId) return this.folderId
    const q = `name='${FOLDER_NAME}' and mimeType='${FOLDER_MIME}' and trashed=false`
    const r = await this.call(`${this.ep.api}/files?q=${encodeURIComponent(q)}&fields=files(id)&spaces=drive`)
    const j = (await r.json()) as { files?: { id: string }[] }
    if (j.files?.[0]) return (this.folderId = j.files[0].id)
    const c = await this.call(`${this.ep.api}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: FOLDER_MIME })
    })
    return (this.folderId = ((await c.json()) as { id: string }).id)
  }

  /** Resumable upload in chunks. Returns the Drive file id. */
  async upload(path: string, kind: string): Promise<CloudBackup> {
    const parent = await this.folder()
    const size = (await fs.stat(path)).size
    const name = basename(path)
    const init = await this.call(`${this.ep.upload}/files?uploadType=resumable&fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/octet-stream', 'X-Upload-Content-Length': String(size) },
      body: JSON.stringify({ name, parents: [parent], appProperties: { almostafa: '1', kind } })
    })
    const session = init.headers.get('location')
    if (!session) throw new CloudError('لم يبدأ جوجل جلسة الرفع')

    let offset = 0
    let fileId: string | null = null
    while (offset < size || (size === 0 && !fileId)) {
      const end = Math.min(offset + CHUNK, size)
      const chunk = await readRange(path, offset, end)
      const r = await this.call(
        session,
        { method: 'PUT', headers: { 'Content-Length': String(end - offset), 'Content-Range': size === 0 ? 'bytes */0' : `bytes ${offset}-${end - 1}/${size}` }, body: new Uint8Array(chunk) },
        [308]
      )
      if (r.status === 308) {
        const range = r.headers.get('range') // "bytes=0-8388607"
        offset = range ? Number(range.split('-')[1]) + 1 : end
      } else {
        fileId = ((await r.json()) as { id: string }).id
        offset = size
      }
    }
    if (!fileId) throw new CloudError('لم يكتمل رفع الملف')
    return { id: fileId, name, size, created: new Date().toISOString(), kind }
  }

  async list(): Promise<CloudBackup[]> {
    const parent = await this.folder()
    const out: CloudBackup[] = []
    let pageToken = ''
    do {
      const q = `'${parent}' in parents and trashed=false`
      const r = await this.call(
        `${this.ep.api}/files?q=${encodeURIComponent(q)}&orderBy=createdTime desc&pageSize=200&fields=${encodeURIComponent('nextPageToken,files(id,name,size,createdTime,appProperties)')}${pageToken ? `&pageToken=${pageToken}` : ''}`
      )
      const j = (await r.json()) as { nextPageToken?: string; files?: { id: string; name: string; size?: string; createdTime: string; appProperties?: { kind?: string } }[] }
      for (const f of j.files ?? []) out.push({ id: f.id, name: f.name, size: Number(f.size ?? 0), created: f.createdTime, kind: f.appProperties?.kind ?? 'MANUAL' })
      pageToken = j.nextPageToken ?? ''
    } while (pageToken)
    return out
  }

  async download(fileId: string, dest: string): Promise<void> {
    const r = await this.call(`${this.ep.api}/files/${encodeURIComponent(fileId)}?alt=media`)
    if (!r.body) throw new CloudError('الملف فارغ')
    await pipeline(Readable.fromWeb(r.body as never), createWriteStream(dest))
  }

  async remove(fileId: string): Promise<void> {
    await this.call(`${this.ep.api}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' }, [204, 404])
  }

  /** Keep the newest `keep` automatic uploads; manual uploads are never deleted. */
  async prune(keep: number): Promise<number> {
    const autos = (await this.list()).filter((f) => f.kind === 'AUTO')
    const old = autos.slice(keep)
    for (const f of old) await this.remove(f.id)
    return old.length
  }
}

async function readRange(path: string, start: number, end: number): Promise<Buffer> {
  const buf = Buffer.alloc(Math.max(0, end - start))
  if (buf.length === 0) return buf
  const fh = await fs.open(path, 'r')
  try {
    let read = 0
    while (read < buf.length) {
      const { bytesRead } = await fh.read(buf, read, buf.length - read, start + read)
      if (bytesRead === 0) break
      read += bytesRead
    }
    return buf
  } finally {
    await fh.close()
  }
}
