import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useAuth } from '../../services/cloud/auth.js'
import { useSettings } from '../../services/settings.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { Button } from '../base/Button.js'
import styles from './SyncNotice.module.css'

/** 记住这台设备曾经登录过：只有"曾经同步过、现在没登录"才提示 */
const KNOWN_KEY = 'chat-demo:cloud-known'

/**
 * 登出静默提示。
 * 同步停摆时界面装作一切正常，是最容易让人误判的情况：
 * 对话还在本机、也看不出哪里不对，但另一台设备永远收不到新内容。
 */
export const SyncNotice = () => {
  const t = useTranslate()
  const user = useAuth((state) => state.user)
  const ready = useAuth((state) => state.ready)
  const syncEnabled = useSettings((state) => state.cloudSyncEnabled)
  const [known, setKnown] = useState(() => {
    try {
      return localStorage.getItem(KNOWN_KEY) === '1'
    } catch {
      return false
    }
  })
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    if (!user) {
      return
    }
    setKnown(true)
    try {
      localStorage.setItem(KNOWN_KEY, '1')
    } catch {
      // 隐私模式下写不了，提示照常基于内存状态
    }
  }, [user])

  if (!ready || user || !known || !syncEnabled || dismissed) {
    return null
  }

  return (
    <div className={styles.notice} role="status">
      <span className={styles.text}>{t('syncPausedNotice')}</span>
      <Button variant="outlined" size="s" onClick={() => openSettings('account')}>
        {t('syncPausedAction')}
      </Button>
      <button
        type="button"
        className={styles.close}
        aria-label={t('cancel')}
        onClick={() => setDismissed(true)}
      >
        ×
      </button>
    </div>
  )
}
