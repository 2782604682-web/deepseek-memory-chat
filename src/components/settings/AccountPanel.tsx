import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { bindAuthEvents, sendCode, signOut, startOAuth, syncApiKeyUp, useAuth, verifyCode } from '../../services/cloud/auth.js'
import { fullSync, countLocalSessions, countRemoteSessions, pushAllSessions, useSync } from '../../services/cloud/sync.js'
import { setMemorySetting, useSettings } from '../../services/settings.js'
import { Button } from '../base/Button.js'
import cellStyles from './Settings.module.css'
import styles from './Memory.module.css'

/** 账号与同步面板：登录态、OTP 登录、OAuth、同步状态 */
export const AccountPanel = () => {
  const t = useTranslate()
  const user = useAuth((state) => state.user)
  const ready = useAuth((state) => state.ready)
  const syncEnabled = useSettings((state) => state.cloudSyncEnabled)
  const running = useSync((state) => state.running)
  const lastSyncAt = useSync((state) => state.lastSyncAt)
  const syncError = useSync((state) => state.error)

  useEffect(() => bindAuthEvents(), [])

  const syncStatus = syncEnabled
    ? running
      ? t('accountSyncRunning')
      : lastSyncAt
        ? t('accountSyncStatus', { time: new Date(lastSyncAt).toLocaleString() })
        : t('accountSyncNever')
    : `${t('accountSyncEnabled')} · OFF`

  return (
    <div className={styles.panel}>
      <div className={cellStyles.cell}>
        <div className={cellStyles.label}>{t('accountTitle')}</div>
        <div className={cellStyles.description}>{t('accountDescription')}</div>
      </div>
      {!ready ? <div className={styles.hint}>…</div> : user ? <SignedIn /> : <SignInForm />}
      {user ? <SyncDiagnostics /> : null}
      <div className={cellStyles.cell + ' ' + cellStyles.row}>
        <div className={cellStyles.text}>
          <div className={cellStyles.label}>{t('accountSyncEnabled')}</div>
          <div className={clsx(cellStyles.description, syncError && cellStyles.error)}>
            {syncError ? t('accountSyncError', { message: syncError }) : syncStatus}
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={syncEnabled}
          className={cellStyles.cellButton}
          onClick={() => void setMemorySetting('cloudSyncEnabled', !syncEnabled)}
        >
          {syncEnabled ? 'ON' : 'OFF'}
        </button>
      </div>
    </div>
  )
}

const SignedIn = () => {
  const t = useTranslate()
  const user = useAuth((state) => state.user)!
  const running = useSync((state) => state.running)
  const syncEnabled = useSettings((state) => state.cloudSyncEnabled)
  const [apiKeyMessage, setApiKeyMessage] = useState<string | null>(null)

  return (
    <>
      <div className={cellStyles.cell + ' ' + cellStyles.row}>
        <div className={cellStyles.text}>
          <div className={cellStyles.label}>
            {t('accountLoggedInAs', { name: user.name || user.phone || user.email || user.id.slice(0, 8) })}
          </div>
        </div>
        <div className={styles.editorFlags}>
          <Button variant="outlined" size="s" disabled={running || !syncEnabled} onClick={() => void fullSync()}>
            {t('accountSyncNow')}
          </Button>
          <Button variant="dangerOutlined" size="s" onClick={() => void signOut()}>
            {t('accountLogout')}
          </Button>
        </div>
      </div>
      <div className={cellStyles.cell + ' ' + cellStyles.row}>
        <div className={cellStyles.text}>
          <div className={cellStyles.label}>{t('accountApiKeySync')}</div>
          {apiKeyMessage ? <div className={cellStyles.description}>{apiKeyMessage}</div> : null}
        </div>
        <Button
          variant="outlined"
          size="s"
          onClick={async () => {
            const { useSettings: getSettings } = await import('../../services/settings.js')
            const apiKey = getSettings.getState().apiKey
            if (!apiKey) {
              setApiKeyMessage(t('changeApiKey'))
              return
            }
            try {
              await syncApiKeyUp(apiKey, user.id)
              setApiKeyMessage(t('accountApiKeySynced'))
            } catch (error) {
              setApiKeyMessage(error instanceof Error ? error.message : String(error))
            }
          }}
        >
          {t('accountApiKeySyncNow')}
        </Button>
      </div>
    </>
  )
}

