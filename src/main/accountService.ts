// 账户业务逻辑：凭证校验、状态/积分刷新、Token 刷新
//
// 这里只做账号管理本身的事，不向任何外部程序写凭证：刷新出来的新 token
// 交给调用方写进本应用自己的数据里。
import {
  getUsageAndLimits,
  getUserInfo,
  isAuthScopeError,
  isBannedError,
  listAvailableProfiles,
  parseUsageResponse,
  refreshTokenByMethod,
  type TokenRefreshResult,
  type UsageResponse
} from './kiroApi'
import { errorMessage, httpStatusOf, isRateLimited } from '../shared/errors'
import { resolveProfileArn } from './kiroAuth'
import { patchAccountCredentials, storedCredentialsOf } from './store'
import { sleep } from './utils'
import { DEFAULT_REGION } from '../shared/regions'
import type {
  Account,
  AccountCredentials,
  AccountSnapshot,
  AuthMethod,
  IdpType,
  RefreshTokenResult,
  VerifyCredentialsInput
} from '../shared/types'

/** 接口没给 expiresIn 时的兜底有效期（秒） */
const DEFAULT_EXPIRES_IN = 3600

/** 封禁错误带 isBanned 标记向上抛，IPC 层据此回传 banned 字段 */
function bannedError(message: string): Error & { isBanned?: boolean } {
  const error = new Error(message) as Error & { isBanned?: boolean }
  error.isBanned = true
  return error
}

/** CBOR/REST 接口的 Idp 头取值 */
function resolveIdp(provider?: string, authMethod?: string, fallback?: string): string {
  if (authMethod === 'social') return provider || fallback || 'Google'
  return provider || fallback || 'BuilderId'
}

function inferAuthMethod(provider?: IdpType, explicit?: AuthMethod): AuthMethod {
  if (explicit) return explicit
  return provider === 'Github' || provider === 'Google' ? 'social' : 'IdC'
}

/**
 * 网络类错误（超时、连接重置、5xx）值得重试；
 * 授权类错误（401/403/scope）重试也是同样结果，不浪费时间。
 */
function isRetryableError(msg: string): boolean {
  // 限流（含带限流措辞的 403）是临时的，退避后重试；要排在授权判断之前
  if (isRateLimited(msg)) return true
  if (isAuthScopeError(msg) || isBannedError(msg)) return false
  const status = httpStatusOf(msg)
  if (status !== undefined) return status === 408 || status === 429 || status >= 500
  return /timeout|超时|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket|network|fetch failed|aborted/i.test(
    msg
  )
}



/** 刷新所需的凭证字段，各调用点的可选值在这里统一兜底 */
interface RefreshCredentials {
  refreshToken: string
  clientId?: string
  clientSecret?: string
  region?: string
  authMethod?: AuthMethod | string
}

/**
 * 校验刷新凭证是否齐全。
 * @param oidcError IdC 账号缺少 clientId / clientSecret 时的错误文案
 */
function assertRefreshCredentials(cred: RefreshCredentials, oidcError: string): void {
  if (!cred.refreshToken) throw new Error('缺少 Refresh Token')
  if (cred.authMethod !== 'social' && (!cred.clientId || !cred.clientSecret)) {
    throw new Error(oidcError)
  }
}

/** 用量接口所需的身份字段 */
interface UsageIdentity {
  profileArn?: string
  authMethod?: AuthMethod | string
  provider?: string
  region?: string
}

/**
 * 用量接口的 profileArn 候选，按成功率排序，惰性产出。
 *
 * 背景：profileArn 是必填，不带会被拒（用量 403、模型列表 400 Invalid profileArn）。
 * 但「补一个」不能瞎补——**Enterprise 必须用它自己 profile 的真实 ARN**，
 * kiroAuth 里那个硬编码兜底 ARN 属于另一个组织，送出去会被判 403 "Invalid token"。
 * 所以 Enterprise 要问 ListAvailableProfiles 拿真实 ARN 再谈兜底。
 *
 * 惰性：账号已存的 ARN 排第一，命中就不再往后取，Enterprise 也就不必每轮都多发一次
 * ListAvailableProfiles——只有存的那个被拒了才去问。
 *
 * 其余登录方式没有 profile 概念，用固定 ARN 即可：
 * 社交 → 后端认的那个共享 social ARN；Builder ID → Kiro IDE 的硬编码占位符。
 */
