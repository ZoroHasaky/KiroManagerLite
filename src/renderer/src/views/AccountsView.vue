<script setup lang="ts">
import { computed, h, nextTick, ref, toRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { Checkbox, message } from 'ant-design-vue'
import {
  BranchesOutlined,
  CrownOutlined,
  DeleteOutlined,
  DisconnectOutlined,
  DownOutlined,
  DownloadOutlined,
  EditOutlined,
  FileSearchOutlined,
  FilterOutlined,
  KeyOutlined,
  PlusOutlined,
  RestOutlined,
  RollbackOutlined,
  SearchOutlined,
  SyncOutlined,
  TagOutlined,
  UploadOutlined,
  UserDeleteOutlined
} from '@ant-design/icons-vue'
import AccountCard from '@/components/accounts/AccountCard.vue'
import CardContextMenu, { type ContextMenuItem } from '@/components/common/CardContextMenu.vue'
import TrashToggle from '@/components/common/TrashToggle.vue'
import BatchQueryModal from '@/components/common/BatchQueryModal.vue'
import BatchQueryTag from '@/components/common/BatchQueryTag.vue'
import { useCardContextMenu } from '@/composables/useCardContextMenu'
import AccountFilterPanel from '@/components/accounts/AccountFilterPanel.vue'
import VirtualGrid from '@/components/common/VirtualGrid.vue'
import AddAccountModal from '@/components/accounts/AddAccountModal.vue'
import ImportAccountsModal from '@/components/accounts/ImportAccountsModal.vue'
import ExportAccountsModal from '@/components/accounts/ExportAccountsModal.vue'
import EditAccountModal from '@/components/accounts/EditAccountModal.vue'
import BatchNoteModal from '@/components/common/BatchNoteModal.vue'
import BatchModelsModal from '@/components/accounts/BatchModelsModal.vue'
import { useRangeSelect } from '@/utils/rangeSelect'
import AccountInfoModal from '@/components/accounts/AccountInfoModal.vue'
import AccountTestModal from '@/components/accounts/AccountTestModal.vue'
import UsageHistoryModal from '@/components/accounts/UsageHistoryModal.vue'
import SubscriptionModal from '@/components/accounts/SubscriptionModal.vue'
import PayInAppModal from '@/components/accounts/PayInAppModal.vue'
import { useAccountsStore } from '@/stores/accounts'
import { useSettingsStore } from '@/stores/settings'
import { displayEmail as maskedEmail } from '@/utils/display'
import { NO_BATCH_QUERY_HITS } from '@/utils/batchQuery'
import { toPlain } from '@/utils/ipc'
import { freshAccount } from '@/utils/freshAccount'
import { buildExportContent } from '@/utils/transfer'
import {
  bodyPopupContainer,
  confirmDanger,
  confirmDelete,
  copyText,
  notifyResult
} from '@/utils/ui'
import { ACCOUNT_STAGE_META, ACCOUNT_STAGES, type AccountStage } from '@shared/accountStage'
import { isTrashed } from '@shared/itemGroups'
import { paymentLinkAtOf } from '@shared/paymentLink'
import type { Account, AccountDisplayMode } from '@shared/types'

const accountsStore = useAccountsStore()
const settingsStore = useSettingsStore()

/**
 * 工具栏那一排的控件尺寸：大尺寸下用标准尺寸，默认尺寸下仍用 small。
 * 写死 small 时，选了大尺寸后这排和上方的添加 / 导入 / 导出差两档，看着不像一个页面。
 */
const toolbarSize = computed(() => settingsStore.toolbarSize)

const addOpen = ref(false)
/** 导入：单个弹窗，文件与 JSON 两种方式在同一界面里同时可用 */
const importOpen = ref(false)

/** 「添加账号」弹窗里的导入入口：它会先关掉自己，这里打开导入弹窗 */
function openImport(): void {
  importOpen.value = true
}
const exportOpen = ref(false)
const batchNoteOpen = ref(false)
const batchModelsOpen = ref(false)

const router = useRouter()

/** 批量生成订阅链接已独立成「订阅管理」页面，跳过去继续操作 */
function goSubscription(): void {
  void router.push({ name: 'subscription' })
}

/** 批量生成 Key / 订阅链接的目标：全部勾选项，按界面当前排序，被筛掉的勾选项排在后面 */
const batchTargets = computed(() => {
  const selected = new Set(accountsStore.selectedIds)
  const visible = sorted.value.filter((account) => selected.has(account.id))
  const shown = new Set(visible.map((account) => account.id))
  // 被筛选挡住的勾选项也算，但只取当前所在的一边（正常列表 / 回收站）
  const side = accountsStore.trashView
  return [
    ...visible,
    ...accountsStore.accounts.filter(
      (a) => selected.has(a.id) && !shown.has(a.id) && isTrashed(a) === side
    )
  ]
})
const editTarget = ref<Account | null>(null)
const infoTarget = ref<Account | null>(null)
const testTarget = ref<Account | null>(null)
const usageTarget = ref<Account | null>(null)
/** 每个账号当前进行中的操作 key，用于只给被点的按钮加载态 */
const rowBusy = ref<Record<string, string | undefined>>({})

/** 批量操作的进度文案，配合下面的函数式组件在 message 里实时刷新 */
const batchProgress = ref('')
const BatchProgressText = (): ReturnType<typeof h> => h('span', null, batchProgress.value)

const busy = computed(() => accountsStore.task.running)
/**
 * 正在跑的批量刷新是哪一条：自动刷新与手动批量刷新共用 runBatch，
 * 因此这里能同时覆盖两种触发方式。给正在跑的那个按钮上加载态，
 * 另一个只置灰（全局任务状态一次只容得下一条批量任务）。
 */
const keyRefreshing = computed(
  () => busy.value && accountsStore.task.type === 'account-key-refresh'
)
const usageRefreshing = computed(
  () => busy.value && accountsStore.task.type === 'account-usage-refresh'
)
const refreshing = computed(() => keyRefreshing.value || usageRefreshing.value)

/**
 * 菜单按钮上直接反映正在跑的那条任务，不必展开菜单才知道进度。
 * 具体跑哪一种由下拉里选，按钮本身只写「刷新」。
 */
const refreshButtonText = computed(() => {
  if (keyRefreshing.value) return '正在刷新密钥...'
  if (usageRefreshing.value) {
    const count = accountsStore.selectedIds.length
    return count ? `正在刷新${count}个账户用量...` : '正在刷新用量...'
  }
  return '刷新'
})

/** 批量刷新只作用于勾选的账号，没勾选就点不动 */
const hasSelection = computed(() => accountsStore.selectedIds.length > 0)

const stats = computed(() => accountsStore.stats)

const filterOpen = ref(false)

/** 筛选面板里生效的条件数量，显示在筛选按钮的角标上 */
const activeFilterCount = computed(() => {
  const f = accountsStore.filter
  return (
    f.statuses.length +
    f.subscriptions.length +
    f.idps.length +
    // 阶段 tab 是独立的入口，有自己的选中态，这里不重复计入
    // != null：输入框清空时给的是 null，按 !== undefined 判断会把它算成一个生效条件
    (f.usageMin != null ? 1 : 0) +
    (f.usageMax != null ? 1 : 0) +
    (f.daysRemainingMin != null ? 1 : 0) +
    (f.daysRemainingMax != null ? 1 : 0) +
    // 导入时间是一个区间，两端一起设置 / 清空，只算一项
    (f.createdFrom != null || f.createdTo != null ? 1 : 0)
  )
})

function clearFilter(): void {
  accountsStore.applyFilter({ search: accountsStore.filter.search })
}

/** 隐私打码与展示形态都在设置页里，这里只读取，不改 */
const privacyMode = computed(() => settingsStore.settings.privacyMode)

/** 展示形态：卡片 / 紧凑卡片 / 列表，选择在设置页持久化 */
const displayMode = computed(() => settingsStore.settings.accountDisplayMode)

/**
 * 阶段 tab：未使用 / 待支付 / 已订阅 / 已出售 / 已闲置。
 * 单选：点同一个 tab 取消（回到「全部」），点别的 tab 直接切过去。
 * 阶段由账号数据推导（见 shared/accountStage），不落盘，也不需要用户维护。
 *
 * 勾选只在当前分组内有效：切换分组时清空已勾选项，避免「以为只选了 A 组，
 * 实际把 B 组里同名同邮箱的账号也一起批量操作了」这类误伤。
 */
const activeStage = computed<AccountStage | null>(() => accountsStore.filter.stages[0] ?? null)

/** 切换阶段（'all' 表示回到全部）；分组变了就清空勾选 */
function selectStage(stage: AccountStage | 'all'): void {
  const next: AccountStage[] = stage === 'all' || activeStage.value === stage ? [] : [stage]
  if (next[0] === activeStage.value) return
  accountsStore.filter.stages = next
  clearSelection()
}

/** 清空勾选，并重置范围勾选的锚点 */
function clearSelection(): void {
  accountsStore.selectedIds = []
  resetAnchor()
}

/** 搜索固定为智能搜索（邮箱 + 昵称 + 备注），不再提供字段切换 */
const SEARCH_PLACEHOLDER = '搜索邮箱 / 昵称 / 备注'

// ============ 批量查询 ============
const batchQueryOpen = ref(false)

/** 命中 / 未找到的统计，口径见 store 的 batchQuery（只看当前所在的一边，不受其它筛选影响） */
const batchQueryHits = computed(() => accountsStore.batchQuery ?? NO_BATCH_QUERY_HITS)

function applyBatchQuery(values: string[]): void {
  accountsStore.filter.queries = values
  batchQueryOpen.value = false
  const { hits, missing } = batchQueryHits.value
  const text = `批量查询 ${values.length} 个关键字：${hits} 个有结果${missing.length ? `，${missing.length} 个未找到` : ''}`
  missing.length ? message.warning(text) : message.success(text)
}

/**
 * 右键「设置备注」只作用于那一个账号，和批量入口共用同一个弹窗。
 * 有值时弹窗的目标就是它，否则是全部勾选项。
 */
const noteTarget = ref<Account | null>(null)
const noteIds = computed(() => (noteTarget.value ? [noteTarget.value.id] : accountsStore.selectedIds))

function closeNote(): void {
  batchNoteOpen.value = false
  noteTarget.value = null
}

/** 批量备注：覆盖式改写所选账号的备注，留空即清空 */
function applyBatchNote(note: string): void {
  const changed = accountsStore.setNoteForAccounts(noteIds.value, note)
  message.success(note.trim() ? `已为 ${changed} 个账号设置备注` : `已清空 ${changed} 个账号的备注`)
  closeNote()
}

/**
 * 一张带报错的卡片比同类卡片高出多少像素 = 报错行本身 + 它上面那道间距。
 *
 * 与 AccountCard 里 .error-line 的样式硬绑定，改那边的行高 / padding / 间距
 * 必须同步改这里，否则虚拟滚动算出的行高会和实际差一截：
 *   卡片   28（18 行高 + 上下 5px padding）+ 12（卡片竖向间距）= 40
 *   紧凑   28 + 8（紧凑模式收紧后的间距）= 36
 *   列表   24（padding 收成 3px）+ 8（折行间距，报错独占一行）= 32
 */
const ERROR_ROW_EXTRA: Record<AccountDisplayMode, number> = { card: 40, compact: 36, list: 32 }

/**
 * 有了这个值，虚拟滚动就只给「真的有报错卡片」的那一行加高，
 * 而不是一见到报错就把所有行一起抬高。
 */
function gridItemExtra(item: GridItem): number {
  if (item.kind !== 'account' || !item.account.lastError) return 0
  return ERROR_ROW_EXTRA[displayMode.value]
}

/**
 * 每种形态的单元格预估高度与最小列宽。
 *
 * 列宽给 list 一个不可能满足的值，列数就恒为 1 —— 虚拟滚动那边
 * 「宽度算列数」的逻辑不用为列表模式开分支。
 */
const gridLayout = computed(() => {
  switch (displayMode.value) {
    case 'compact':
      // 用量块压成两行后比卡片模式矮不少，首帧的预估值跟着调低
      return { minColumnWidth: 320, estimatedHeight: 219 }
    case 'list':
      // 用量块两行排布，一条约 70px，预估值按此取
      return { minColumnWidth: 100000, estimatedHeight: 76 }
    default:
      return { minColumnWidth: 320, estimatedHeight: 314 }
  }
})

/**
 * 当前是否只看「待支付」这一种阶段。
 *
 * 阶段 tab 是单选，但筛选条件也可能由别处（主页告警跳转）写进来，
 * 所以要求 stages 恰好只有这一项，判定条件才和用户看到的一致。
 */
const pendingPaymentView = computed(
  () =>
    accountsStore.filter.stages.length === 1 &&
    accountsStore.filter.stages[0] === 'pendingPayment'
)

/**
 * 列表顺序。
 *
 * 默认按添加时间降序（新的在前）：排序菜单已从工具栏移除，排序方式固定成这一种。
 *
 * 「待支付」阶段例外：按提链时间升序（先提链的在上面）。支付链接 24 小时失效，
 * 越早提的链接越先到期，把最急的排在最前面，用户从上往下处理就是先处理快过期的。
 * 没有提链时间的旧数据（paymentLinkAt 是后补字段）排在有时间的后面，不参与比较。
 */
const sorted = computed(() => {
  const list = [...accountsStore.filtered]
  if (pendingPaymentView.value) {
    return list.sort((a, b) => {
      const left = paymentLinkAtOf(a) ?? Number.POSITIVE_INFINITY
      const right = paymentLinkAtOf(b) ?? Number.POSITIVE_INFINITY
      return left - right
    })
  }
  return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
})

/** 网格数据：账号卡片 + 末尾一张「添加账号」卡 */
type GridItem = { kind: 'account'; account: Account } | { kind: 'add' }

const gridItems = computed<GridItem[]>(() => [
  ...sorted.value.map((account) => ({ kind: 'account' as const, account })),
  // 回收站里不提供「添加账号」卡
  ...(accountsStore.trashView ? [] : [{ kind: 'add' as const }])
])

function gridItemKey(item: GridItem): string {
  return item.kind === 'add' ? '__add__' : item.account.id
}

const gridRef = ref<{ scrollToTop: () => void } | null>(null)

/**
 * 回到顶部的触发条件：筛选条件（含搜索词）或回收站切换。
 *
 * 这里必须用「值快照」而不是把 sorted.length 之类的派生值塞进 watch 源：
 * 自动刷新会整体替换账号数据，派生的计算属性随之重算，
 * 只要 watch 源是每次新建的对象/数组，回调就会被触发，
 * 表现就是滚动中莫名跳回顶部。
 */
const scrollResetKey = computed(() =>
  JSON.stringify([accountsStore.filter, accountsStore.trashView])
)

watch(scrollResetKey, () => gridRef.value?.scrollToTop())

/** 账号上千时用 Set 做包含判断，别用 includes 扫数组 */
const selectedIdSet = computed(() => new Set(accountsStore.selectedIds))

/** 当前筛选结果里被勾选的数量，一次遍历同时支撑全选与半选状态 */
const visibleSelectedCount = computed(() => {
  let count = 0
  for (const account of sorted.value) {
    if (selectedIdSet.value.has(account.id)) count++
  }
  return count
})

/**
 * 批量刷新按钮的范围后缀：有勾选时只刷勾选的账号，把数量带到按钮上。
 * 取全部勾选数（含被筛选挡住的），与 batch() 实际处理的条数、「批量操作（N个）」一致。
 */
const batchScopeSuffix = computed(() =>
  accountsStore.selectedIds.length ? `（${accountsStore.selectedIds.length}个）` : ''
)

const allVisibleSelected = computed(
  () => sorted.value.length > 0 && visibleSelectedCount.value === sorted.value.length
)
const someVisibleSelected = computed(
  () => visibleSelectedCount.value > 0 && !allVisibleSelected.value
)

/** 在勾选集合上做增删：账号上千时用 Set 改再回写，避免逐条线性扫描 */
function updateSelection(mutate: (set: Set<string>) => void): void {
  const set = new Set(accountsStore.selectedIds)
  mutate(set)
  accountsStore.selectedIds = [...set]
}

/** 单击勾选；按住 Shift 勾选一段，Ctrl / Cmd + A 勾选当前筛选结果，Esc 取消全部（见 rangeSelect） */
const { toggle: toggleSelect, resetAnchor } = useRangeSelect({
  order: () => sorted.value.map((account) => account.id),
  apply: (ids, checked) =>
    updateSelection((set) => {
      for (const id of ids) checked ? set.add(id) : set.delete(id)
    }),
  selectAll: () => toggleSelectVisible(true),
  clear: () => {
    accountsStore.selectedIds = []
  }
})

/** 全选 / 取消全选当前筛选结果 */
function toggleSelectVisible(checked: boolean): void {
  updateSelection((set) => {
    for (const account of sorted.value) {
      if (checked) set.add(account.id)
      else set.delete(account.id)
    }
  })
}

function displayEmail(email: string): string {
  return maskedEmail(email, privacyMode.value)
}

function setBusy(id: string, action?: string): void {
  rowBusy.value = { ...rowBusy.value, [id]: action }
}

async function withBusy(id: string, action: string, fn: () => Promise<void>): Promise<void> {
  setBusy(id, action)
  try {
    await fn()
  } finally {
    setBusy(id, undefined)
  }
}

async function refreshKey(account: Account): Promise<void> {
  await withBusy(account.id, 'refresh-key', async () => {
    const res = await accountsStore.refreshToken(account.id)
    notifyResult(res, { success: '密钥已刷新', failPrefix: '刷新密钥失败' })
  })
}

async function refreshUsage(account: Account): Promise<void> {
  await withBusy(account.id, 'refresh-usage', async () => {
    const res = await accountsStore.checkStatus(account.id)
    notifyResult(res, { success: '用量与积分已更新', failPrefix: '刷新用量失败' })
  })
}

/** 用该账号凭证在外部 Chrome 的无痕窗口打开官网后台，与详情抽屉走同一个通道 */
async function openPortal(account: Account): Promise<void> {
  await withBusy(account.id, 'portal', async () => {
    const res = await window.api.openAccountPortal(toPlain(account))
    if (!res.success) message.error(res.error || '打开官网失败')
  })
}

/**
 * 打开该账号的 Stripe 订阅门户（取消订阅 / 改支付方式 / 下载发票都在门户里做）。
 * 门户链接要现场向 Kiro 换一次，所以有等待时间，按卡片上的 busy 转圈提示。
 */
async function openSubscriptionPortal(account: Account): Promise<void> {
  await withBusy(account.id, 'subscription-portal', async () => {
    const res = await window.api.openSubscriptionPortal(toPlain(account))
    if (!res.success) return void message.error(res.error || '打开订阅门户失败')
    // 没抢到无痕窗口时会退回系统默认浏览器，如实说明，别让用户以为是无痕开的
    if (res.data && !res.data.privateMode) {
      message.warning('没有找到可用的无痕浏览器，已用默认浏览器打开订阅门户')
    }
  })
}

/**
 * 点订阅标签要看的账号。
 * 查询与分流（开账单页 / 列档位 / 报错重试）都在弹窗里做，这里只负责挂弹窗，
 * 于是「点了就有反应」，不用先在卡片上干等一个小转圈。
 */
const subscriptionTarget = ref<Account | null>(null)

/** 点「待支付」阶段标签要付款的账号：弹窗里拉起外部 Chrome 自动填表 */
const payTarget = ref<Account | null>(null)

/**
 * 复制凭证 JSON。
 *
 * 内容直接复用导出弹窗的 OIDC JSON 格式（buildExportContent 的 'oidc' 分支），
 * 两处保持同一份字段定义：以后加字段只改 transfer.ts，不会出现「导出有、复制没有」。
 * 结果是单元素数组，能原样粘进批量添加，也被各家管理器认。
 */
function copyToken(account: Account): void {
  const { accessToken, refreshToken, clientId, clientSecret } = account.credentials
  if (!accessToken && !refreshToken && !clientId && !clientSecret) {
    return void message.warning('该账号没有可复制的凭证')
  }
  const content = buildExportContent('oidc', [account], {
    includeCredentials: true,
    appVersion: settingsStore.appInfo?.version ?? '1.0.0',
    groups: accountsStore.groups
  })
  copyText(content, '凭证 JSON 已复制到剪贴板')
}

function clearDeletedAccountUi(ids: string[]): void {
  const deleted = new Set(ids)
  if (editTarget.value && deleted.has(editTarget.value.id)) editTarget.value = null
  if (infoTarget.value && deleted.has(infoTarget.value.id)) infoTarget.value = null
  if (testTarget.value && deleted.has(testTarget.value.id)) testTarget.value = null
  if (usageTarget.value && deleted.has(usageTarget.value.id)) usageTarget.value = null
  const nextBusy = { ...rowBusy.value }
  for (const id of deleted) delete nextBusy[id]
  rowBusy.value = nextBusy
}

/** 放入 / 移出回收站，统一提示 */
function moveToTrash(ids: string[], trashed: boolean): void {
  const result = accountsStore.setTrashed(ids, trashed)
  if (result.error) return void message.error(result.error)
  clearDeletedAccountUi(ids)
  message.success(
    trashed ? `已将 ${result.changed} 个账号放入回收站` : `已将 ${result.changed} 个账号移出回收站`
  )
}

/**
 * 删除确认：正常列表里多一个「放入回收站」，冷藏起来以后还能移回；
 * 已经在回收站里的再删就是彻底删除，不再给这个选项。
 */
function confirmRemove(ids: string[], title: string, content: string | ReturnType<typeof h>): void {
  const doRemove = async (): Promise<void> => {
    const result = await accountsStore.removeAccounts(ids)
    if (result.error) return void message.error(result.error)
    if (!result.removed) return void message.warning('账号已不存在')
    clearDeletedAccountUi(ids)
    message.success(ids.length === 1 ? '已删除' : `已删除 ${result.removed} 个账号`)
  }
  confirmDelete({
    title,
    content,
    onOk: doRemove,
    onTrash: accountsStore.trashView ? undefined : () => moveToTrash(ids, true)
  })
}

function removeOne(account: Account): void {
  const inTrash = accountsStore.trashView
  // 关了删除确认时照旧直接删；放入回收站要走确认框里的按钮或右键菜单
  if (!settingsStore.settings.confirmBeforeDelete) {
    void accountsStore.removeAccounts([account.id]).then((result) => {
      if (result.error) return void message.error(result.error)
      clearDeletedAccountUi([account.id])
      message.success('已删除')
    })
    return
  }
  confirmRemove(
    [account.id],
    inTrash ? '彻底删除账号' : '删除账号',
    h('span', {}, [
      inTrash
        ? `确认彻底删除 ${displayEmail(account.email)}？删除后无法恢复。`
        : `确认删除 ${displayEmail(account.email)}？该操作不可撤销；也可以先放入回收站。`
    ])
  )
}

function removeSelected(): void {
  const ids = [...accountsStore.selectedIds]
  if (ids.length === 0) return void message.info('请先选择账号')
  const inTrash = accountsStore.trashView
  confirmRemove(
    ids,
    inTrash ? `彻底删除 ${ids.length} 个账号` : `删除 ${ids.length} 个账号`,
    inTrash ? '删除后无法恢复，建议先导出备份。' : '删除后无法恢复，建议先导出备份；也可以先放入回收站。'
  )
}

// ============ 官网删除账号 ============

/** 官网删除是否在进行：批量串行跑完之前不允许再发起一轮 */
const portalDeleting = ref(false)

/**
 * 在 Kiro 官网注销账号（与订阅管理「删除账号」Tab 同一个接口），单个与批量共用。
 *
 * 先二次确认，确认框里可选「成功后从本地移除」（默认勾选：注销后凭证立即失效，留着也用不了）。
 * 逐个串行执行，每个账号先按需续一次 token 再调接口；失败的账号原样留在本地，原因写进结果提示。
 */
function portalDelete(accounts: Account[]): void {
  if (accounts.length === 0) return void message.info('请先选择账号')
  if (portalDeleting.value) return void message.info('官网删除正在进行，请等它结束')

  const removeLocal = ref(true)
  const preview = accounts.slice(0, 5).map((a) => displayEmail(a.email))
  const more = accounts.length > preview.length ? `等 ${accounts.length} 个账号` : ''
  confirmDanger({
    title: accounts.length === 1 ? '在官网删除账号' : `在官网删除 ${accounts.length} 个账号`,
    okText: '确认删除',
    okButtonProps: { type: 'primary', danger: true },
    content: () =>
      h('div', { style: 'display:flex;flex-direction:column;gap:8px' }, [
        h('div', null, `${preview.join('、')}${more}`),
        h(
          'div',
          null,
          '会调用 Kiro 官网的删除账号接口（与设置页里「Delete account」效果相同），不打开浏览器。Kiro 侧的账号删除后无法恢复。'
        ),
        h(
          Checkbox,
          {
            checked: removeLocal.value,
            'onUpdate:checked': (value: boolean) => (removeLocal.value = value)
          },
          () => '成功后从本地移除'
        )
      ]),
    onOk: () => void runPortalDelete(accounts, removeLocal.value)
  })
}

async function runPortalDelete(accounts: Account[], removeLocal: boolean): Promise<void> {
  portalDeleting.value = true
  const key = 'portal-delete'
  const multi = accounts.length > 1
  if (multi) {
    batchProgress.value = `官网删除 0/${accounts.length}`
    message.open({ key, type: 'loading', content: h(BatchProgressText), duration: 0 })
  }

  const done: string[] = []
  const failures: string[] = []
  try {
    for (const [index, account] of accounts.entries()) {
      setBusy(account.id, 'portal-delete')
      try {
        const res = await window.api.deletePortalAccount(toPlain(await freshAccount(account)))
        const error = !res.success ? res.error : res.data?.success ? '' : res.data?.error
        if (error !== '') failures.push(`${account.email}：${error || '删除失败'}`)
        else done.push(account.id)
      } catch (error) {
        failures.push(`${account.email}：${error instanceof Error ? error.message : String(error)}`)
      } finally {
        setBusy(account.id, undefined)
      }
      if (multi) batchProgress.value = `官网删除 ${index + 1}/${accounts.length}`
    }

    let localError = ''
    if (removeLocal && done.length) {
      const removed = await accountsStore.removeAccounts(done)
      if (removed.error) localError = removed.error
      else clearDeletedAccountUi(done)
    }

    message.destroy(key)
    const suffix = localError ? `；本地移除失败：${localError}` : ''
    if (failures.length) {
      console.warn('[官网删除] 失败明细', failures)
      const text = multi
        ? `官网删除完成：成功 ${done.length}，失败 ${failures.length}（${failures[0]}${failures.length > 1 ? ' 等' : ''}）`
        : `官网删除失败：${failures[0].split('：').slice(1).join('：')}`
      message.warning(text + suffix, 6)
    } else if (localError) {
      message.warning(`官网已删除 ${done.length} 个账号${suffix}`, 6)
    } else {
      message.success(
        multi
          ? `已在官网删除 ${done.length} 个账号${removeLocal ? '，并已从本地移除' : ''}`
          : `已在官网删除${removeLocal ? '，并已从本地移除' : ''}`
      )
    }
  } finally {
    message.destroy(key)
    portalDeleting.value = false
  }
}

/** 卡片按钮：稳定的函数引用，理由同 cardHandlers */
function portalDeleteOne(account: Account): void {
  portalDelete([account])
}

// ============ 回收站 ============

/** 进出回收站时清空勾选：两边条目互不可见，勾选状态跨视图没有意义 */
function toggleTrashView(): void {
  accountsStore.trashView = !accountsStore.trashView
  accountsStore.selectedIds = []
  // 阶段 tab 在回收站里不显示，残留的筛选会让列表看起来是空的
  accountsStore.filter.stages = []
}

// ============ 右键菜单 ============

const normalMenu: ContextMenuItem[] = [
  { key: 'note', label: '设置备注', icon: EditOutlined },
  { key: 'subscription', label: '获取订阅链接', icon: CrownOutlined },
  { key: 'sold', label: '标记为已出售', icon: TagOutlined },
  { key: 'unsold', label: '取消已出售', icon: TagOutlined },
  { key: 'trash', label: '放入回收站', icon: RestOutlined, divided: true },
  { key: 'portal-delete', label: '在官网删除账号', icon: UserDeleteOutlined, danger: true },
  { key: 'remove', label: '删除该账号', icon: DeleteOutlined, danger: true }
]

const trashMenu: ContextMenuItem[] = [
  { key: 'restore', label: '移出回收站', icon: RollbackOutlined },
  { key: 'remove', label: '彻底删除', icon: DeleteOutlined, danger: true, divided: true }
]

/** 整页只有一个右键菜单实例；作用目标与高亮规则见 useCardContextMenu */
const contextMenu = useCardContextMenu<Account>({ selectedIds: toRef(accountsStore, 'selectedIds') })
const menuTargetIds = contextMenu.targetIds
const contextIds = contextMenu.highlight

/**
 * 卡片上「打开某个弹窗」类事件的稳定处理器。
 * 模板里写 `@info="infoTarget = item.account"` 会在每次渲染生成新的箭头函数，
 * 虚拟滚动里每张可见卡片都因此被判定 props 变化而整卡重新 patch；
 * 换成这里固定的函数引用后，只有数据真正变了的卡片才会更新。
 */
const cardHandlers = {
  info: (account: Account) => (infoTarget.value = account),
  copyEmail: (account: Account) => copyText(account.email, '邮箱已复制'),
  subscription: (account: Account) => (subscriptionTarget.value = account),
  pay: (account: Account) => (payTarget.value = account),
  edit: (account: Account) => (editTarget.value = account),
  usage: (account: Account) => (usageTarget.value = account)
}

/**
 * 信息弹窗里点「测活」：先关信息弹窗，再开测活弹窗。
 *
 * 不叠着开是因为两层 antd 弹窗的 z-index 各自自增，叠起来会压错层。
 * nextTick 等蒙层卸载后再挂载，避免两个弹窗的滚动锁互相顶掉。
 */
function fromInfo(kind: 'test', account: Account): void {
  infoTarget.value = null
  void nextTick(() => {
    if (kind === 'test') testTarget.value = account
  })
}

/** 作用于多项时，菜单文案带上数量 */
const contextMenuItems = computed<ContextMenuItem[]>(() => {
  const base = accountsStore.trashView ? trashMenu : normalMenu
  const count = menuTargetIds.value.length
  if (count <= 1) return base
  return base.map((item) => ({
    ...item,
    label: item.key === 'remove' ? `${accountsStore.trashView ? '彻底删除' : '删除'}所选账号（${count}个）` : `${item.label}（${count}个）`
  }))
})

function onContextMenu(key: string): void {
  const account = contextMenu.target.value
  if (!account) return
  const ids = menuTargetIds.value.length ? menuTargetIds.value : [account.id]
  // 多项时勾选集合就是这批目标（见 useCardContextMenu），直接复用各个批量入口
  const multi = ids.length > 1
  if (key === 'note') multi ? (batchNoteOpen.value = true) : (noteTarget.value = account)
  else if (key === 'subscription') {
    // 批量生成订阅链接在「订阅管理」页面统一做，这里多选时直接跳过去
    multi ? goSubscription() : (subscriptionTarget.value = account)
  } else if (key === 'sold') markSold([...ids], true)
  else if (key === 'unsold') markSold([...ids], false)
  else if (key === 'trash') moveToTrash([...ids], true)
  else if (key === 'restore') moveToTrash([...ids], false)
  else if (key === 'portal-delete') {
    portalDelete(multi ? accountsStore.accounts.filter((a) => ids.includes(a.id)) : [account])
  } else if (key === 'remove') multi ? removeSelected() : removeOne(account)
}

/**
 * 标记 / 取消「已出售」。
 * 标记后阶段固定为「已出售」，且清掉支付链接（卖掉的账号不该继续留在「待支付」）。
 */
function markSold(ids: string[], sold: boolean): void {
  const changed = accountsStore.setSold(ids, sold)
  if (!changed) return void message.info(sold ? '所选账号都已标记为已出售' : '所选账号都未标记出售')
  message.success(sold ? `已将 ${changed} 个账号标记为已出售` : `已取消 ${changed} 个账号的出售标记`)
}

/**
 * 清掉所选账号的支付链接。
 * 只处理真正有链接的那些，一个都没有时明确提示，避免用户以为按钮没生效。
 */
function clearPaymentLinks(ids: string[]): void {
  const changed = accountsStore.clearPaymentLink(ids)
  if (!changed) return void message.info('所选账号都没有支付链接')
  message.success(`已清除 ${changed} 个账号的支付链接`)
}

/**
 * 批量刷新密钥 / 用量。
 *
 * 只处理勾选的账号（含被当前筛选挡住、看不见的那些，顺序按界面当前排序）。
 * 未勾选时不做「刷全部」——自动刷新已经按扫描间隔把该刷的账号放进待刷新池，
 * 再给一个「一次刷完所有账号」的入口只会绕过限流保护。
 */
async function batch(kind: 'refresh' | 'check'): Promise<void> {
  if (!accountsStore.selectedIds.length) return void message.info('请先勾选要刷新的账号')

  /*
   * 勾选场景不做确定性失败的跳过：用户已经明确指定了目标，替他做决定反而困惑；
   * 卡片上的单个刷新按钮同样不受影响，异常账号始终留有手动重试的入口。
   * 勾选刷新直接执行、不入池——用户要的是现在就看结果。
   */
  const ids = batchTargets.value.map((a) => a.id)
  if (ids.length === 0) return void message.info('没有可操作的账号')

  const label = kind === 'refresh' ? '密钥刷新' : '用量刷新'
  const key = `batch-${kind}`

  // message 内容用自带响应式的组件渲染：进度变化时它自己重渲染，
  // 不依赖 message 对同 key 通知的内容更新机制（那条链路不保证及时刷新）
  batchProgress.value = `${label} 0/${ids.length}`
  message.open({ key, type: 'loading', content: h(BatchProgressText), duration: 0 })

  const res = await accountsStore.runBatch(ids, kind, (done, total) => {
    batchProgress.value = `${label} ${done}/${total}`
  })
  if (res.busy) {
    message.destroy(key)
    return void message.info(`「${accountsStore.task.label}」正在进行，请等它结束后再试`)
  }

  /*
   * 刚手动刷过的账号理应是最新的，把扫描轨道往后顺延一轮：
   * 否则下一次扫描会立刻把它们重新收进池子，过一会儿又被刷一遍。
   * 勾选刷新的都是「用户认为该刷」的号，顺延不会漏掉别的东西。
   * 用量的闲置轨道只在这批里有闲置账号时才顺延，见 scheduleUsageRefresh。
   */
  if (kind === 'refresh') accountsStore.scheduleKeyRefresh()
  else accountsStore.scheduleUsageRefresh(ids)

  // 收尾时销毁进度提示再弹结果，避免复用同 key 带来的更新不确定性
  message.destroy(key)
  if (res.failed || res.notRun?.length) {
    message.warning(
      `${label}完成：成功 ${res.success}，失败 ${res.failed}` +
        (res.notRun?.length ? `，因上游限流 ${res.notRun.length} 个未执行，请稍后再试` : '')
    )
    console.warn(res.messages)
  } else {
    message.success(`${label}完成：成功 ${res.success}`)
  }
}

</script>

<template>
  <div class="accounts-page">
    <div class="accounts-header">
      <!-- 第一行：搜索 + 主操作 -->
      <div class="toolbar">
        <a-tooltip title="批量查询">
          <a-button
            :type="accountsStore.filter.queries.length ? 'primary' : 'default'"
            aria-label="批量查询"
            @click="batchQueryOpen = true"
          >
            <template #icon><FileSearchOutlined /></template>
          </a-button>
        </a-tooltip>
        <a-input
          v-model:value="accountsStore.filter.search"
          allow-clear
          :placeholder="SEARCH_PLACEHOLDER"
          class="search-input"
        >
          <template #prefix><SearchOutlined /></template>
        </a-input>
        <BatchQueryTag
          v-if="accountsStore.filter.queries.length"
          :total="accountsStore.filter.queries.length"
          :hits="batchQueryHits.hits"
          :missing="batchQueryHits.missing"
          @edit="batchQueryOpen = true"
          @clear="accountsStore.filter.queries = []"
        />

        <span class="toolbar-spacer" />

        <a-button type="primary" @click="addOpen = true">
          <template #icon><PlusOutlined /></template>
          添加账号
        </a-button>
        <a-button @click="importOpen = true">
          <template #icon><UploadOutlined /></template>
          导入
        </a-button>
        <a-button @click="exportOpen = true">
          <template #icon><DownloadOutlined /></template>
          导出
        </a-button>
      </div>

      <!-- 阶段 tab：固定的五个业务阶段，单选，点当前 tab 取消回到「全部」 -->
      <div v-if="!accountsStore.trashView" class="stage-tabs">
        <button
          class="stage-tab"
          :class="{ on: activeStage === null }"
          @click="selectStage('all')"
        >
          全部
          <span class="stage-count">{{ stats.total }}</span>
        </button>
        <a-tooltip v-for="stage in ACCOUNT_STAGES" :key="stage" :title="ACCOUNT_STAGE_META[stage].hint">
          <button
            class="stage-tab"
            :class="{ on: activeStage === stage }"
            @click="selectStage(stage)"
          >
            {{ ACCOUNT_STAGE_META[stage].text }}
            <span class="stage-count">{{ stats.byStage[stage] }}</span>
          </button>
        </a-tooltip>
      </div>

      <!--
        第二行：筛选 / 刷新 / 批量 / 全选，全部从左侧起依次向右排。
        这里不放开头的 spacer：这排是操作区，不是「左边信息、右边按钮」的布局，
        留白会把按钮推到右边、和左侧阶段 tab 的起点对不齐。
      -->
      <div class="meta-bar">
        <a-tag v-if="activeFilterCount" color="purple" closable @close="clearFilter">
          筛选中 {{ activeFilterCount }} 项
        </a-tag>

        <a-popover
          v-model:open="filterOpen"
          trigger="click"
          placement="bottomRight"
          :get-popup-container="bodyPopupContainer"
        >
          <template #title>
            <span>筛选条件</span>
          </template>
          <template #content>
            <AccountFilterPanel v-if="filterOpen" />
          </template>
          <a-badge :count="activeFilterCount" :offset="[-4, 4]">
            <a-button :size="toolbarSize" :type="activeFilterCount ? 'primary' : 'default'">
              <template #icon><FilterOutlined /></template>
              筛选
            </a-button>
          </a-badge>
        </a-popover>

        <a-divider type="vertical" style="margin: 0 2px" />

        <!-- 两种刷新收进同一个菜单：它们互斥，全局任务状态一次只容得下一条 -->
        <!-- 批量刷新只作用于勾选账号：没勾选时置灰，避免误以为是「刷全部」 -->
        <a-dropdown :disabled="busy || !hasSelection">
          <a-tooltip :title="hasSelection ? '' : '请先勾选要刷新的账号'">
            <a-button :size="toolbarSize" :loading="refreshing" :disabled="!hasSelection && !busy">
              <template #icon><SyncOutlined /></template>
              {{ refreshButtonText }}
              <DownOutlined v-if="!refreshing" />
            </a-button>
          </a-tooltip>
          <template #overlay>
            <a-menu>
              <a-menu-item key="refresh" @click="batch('refresh')">
                <KeyOutlined />
                密钥{{ batchScopeSuffix }}
              </a-menu-item>
              <a-menu-item key="check" @click="batch('check')">
                <SyncOutlined />
                用量{{ batchScopeSuffix }}
              </a-menu-item>
            </a-menu>
          </template>
        </a-dropdown>

        <!-- 全选紧跟刷新：它属于「选择」这一步，位置不该被后面条件出现的批量按钮推走 -->
        <a-divider type="vertical" style="margin: 0 2px" />

        <a-checkbox
          :checked="allVisibleSelected"
          :indeterminate="someVisibleSelected"
          :disabled="sorted.length === 0"
          @change="(e: any) => toggleSelectVisible(e.target.checked)"
        >
          全选
        </a-checkbox>
        <template v-if="accountsStore.selectedIds.length">
          <span class="count-text">已选 {{ accountsStore.selectedIds.length }}</span>
          <a-button type="link" :size="toolbarSize" @click="accountsStore.selectedIds = []">
            清空
          </a-button>
        </template>

        <a-divider type="vertical" style="margin: 0 2px" />

        <!-- 回收站为空时不显示；正在看回收站时保留，否则清空后就没有返回入口了 -->
        <TrashToggle
          v-if="accountsStore.trashedCount || accountsStore.trashView"
          :active="accountsStore.trashView"
          :count="accountsStore.trashedCount"
          :size="toolbarSize"
          @toggle="toggleTrashView"
        />

        <!-- 回收站里只有「移出回收站 / 彻底删除」两种批量动作 -->
        <a-button
          v-if="accountsStore.trashView && accountsStore.selectedIds.length"
          :size="toolbarSize"
          @click="moveToTrash([...accountsStore.selectedIds], false)"
        >
          <template #icon><RollbackOutlined /></template>
          移出回收站（{{ accountsStore.selectedIds.length }}个）
        </a-button>

        <!-- 批量操作与删除都作用于全部勾选项（不受当前搜索影响） -->
        <a-dropdown v-if="!accountsStore.trashView && accountsStore.selectedIds.length">
          <a-button :size="toolbarSize">
            批量操作（{{ accountsStore.selectedIds.length }}个）
            <DownOutlined />
          </a-button>
          <template #overlay>
            <a-menu>
              <a-menu-item key="note" @click="batchNoteOpen = true">
                <EditOutlined />
                批量设置备注
              </a-menu-item>
              <a-menu-item key="models" @click="batchModelsOpen = true">
                <BranchesOutlined />
                批量检测可用模型
              </a-menu-item>
              <a-menu-item key="sold" @click="markSold([...accountsStore.selectedIds], true)">
                <TagOutlined />
                批量标记为已出售
              </a-menu-item>
              <a-menu-item key="unsold" @click="markSold([...accountsStore.selectedIds], false)">
                <TagOutlined />
                批量取消已出售
              </a-menu-item>
              <!-- 清链接后账号会离开「待支付」阶段，勾选随之清掉（见 store 的 clearPaymentLink） -->
              <a-menu-item
                key="clear-payment-link"
                @click="clearPaymentLinks([...accountsStore.selectedIds])"
              >
                <DisconnectOutlined />
                移除支付链接
              </a-menu-item>
              <!-- 批量生成订阅链接已独立成「订阅管理」页面，这里只负责跳过去 -->
              <a-menu-item key="subscription" @click="goSubscription">
                <CrownOutlined />
                批量生成订阅链接
              </a-menu-item>
              <a-menu-item
                key="portal-delete"
                danger
                :disabled="portalDeleting"
                @click="portalDelete(batchTargets)"
              >
                <UserDeleteOutlined />
                在官网删除账号
              </a-menu-item>
            </a-menu>
          </template>
        </a-dropdown>

        <a-button
          v-if="accountsStore.selectedIds.length"
          :size="toolbarSize"
          danger
          @click="removeSelected"
        >
          <template #icon><DeleteOutlined /></template>
          {{ accountsStore.trashView ? '彻底删除' : '删除' }}（{{ accountsStore.selectedIds.length }}个）
        </a-button>
      </div>
    </div>

    <div v-if="accountsStore.loading" class="grid-placeholder">
      <a-spin />
    </div>

    <!-- 没有任何账号时不铺网格，直接给引导 -->
    <div v-else-if="!accountsStore.accounts.length" class="grid-placeholder">
      <a-empty description="还没有账号，先添加或导入吧">
        <a-button type="primary" @click="addOpen = true">添加账号</a-button>
      </a-empty>
    </div>

    <div v-else-if="accountsStore.trashView && !sorted.length" class="grid-placeholder">
      <a-empty
        :description="accountsStore.trashedCount ? '回收站里没有符合条件的账号' : '回收站是空的'"
      >
        <a-button @click="toggleTrashView">返回账号列表</a-button>
      </a-empty>
    </div>

    <!-- 全量渲染交给虚拟滚动，上千个账号也只保留视口内的 DOM -->
    <!--
      key 绑定展示形态：切换形态时行高相差很大，而虚拟滚动量到的高度只允许变高，
      重挂载一次让它重新测量，省掉一套「重置测量」的对外接口。
    -->
    <VirtualGrid
      v-else
      ref="gridRef"
      :key="displayMode"
      :items="gridItems"
      :item-key="gridItemKey"
      :item-extra="gridItemExtra"
      :min-column-width="gridLayout.minColumnWidth"
      :gap="displayMode === 'list' ? 8 : 14"
      :estimated-height="gridLayout.estimatedHeight"
    >
      <template #default="{ item }">
        <AccountCard
          v-if="item.kind === 'account'"
          :account="item.account"
          :selected="selectedIdSet.has(item.account.id)"
          :context-active="contextIds.has(item.account.id)"
          :busy-action="rowBusy[item.account.id]"
          :mode="displayMode"
          @toggle-select="toggleSelect"
          @info="cardHandlers.info"
          @copy-email="cardHandlers.copyEmail"
          @portal="openPortal"
          @subscription-portal="openSubscriptionPortal"
          @subscription="cardHandlers.subscription"
          @pay="cardHandlers.pay"
          @edit="cardHandlers.edit"
          @remove="removeOne"
          @portal-delete="portalDeleteOne"
          @refresh-key="refreshKey"
          @refresh-usage="refreshUsage"
          @copy-token="copyToken"
          @usage="cardHandlers.usage"
          @contextmenu="contextMenu.show"
        />
        <button
          v-else
          class="add-card"
          :class="{ 'add-card-row': displayMode === 'list' }"
          @click="addOpen = true"
        >
          <PlusOutlined class="add-card-icon" />
          <span class="add-card-title">添加账号</span>
          <span class="add-card-sub muted">在线登录或粘贴凭证</span>
        </button>
      </template>
    </VirtualGrid>

    <div
      v-if="!accountsStore.trashView && !sorted.length && accountsStore.accounts.length"
      class="no-match muted"
    >
      没有匹配筛选条件的账号
    </div>

    <!-- 所有重型弹层仅在用户实际打开时挂载，避免列表首帧执行其 setup 与监听逻辑。 -->
    <AddAccountModal v-if="addOpen" v-model:open="addOpen" @open-import="openImport" />
    <ImportAccountsModal v-if="importOpen" v-model:open="importOpen" />
    <ExportAccountsModal
      v-if="exportOpen"
      v-model:open="exportOpen"
      :selected-ids="accountsStore.selectedIds"
    />
    <CardContextMenu
      :open="contextMenu.state.open"
      :x="contextMenu.state.x"
      :y="contextMenu.state.y"
      :items="contextMenuItems"
      @select="onContextMenu"
      @close="contextMenu.hide"
    />
    <EditAccountModal v-if="editTarget" :account="editTarget" @close="editTarget = null" />
    <BatchQueryModal
      v-if="batchQueryOpen"
      fields="邮箱、昵称、备注"
      :initial="accountsStore.filter.queries"
      placeholder="a@gmail.com&#10;@outlook.com&#10;备注里的关键字"
      @submit="applyBatchQuery"
      @close="batchQueryOpen = false"
    />
    <BatchNoteModal
      v-if="batchNoteOpen || noteTarget"
      :ids="noteIds"
      :initial="noteTarget?.note"
      entity="账号"
      @submit="applyBatchNote"
      @close="closeNote"
    />
    <BatchModelsModal
      v-if="batchModelsOpen"
      :accounts="batchTargets"
      @close="batchModelsOpen = false"
    />
    <AccountInfoModal
      v-if="infoTarget"
      :account="infoTarget"
      @test="fromInfo('test', $event)"
      @close="infoTarget = null"
    />
    <AccountTestModal v-if="testTarget" :account="testTarget" @close="testTarget = null" />
    <UsageHistoryModal
      v-if="usageTarget"
      :account="usageTarget"
      @close="usageTarget = null"
    />
    <SubscriptionModal
      v-if="subscriptionTarget"
      :account="subscriptionTarget"
      @close="subscriptionTarget = null"
    />
    <PayInAppModal
      v-if="payTarget"
      :account="payTarget"
      @close="payTarget = null"
    />
  </div>
</template>

<style scoped>
/* 整页占满内容区，让顶栏固定、卡片区独立滚动 */
.accounts-page {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

/* 固定顶栏：搜索筛选 + 全选统计 */
.accounts-header {
  flex: 0 0 auto;
  background: var(--kal-body-bg);
}

/* 加载中 / 空状态占位：占满剩余高度并居中 */
.grid-placeholder {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  place-items: center;
}

.no-match {
  flex: 0 0 auto;
  padding: 6px 0 2px;
  text-align: center;
  font-size: 13px;
}

.toolbar {
  margin-bottom: 10px;
}

/*
 * 搜索框：原先它被包在 SearchScopeInput 的 flex 组里，宽度由那个组约束。
 * 现在直接放进工具栏，得自己限制宽度，否则会把右侧按钮挤走。
 */
.search-input {
  width: 320px;
  max-width: 40vw;
}

/*
 * 阶段 tab：固定的五个业务阶段，形态与列表页的筛选条一致 ——
 * 一行按钮，选中项用主题色描边 + 浅底，计数跟在名字后面。
 */
.stage-tabs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
}

.stage-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 12px;
  border: 1px solid var(--kal-border);
  border-radius: 999px;
  background: transparent;
  color: inherit;
  font-size: 13px;
  line-height: 20px;
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    background-color 0.15s ease,
    color 0.15s ease;
}

