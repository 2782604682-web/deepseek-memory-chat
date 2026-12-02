import { createRoot } from 'react-dom/client'
import { App } from './app/App.js'
import { setupTheme } from './app/theme.js'
import { ensureKatex } from './services/markdown/katex.js'
import { bootstrapApp } from './services/cloud/bootstrap.js'
import './app/theme.css'
import './app/global.css'

ensureKatex()
setupTheme()

createRoot(document.getElementById('root') as HTMLElement).render(<App />)

// 本地数据与登录态在渲染后异步装配：首屏不受网络影响，离线时记忆功能照常可用
void bootstrapApp()

// 注册 service worker：安装到主屏幕后可离线打开，接口请求不进缓存
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => undefined)
  })
}