async function* usageArnCandidates(
  accessToken: string,
  input: UsageIdentity
): AsyncGenerator<string | undefined> {
  const seen = new Set<string | undefined>()
  const fresh = (arn?: string): boolean => {
    if (seen.has(arn)) return false
    seen.add(arn)
    return true
  }

  // 账号已存的 ARN 最可信：它要么来自上游，要么是校验时实测过的
  if (input.profileArn && fresh(input.profileArn)) yield input.profileArn

  if (input.provider === 'Enterprise') {
    const [real] = await listAvailableProfiles(accessToken, input.region).catch(() => [])
    if (real && fresh(real)) yield real
  }

  const fallback = resolveProfileArn({
    authMethod: input.authMethod,
    provider: input.provider,
    region: input.region
  })
  if (fresh(fallback)) yield fallback
  // 末位兜底：后端当前要求必填，留着只为它哪天改回去时还有条路
  if (fresh(undefined)) yield undefined
}

/** ARN 不被接受的判据：授权维度的错误，或上游明确点名 profileArn */
function isArnRejection(msg: string): boolean {
  return isAuthScopeError(msg) || /profilearn/i.test(msg)
}

/**
 * 查询用量，profileArn 逐个候选试，并把真正生效的那个回传。
 *
 * 调用方应把返回的 profileArn 写进账号：下次就能一次命中，
 * Enterprise 也不用每轮都再问一遍 ListAvailableProfiles。
 */
async function queryUsage(
  accessToken: string,
  idp: string,
  input: UsageIdentity
): Promise<{ usage: UsageResponse; profileArn?: string }> {
  let lastError: unknown

  for await (const candidate of usageArnCandidates(accessToken, input)) {
    try {
      // 批量刷新时并发较高，网络抖动很常见，带上有限重试减少「刷新失败」
      const usage = await withRetry('查询用量', () =>
        getUsageAndLimits(accessToken, idp, candidate, input.region)
      )
      return { usage, profileArn: candidate }
    } catch (error) {
      lastError = error
      const msg = errorMessage(error)
      // 封禁与网络类错误换 ARN 也是同样结果，不浪费请求
      if (isBannedError(msg) || !isArnRejection(msg)) throw error
    }
  }
  throw lastError
}

/** 对易受网络波动影响的调用做有限重试，间隔递增 */
async function withRetry<T>(label: string, fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastError: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (e) {
      lastError = e
      const msg = errorMessage(e)
      // 发起端显式标注过就以它为准，没标注才回落到按错误文案猜
      const retryable = (e as { retryable?: boolean }).retryable ?? isRetryableError(msg)
      if (i === attempts - 1 || !retryable) break
      console.warn(`[AccountService] ${label} 第 ${i + 1} 次失败，准备重试：${msg}`)
      // 退避带抖动：批量刷新时多个通道往往同时失败，固定间隔会让它们再次撞在一起
      await sleep(600 * (i + 1) + Math.floor(Math.random() * 300))
    }
  }
  throw lastError
}

/** 发起一次 token 刷新，补齐可选参数的兜底值 */
function refreshWithCredentials(cred: RefreshCredentials): Promise<TokenRefreshResult> {
  return refreshTokenByMethod(
    cred.refreshToken,
    cred.clientId || '',
    cred.clientSecret || '',
    cred.region || DEFAULT_REGION,
    cred.authMethod
  )
}

/**
 * 带重试的 token 刷新，失败抛错。
 * @param fallbackError 接口没给出失败原因时的兜底文案
 */
async function refreshWithRetry(
  label: string,
  cred: RefreshCredentials,
  fallbackError: string
): Promise<TokenRefreshResult & { accessToken: string }> {
  return withRetry(label, async () => {
    const res = await refreshWithCredentials(cred)
    if (!res.success || !res.accessToken) {
      /*
       * 把发起端按状态码得出的可重试结论挂到 Error 上带给 withRetry。
       * 刷新端点的 403 要看响应体：带限流措辞的重试，其余是凭证被拒（见 isRetryableRefreshStatus）；
       * 只有知道自己在调哪个接口的那一层能分清，所以由它来标注。
       */
      const error = new Error(res.error || fallbackError) as Error & { retryable?: boolean }
      error.retryable = res.retryable
      throw error
    }
    // 收窄类型：上面已确保 accessToken 一定存在
    return { ...res, accessToken: res.accessToken }
  })
}

// ============ 校验凭证（添加账号用）============

export async function verifyCredentials(input: VerifyCredentialsInput): Promise<AccountSnapshot> {
  const { refreshToken, clientId = '', clientSecret = '', region = DEFAULT_REGION } = input
  const provider = input.provider || 'BuilderId'
  const authMethod = inferAuthMethod(provider, input.authMethod)
  const cred = { refreshToken, clientId, clientSecret, region, authMethod }

  assertRefreshCredentials(cred, 'IdC 账号需要同时提供 Client ID 与 Client Secret')

  const refreshed = await refreshWithCredentials(cred)
  if (!refreshed.success || !refreshed.accessToken) {
    throw new Error(`Token 刷新失败：${refreshed.error || '未知错误'}`)
  }

  const idp = resolveIdp(provider, authMethod)
  /*
   * 用量接口必须带 profileArn，不带会让 Builder ID 验活直接 403。
   * 走候选回退而不是单个猜测：Enterprise 补错 ARN 会被判 403 "Invalid token"。
   * 生效的那个随快照返回，账号建好后就带着正确的 ARN，后续不必重新试。
   */
  const { usage, profileArn } = await queryUsage(refreshed.accessToken, idp, {
    profileArn: input.profileArn,
    authMethod,
    provider,
    region
  })
  const parsed = parseUsageResponse(usage)

  return {
    email: parsed.email || '',
    userId: parsed.userId,
    idp,
    profileArn,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken || refreshToken,
    expiresIn: refreshed.expiresIn ?? DEFAULT_EXPIRES_IN,
    subscription: parsed.subscription,
    usage: parsed.usage
  }
}

