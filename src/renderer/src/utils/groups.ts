// 分组相关的公用小工具：账号列表的分组语义集中在这里
//
// 账号页已改用固定阶段 tab（见 shared/accountStage），建组 / 改名 / 拖动排序 /
// 批量归组的界面都撤掉了，这里只留筛选这一个函数。
// 分组数据本身仍然保留：老备份里带着 groupIds，恢复时要按它匹配。
import { groupIdsOf, type Groupable } from '@shared/itemGroups'

/**
 * 筛选里代表「未分组」的哨兵值。
 * 用一个不可能与 uuid 冲突的字符串，这样「未分组」能和普通分组一样被勾选，
 * 不必再为它单独加一个布尔开关。
 */
export const UNGROUPED = '__none__'

/**
 * 分组筛选：所选分组里命中任一即可；UNGROUPED 表示「没有任何有效分组」。
 * exists 判断分组是否还存在，被删分组的残留 id 按不存在处理。
 */
export function matchesGroupFilter(
  item: Groupable,
  selected: ReadonlySet<string>,
  exists: (id: string) => boolean
): boolean {
  // 筛选对每个条目都要跑一遍，直接遍历、不分配中间数组
  let hasValid = false
  for (const id of groupIdsOf(item)) {
    if (!exists(id)) continue
    if (selected.has(id)) return true
    hasValid = true
  }
  return !hasValid && selected.has(UNGROUPED)
}
