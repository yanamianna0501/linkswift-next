import { createUcFamilyAdapter } from './uc-family'

export const uc = createUcFamilyAdapter({
  endpoint: 'https://pc-api.uc.cn/1/clouddrive/file/download?pr=UCBrowser&fr=pc&sys=win32&ve=1.8.8',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) uc-cloud-drive/1.8.8 Chrome/100.0.4896.160 Electron/18.3.5.16-b62cf9c50d Safari/537.36 Channel/ucpan_other_ch',
  clientHint: '"Not=A?Brand";v="99", "Chromium";v="100", "Google Chrome";v="100"',
  cookieHosts: ['uc.cn', 'ucweb.com'],
})
