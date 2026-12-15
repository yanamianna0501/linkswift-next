import type { Provider } from '@linkswift/protocol'
import type { Adapter } from './common'
import { baidu } from './baidu'
import { aliyun } from './aliyun'
import { mcloud } from './mcloud'
import { tcloud } from './tcloud'
import { xunlei } from './xunlei'
import { guangya } from './guangya'
import { quark } from './quark'
import { uc } from './uc'
import { pan123 } from './123pan'
import { mockdrive } from './mockdrive'

export type { Adapter, AdapterCode, AdapterContext, Expansion, ExpansionCursor, RequiredHeader, Resolution, ResolveOptions, Selection, TempSaved } from './types'
export { buildBaiduOAuthUrl, readBaiduOAuthCallback } from './baidu'

export const adapters: Record<Provider, Adapter> = {
  baidu, aliyun, mcloud, tcloud, xunlei, guangya, quark, uc, '123pan': pan123, mockdrive,
}