// ============ 刷新状态 / 积分 ============

/**
 * 用量查询失败是否意味着 accessToken 过期、值得换一个再试。
 *
 * 401 一定是；403 只有带 token 语义时才算——过期 token 在 REST 端点上常回
 * 403 "bearer token … invalid"，而限流和真正的权限 403 换 token 没用。
 */
function isExpiredTokenError(msg: string): boolean {
  if (isRateLimited(msg)) return false
  const status = httpStatusOf(msg)
  if (status === 401) return true
  if (status !== 403) return false
  const m = msg.toLowerCase()
  return m.includes('token') || m.includes('expired')
}

/** accessToken 剩余寿命低于这个值就先续期再查，避免请求发出途中过期 */
const ACCESS_TOKEN_MIN_REMAINING_MS = 60_000

/**
 * 查询账号最新的订阅、用量与积分。
 *
 * accessToken 快过期时先续期；查询仍然遇到过期类错误（401 / 带 token 语义的 403）
 * 时再续一次重试。续期一律走 refreshAccountToken：与密钥刷新共用去重，并且立即落盘。
 */
export async function checkAccountStatus(account: Account): Promise<AccountSnapshot> {
  const credentials = freshestCredentials(account)
  const { refreshToken, clientId, clientSecret, region, authMethod, provider } = credentials
  const idp = resolveIdp(provider, authMethod, account.idp)

  if (!credentials.accessToken && !refreshToken) throw new Error('账号缺少凭证')

  const query = async (token: string): Promise<AccountSnapshot> => {
    const [userInfo, usage] = await Promise.all([
      getUserInfo(token, idp).catch((err: Error) => {
        // 封禁错误必须向上抛，其它错误容忍（CBOR 门户对 IdC 常返回 401）
        if (isBannedError(err.message)) throw err
        return undefined
      }),
      // profileArn 逐个候选试：必填但不能瞎补，Enterprise 补错会被判 Invalid token
      queryUsage(token, idp, {
        profileArn: account.profileArn || credentials.profileArn,
        authMethod,
        provider: provider || account.idp,
        region
      })
    ])
    const parsed = parseUsageResponse(usage.usage)
    return {
      email: parsed.email || userInfo?.email || account.email,
      userId: parsed.userId || userInfo?.userId,
      idp: userInfo?.idp || idp,
      // 回传生效的 ARN，让账号记住它，下轮一次命中
      profileArn: usage.profileArn,
      subscription: parsed.subscription,
      usage: parsed.usage
    }
  }

  const canRefresh = !!refreshToken && (authMethod === 'social' || (!!clientId && !!clientSecret))
  const withCredentials = { ...account, credentials }

  /** 续期并把新凭证附在快照上，渲染进程原样写入（库里已经落盘） */
  const renew = async (): Promise<RefreshTokenResult> => {
    try {
      return await refreshAccountToken(withCredentials)
    } catch (error) {
      throw new Error(`Token 过期且刷新失败：${errorMessage(error)}`)
    }
  }
  const attach = (snapshot: AccountSnapshot, renewed: RefreshTokenResult): AccountSnapshot => ({
    ...snapshot,
    accessToken: renewed.accessToken,
    refreshToken: renewed.refreshToken,
    expiresIn: renewed.expiresIn,
    expiresAt: renewed.expiresAt,
    credentialsUpdatedAt: renewed.credentialsUpdatedAt
  })

  // 已知快过期就先续：否则要把每个 ARN 候选都撞一遍 401/403 才轮到续期，白发好几个请求
  const nearExpiry =
    !credentials.accessToken ||
    (credentials.expiresAt || 0) - Date.now() < ACCESS_TOKEN_MIN_REMAINING_MS
  if (nearExpiry && canRefresh) {
    const renewed = await renew()
    try {
      return attach(await query(renewed.accessToken), renewed)
    } catch (error) {
      const msg = errorMessage(error)
      if (isBannedError(msg)) throw bannedError(msg)
      throw error
    }
  }

  try {
    if (!credentials.accessToken) throw new Error('HTTP 401: missing access token')
    return await query(credentials.accessToken)
  } catch (error) {
    const msg = errorMessage(error)
    if (isBannedError(msg)) throw bannedError(msg)
    if (!isExpiredTokenError(msg) || !canRefresh) throw error

    const renewed = await renew()
    try {
      return attach(await query(renewed.accessToken), renewed)
    } catch (retryError) {
      const retryMsg = errorMessage(retryError)
      if (isBannedError(retryMsg)) throw bannedError(retryMsg)
      throw retryError
    }
  }
}

