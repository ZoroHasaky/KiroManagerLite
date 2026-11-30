<script setup lang="ts">
import { reactive, watch } from 'vue'
import { message } from 'ant-design-vue'
import RegionSelect from '@/components/common/RegionSelect.vue'
import { useAccountsStore } from '@/stores/accounts'
import { DEFAULT_REGION } from '@shared/regions'
import type { Account } from '@shared/types'

const props = defineProps<{ account: Account | null }>()
const emit = defineEmits<{ close: [] }>()

const accountsStore = useAccountsStore()

const form = reactive({
  nickname: '',
  note: '',
  password: '',
  refreshToken: '',
  clientId: '',
  clientSecret: '',
  region: DEFAULT_REGION
})

/** 打开弹窗时的凭证原值，保存时据此判断用户到底改了哪几项 */
const opened = { refreshToken: '', clientId: '', clientSecret: '', region: DEFAULT_REGION }

watch(
  () => props.account,
  (account) => {
    if (!account) return
    form.nickname = account.nickname ?? ''
    form.note = account.note ?? ''
    form.password = account.password ?? ''
    form.refreshToken = account.credentials.refreshToken ?? ''
    form.clientId = account.credentials.clientId ?? ''
    form.clientSecret = account.credentials.clientSecret ?? ''
    form.region = account.credentials.region ?? DEFAULT_REGION
    opened.refreshToken = form.refreshToken
    opened.clientId = form.clientId
    opened.clientSecret = form.clientSecret
    opened.region = form.region
  },
  { immediate: true }
)

function submit(): void {
  const account = props.account
  if (!account) return
  if (!form.refreshToken.trim()) return void message.warning('Refresh Token 不能为空')

  /*
   * 凭证以 store 里的最新值为底，只覆盖用户实际改过的字段。
   *
   * 弹窗开着的这段时间里，自动刷新可能已经把 token 轮换过了；
   * 按打开时的快照整份写回，会把作废的旧 refreshToken 盖回去，账号下次刷新就失效。
   */
  const latest = accountsStore.get(account.id) ?? account
  const credentials = { ...latest.credentials }
  const refreshToken = form.refreshToken.trim()
  const tokenChanged = refreshToken !== opened.refreshToken.trim()
  if (tokenChanged) {
    credentials.refreshToken = refreshToken
    // 换了 refreshToken 原来的 accessToken 就对不上了，让下次刷新立刻换新
    credentials.accessToken = ''
    credentials.expiresAt = 0
    // 用户手填的值要能盖过库里的版本（见主进程 saveAccountDataMerged）
    credentials.updatedAt = Date.now()
  }
  if (form.clientId.trim() !== opened.clientId.trim()) {
    credentials.clientId = form.clientId.trim() || undefined
  }
  if (form.clientSecret.trim() !== opened.clientSecret.trim()) {
    credentials.clientSecret = form.clientSecret.trim() || undefined
  }
  if (form.region.trim() !== opened.region.trim()) {
    credentials.region = form.region.trim() || DEFAULT_REGION
  }

  accountsStore.updateAccount(account.id, {
    nickname: form.nickname.trim() || undefined,
    note: form.note.trim() || undefined,
    password: form.password.trim() || undefined,
    credentials,
    // 换了凭证就给它重新进入自动刷新的机会；expired / error 是针对旧凭证的结论
    ...(tokenChanged && latest.status !== 'banned'
      ? { status: 'unknown' as const, lastError: undefined }
      : {})
  })
  message.success('已保存')
  emit('close')
}
</script>

<template>
  <a-modal
    :open="!!props.account"
    title="编辑账号"
    width="580px"
    ok-text="保存"
    cancel-text="取消"
    @ok="submit"
    @cancel="emit('close')"
  >
    <a-form layout="vertical">
      <a-form-item label="邮箱">
        <a-input :value="props.account?.email" disabled />
      </a-form-item>
      <a-row :gutter="12">
        <a-col :span="12">
          <a-form-item label="昵称">
            <a-input v-model:value="form.nickname" allow-clear />
          </a-form-item>
        </a-col>
        <a-col :span="12">
          <a-form-item label="注册密码">
            <a-input v-model:value="form.password" allow-clear />
          </a-form-item>
        </a-col>
      </a-row>
      <a-form-item label="备注">
        <a-textarea v-model:value="form.note" :rows="2" allow-clear />
      </a-form-item>
      <a-form-item label="Refresh Token">
        <a-textarea v-model:value="form.refreshToken" :rows="3" />
      </a-form-item>
      <a-row :gutter="12">
        <a-col :span="12">
          <a-form-item label="Client ID">
            <a-input v-model:value="form.clientId" allow-clear />
          </a-form-item>
        </a-col>
        <a-col :span="12">
          <a-form-item label="Client Secret">
            <a-input-password v-model:value="form.clientSecret" allow-clear />
          </a-form-item>
        </a-col>
      </a-row>
      <a-form-item label="区域">
        <RegionSelect v-model:value="form.region" />
      </a-form-item>
    </a-form>
  </a-modal>
</template>
