/**
 * 在 Kiro 官网上删除账号（纯 HTTP，不开浏览器）。
 *
 * 和官网设置页里「Delete account → 输入 DELETE → Confirm」最终发出的是同一个请求：
 * KiroWebPortalService 的 DeleteAccount。门户的写操作要求 x-csrf-token，拿法与页面一致：
 *   1. GET 账号设置页，从 <meta name="csrf-token"> 读出初始 token，同时收下 UserId cookie；
 *   2. 带着它调门户的 RefreshToken，响应里给出本次会话真正可用的 csrfToken 和 accessToken；
 *   3. 用这一对值调 DeleteAccount（body 只有 profileArn）。
 * 直接拿 meta 里的 token 调 DeleteAccount 会被拒（Invalid CSRF token），第 2 步不能省。
 *
 * 实测已删除的账号第 2 步就会 401，所以不会出现「早就删了却报成功」。
 * 删除成功后该账号的 refreshToken 立刻失效（桌面端刷新返回 401 Bad credentials）。
 */
import { encode, decode } from 'cbor-x'
import { httpRequest, type HttpResponse } from './net'
import { resolvePortalArn } from './portalAuth'
import {
  AWS_SINGLE_ATTEMPT_HEADERS,
  KIRO_PORTAL_BASE,
  KIRO_PORTAL_ORIGIN,
  awsInvocationId,
  kiroAmzUserAgent
} from './kiroEndpoints'
import { log } from './logger'
import type { Account } from '../shared/types'

const ACCOUNT_SETTINGS_URL = `${KIRO_PORTAL_ORIGIN}/settings/account`

export interface PortalDeleteResult {
  success: boolean
  error?: string
}

/** 门户的会话 cookie：初始几项来自账号凭证，之后按响应里的 Set-Cookie 更新 */
class CookieJar {
  private readonly items = new Map<string, string>()

  set(name: string, value: string | undefined): void {
    if (value) this.items.set(name, value)
  }

  absorb(res: HttpResponse): void {
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(';')[0]
      const index = pair.indexOf('=')
      if (index > 0) this.items.set(pair.slice(0, index).trim(), pair.slice(index + 1))
    }
  }

  header(): string {
    return [...this.items].map(([name, value]) => `${name}=${value}`).join('; ')
  }
}

/** 门户 CBOR 接口的错误转成一句话；只取类型与 message，不记响应体里的其它内容 */
function describeError(status: number, buffer: Buffer): string {
  try {
    const err = decode(buffer) as { __type?: string; message?: string }
    const type = err.__type?.split('#').pop()
    const text = [type, err.message].filter(Boolean).join(': ')
    if (text) return `HTTP ${status}: ${text}`
  } catch {
    /* 不是 CBOR */
  }
  return `HTTP ${status}`
}

export async function deleteAccountViaPortal(account: Account): Promise<PortalDeleteResult> {
  const { accessToken, refreshToken } = account.credentials
  if (!accessToken && !refreshToken) return { success: false, error: '账号缺少凭证，无法登录官网' }

  try {
    const profileArn = await resolvePortalArn(account)
    const jar = new CookieJar()
    jar.set('Idp', account.idp)
    jar.set('AccessToken', accessToken)
    jar.set('RefreshToken', refreshToken)
    jar.set('ProfileArn', profileArn)

    // 1. 设置页 HTML 里的初始 CSRF token
    const page = await httpRequest(ACCOUNT_SETTINGS_URL, {
      headers: { accept: 'text/html', cookie: jar.header() }
    })
    jar.absorb(page)
    const html = await page.text()
    let csrf =
      html.match(/<meta[^>]*name="csrf-token"[^>]*content="([^"]+)"/)?.[1] ??
      html.match(/<meta[^>]*content="([^"]+)"[^>]*name="csrf-token"/)?.[1] ??
      ''
    if (!page.ok || !csrf) {
      return { success: false, error: `打开账号设置页失败（HTTP ${page.status}），没有拿到 CSRF token` }
    }

    let bearer = accessToken
    const call = async (
      operation: string,
      body: Record<string, unknown>,
      withBearer: boolean
    ): Promise<{ ok: boolean; status: number; buffer: Buffer }> => {
      const res = await httpRequest(`${KIRO_PORTAL_BASE}/${operation}`, {
        method: 'POST',
        headers: {
          accept: 'application/cbor',
          'content-type': 'application/cbor',
          'smithy-protocol': 'rpc-v2-cbor',
          'amz-sdk-invocation-id': awsInvocationId(),
          ...AWS_SINGLE_ATTEMPT_HEADERS,
          'x-amz-user-agent': kiroAmzUserAgent(),
          'x-csrf-token': csrf,
          ...(withBearer && bearer ? { authorization: `Bearer ${bearer}` } : {}),
          cookie: jar.header(),
          origin: KIRO_PORTAL_ORIGIN,
          referer: ACCOUNT_SETTINGS_URL
        },
        body: Buffer.from(encode(body))
      })
      jar.absorb(res)
      const buffer = Buffer.from(await res.arrayBuffer())
      // 只记操作名与状态码，绝不记 token / 响应体
      console.debug(`[KiroPortal] CBOR ${operation} → ${res.status}`)
      return { ok: res.ok, status: res.status, buffer }
    }

    // 2. 换出本次会话的 csrfToken / accessToken（页面也是这么做的，不带 authorization）
    const session = await call('RefreshToken', {}, false)
    if (!session.ok) {
      const reason = describeError(session.status, session.buffer)
      return {
        success: false,
        error:
          session.status === 401 || session.status === 403
            ? `官网登录失败，账号可能已被删除或凭证失效（${reason}）`
            : `官网登录失败：${reason}`
      }
    }
    const fresh = decode(session.buffer) as { csrfToken?: string; accessToken?: string }
    if (fresh.csrfToken) csrf = fresh.csrfToken
    if (fresh.accessToken) {
      bearer = fresh.accessToken
      jar.set('AccessToken', fresh.accessToken)
    }

    // 3. 删除
    const deleted = await call('DeleteAccount', profileArn ? { profileArn } : {}, true)
    if (!deleted.ok) {
      return { success: false, error: `删除失败：${describeError(deleted.status, deleted.buffer)}` }
    }
    log('info', `[KiroPortal] 已在官网删除账号 ${account.email}`)
    return { success: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log('warn', `[KiroPortal] 官网删除账号 ${account.email} 失败：${message}`)
    return { success: false, error: message }
  }
}