// ============ 刷新 Token ============

/**
 * 刷新时要用的凭证：渲染进程传来的与库里的，取 updatedAt 较新的那份。
 *
 * 渲染进程的账号对象可能是几百毫秒前的快照，库里也可能还没收到用户刚改的 token，
 * 两边谁新用谁，才不会拿一个已经作废的 refreshToken 去换。
 */
function freshestCredentials(account: Account): AccountCredentials {
  const stored = storedCredentialsOf(account.id)
  if (!stored) return account.credentials
  return (stored.updatedAt ?? 0) > (account.credentials.updatedAt ?? 0)
    ? { ...stored }
    : account.credentials
}

/**
 * 请求期间库里的凭证已经被别的入口换新时，直接用那份，不把这次的失败报上去。
 *
 * 典型场景：两条刷新几乎同时拿着同一个旧 refreshToken 出发，先到的成功并轮换，
 * 后到的必然收到 invalid_grant。这时账号其实是好的，标成 expired 就会被永久跳过。
 */
function credentialsRotatedSince(
  id: string,
  sent: Pick<AccountCredentials, 'refreshToken' | 'updatedAt'>
): RefreshTokenResult | null {
  const stored = storedCredentialsOf(id)
  if (!stored || stored.refreshToken === sent.refreshToken || !stored.accessToken) return null
  /*
   * 库里那份必须比发出去的新。反过来的情况：用户刚在编辑弹窗里填了新 token、
   * 渲染进程还没回存，库里是旧的——这时库里的值不是「被换新」，是「还没更新」，不能拿来顶替。
   */
  if ((stored.updatedAt ?? 0) <= (sent.updatedAt ?? 0)) return null
  return {
    accessToken: stored.accessToken,
    refreshToken: stored.refreshToken,
    expiresIn: Math.max(0, Math.round((stored.expiresAt - Date.now()) / 1000)),
    expiresAt: stored.expiresAt,
    credentialsUpdatedAt: stored.updatedAt ?? Date.now()
  }
}

async function performRefreshAccountToken(account: Account): Promise<RefreshTokenResult> {
  const sent = freshestCredentials(account)
  const { refreshToken, clientId, clientSecret, region, authMethod } = sent

  const cred = { refreshToken, clientId, clientSecret, region, authMethod }
  assertRefreshCredentials(cred, '缺少 OIDC 刷新凭证（clientId / clientSecret）')

  let result: Awaited<ReturnType<typeof refreshWithRetry>>
  try {
    // 网络类失败重试几次；invalid_grant 之类的凭证问题不重试，避免白等
    result = await refreshWithRetry('刷新 Token', cred, 'Token 刷新失败')
  } catch (error) {
    const rotated = credentialsRotatedSince(account.id, sent)
    if (rotated) {
      console.info(`[AccountService] ${account.email} 的凭证已被其它刷新换新，沿用新凭证`)
      return rotated
    }
    throw error
  }

  const now = Date.now()
  const expiresIn = result.expiresIn ?? DEFAULT_EXPIRES_IN
  const next: RefreshTokenResult = {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken || refreshToken,
    expiresIn,
    expiresAt: now + expiresIn * 1000,
    credentialsUpdatedAt: now
  }
  // 先落盘再返回：渲染进程回存之前退出或崩溃，新 refreshToken 也不会丢
  patchAccountCredentials(account.id, {
    accessToken: next.accessToken,
    refreshToken: next.refreshToken,
    expiresAt: next.expiresAt,
    updatedAt: now
  })
  return next
}

/**
 * 同一账号的刷新去重：手动刷新、自动刷新、用量检测里的过期续期可能几乎同时命中同一个账号，
 * 各自带着同一份旧 refreshToken 发请求，先到的成功并轮换，后到的必然 401。
 * 这里让并发调用复用同一个 in-flight 结果。所有换 token 的路径都必须经过这里。
 */
const refreshInFlight = new Map<string, Promise<RefreshTokenResult>>()

export function refreshAccountToken(account: Account): Promise<RefreshTokenResult> {
  const running = refreshInFlight.get(account.id)
  if (running) return running

  const task = performRefreshAccountToken(account).finally(() => {
    refreshInFlight.delete(account.id)
  })
  refreshInFlight.set(account.id, task)
  return task
}