const SignInForm = () => {
  const t = useTranslate()
  const busy = useAuth((state) => state.busy)
  const error = useAuth((state) => state.error)
  const [recipient, setRecipient] = useState('')
  const [code, setCode] = useState('')
  const [sent, setSent] = useState(false)
  const [cooldown, setCooldown] = useState(0)

  useEffect(() => {
    if (cooldown <= 0) {
      return
    }
    const timer = setTimeout(() => setCooldown((value) => value - 1), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!sent) {
      await sendCode(recipient.trim())
      if (!useAuth.getState().error) {
        setSent(true)
        setCooldown(60)
      }
      return
    }
    const ok = await verifyCode(recipient.trim(), code.trim())
    if (ok) {
      void fullSync()
    }
  }

  return (
    <form className={styles.signIn} onSubmit={(event) => void onSubmit(event)}>
      <input
        className={styles.textInput}
        type="text"
        inputMode="email"
        autoCapitalize="off"
        autoCorrect="off"
        placeholder={recipient.includes('@') ? t('accountEmail') : t('accountPhonePlaceholder')}
        value={recipient}
        disabled={busy || sent}
        onChange={(event) => setRecipient(event.target.value)}
      />
      {sent ? (
        <input
          className={styles.textInput}
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder={t('accountCodePlaceholder')}
          value={code}
          disabled={busy}
          onChange={(event) => setCode(event.target.value)}
          autoFocus
        />
      ) : null}
      <Button variant="primary" size="m" type="submit" disabled={busy || !recipient.trim() || (sent && !code.trim())}>
        {busy ? '…' : sent ? t('accountVerify') : t('accountSendCode')}
      </Button>
      {cooldown > 0 && sent ? <span className={styles.unit}>{t('accountResendIn', { count: cooldown })}</span> : null}
      {error ? <div className={cellStyles.error}>{error}</div> : null}
      <div className={styles.orRow}>
        <span>{t('accountOr')}</span>
      </div>
      <div className={styles.oauthRow}>
        <Button variant="outlined" size="m" type="button" disabled={busy} onClick={() => void startOAuth('wechat')}>
          {t('accountWechat')}
        </Button>
        <Button variant="outlined" size="m" type="button" disabled={busy} onClick={() => void startOAuth('workbuddy')}>
          {t('accountWorkbuddy')}
        </Button>
      </div>
    </form>
  )
}

const clsx = (...values: (string | false | null | undefined)[]) => values.filter(Boolean).join(' ')

/**
 * 同步诊断：把「本地有几个对话 / 云端有几个」直接摆出来，
 * 再给一个一键补传按钮。同步出问题时不用靠猜，也不用开控制台。
 */
const SyncDiagnostics = () => {
  const t = useTranslate()
  const [local, setLocal] = useState<number | null>(null)
  const [remote, setRemote] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<string | null>(null)

  const refresh = async () => {
    setLocal(await countLocalSessions().catch(() => null))
    setRemote(await countRemoteSessions().catch(() => null))
  }

  useEffect(() => {
    void refresh()
  }, [])

  return (
    <div className={cellStyles.cell + ' ' + cellStyles.row}>
      <div className={cellStyles.text}>
        <div className={cellStyles.label}>{t('accountDiagTitle')}</div>
        <div className={cellStyles.description}>
          {t('accountDiagCounts', {
            local: local ?? '—',
            remote: remote ?? '—',
          })}
        </div>
        {result ? <div className={cellStyles.description}>{result}</div> : null}
      </div>
      <div className={styles.editorFlags}>
        <Button variant="outlined" size="s" disabled={busy} onClick={() => void refresh()}>
          {t('accountDiagRefresh')}
        </Button>
        <Button
          variant="outlined"
          size="s"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            setResult(null)
            try {
              const res = await pushAllSessions()
              setResult(
                t('accountPushAllResult', { ok: res.ok, failed: res.failed }) +
                  (res.error ? ` · ${res.error}` : '')
              )
              await refresh()
            } catch (error) {
              setResult(error instanceof Error ? error.message : String(error))
            } finally {
              setBusy(false)
            }
          }}
        >
          {t('accountPushAll')}
        </Button>
      </div>
    </div>
  )
}
