// 支付链接的有效期判定
//
// Stripe 结算链接 24 小时后失效，失效后再打开只会看到「链接已过期」。
// 账号停在「待支付」阶段时，用户往往隔一阵才回来付款，所以卡片上要能看出
// 哪条链接已经不能用了。阈值与判定放 shared：卡片、详情弹窗与订阅管理共用一份口径。

import type { Account } from './types'

/** 支付链接有效期：Stripe 结算会话 24 小时后失效 */
export const PAYMENT_LINK_TTL_MS = 24 * 60 * 60 * 1000

type LinkTimestamps = Pick<Account, 'paymentLink' | 'paymentLinkAt'>

/**
 * 提链时间（毫秒）；没有链接或没有记录时返回 null。
 *
 * 老数据可能只有 paymentLink 而没有 paymentLinkAt（时间戳是后补的字段），
 * 这种情况拿不到时间，调用方按「未知」处理，不能当成 0 判成过期。
 */
export function paymentLinkAtOf(account: LinkTimestamps): number | null {
  if (!account.paymentLink) return null
  const at = account.paymentLinkAt
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : null
}

/** 支付链接是否已过期；没有提链时间的旧账号一律返回 false，避免误报 */
export function isPaymentLinkExpired(account: LinkTimestamps, now = Date.now()): boolean {
  const at = paymentLinkAtOf(account)
  return at !== null && now - at > PAYMENT_LINK_TTL_MS
}

/** 支付链接还剩多久失效（毫秒），已过期返回负数；没有时间时返回 null */
export function paymentLinkRemainingMs(account: LinkTimestamps, now = Date.now()): number | null {
  const at = paymentLinkAtOf(account)
  return at === null ? null : at + PAYMENT_LINK_TTL_MS - now
}