.stage-tab:hover {
  border-color: var(--kal-primary);
}

.stage-tab.on {
  border-color: var(--kal-primary);
  background: color-mix(in srgb, var(--kal-primary) 10%, transparent);
  color: var(--kal-primary);
  font-weight: 600;
}

.stage-count {
  font-size: 12px;
  color: var(--kal-muted);
  font-variant-numeric: tabular-nums;
}

.stage-tab.on .stage-count {
  color: var(--kal-primary);
}

/* 统计与工具图标行 */
.meta-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 12px;
  font-size: 13px;
}

/* 勾选数量紧跟在「全选」后面，与旁边的按钮保持同一基线 */
.meta-bar .count-text {
  color: var(--kal-muted);
  white-space: nowrap;
}

/* 末尾的「添加账号」卡片：虚线框，高度跟着单元格走 */
.add-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 20px;
  cursor: pointer;
  border: 1px dashed var(--kal-border);
  border-radius: 16px;
  /* 和账号卡片同一个底色，只用虚线边框区分 */
  background: var(--kal-card-bg);
  color: inherit;
  transition:
    border-color 0.16s ease,
    box-shadow 0.16s ease;
}

.add-card:hover {
  border-color: var(--kal-primary);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.08);
}

/* 列表模式下它是一条通栏，图标与文字横排，高度与账号行看齐 */
.add-card-row {
  flex-direction: row;
  gap: 8px;
  padding: 10px;
  border-radius: 12px;
}

.add-card-row .add-card-icon {
  font-size: 18px;
}

.add-card-row .add-card-title {
  font-size: 13.5px;
}

.add-card-icon {
  font-size: 26px;
  color: var(--kal-primary);
}

.add-card-title {
  font-size: 15px;
  font-weight: 600;
}

.add-card-sub {
  font-size: 12px;
}
</style>
