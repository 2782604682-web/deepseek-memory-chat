import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { SAFE_HISTORY_TOKENS, setMemorySetting, useSettings } from '../../services/settings.js'
import { useChatStore } from '../../services/chat/store.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { getLatestCheckpoint, deleteCheckpoints } from '../../services/chat/compactionStore.js'
import { compactSession } from '../../services/chat/store.js'
import { estimateLocalMessageTokens } from '../../services/chat/contextBudget.js'
import type { CompactionCheckpoint } from '../../services/chat/compaction.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Markdown } from '../markdown/Markdown.js'
import styles from './Memory.module.css'
import cellStyles from './Settings.module.css'

/** 上下文管理面板：预算、压缩阈值、当前会话的摘要状态 */
export const ContextPanel = () => {
  const t = useTranslate()
  const s = useSettings()
  const activeId = useChatStore((state) => state.activeId)
  const session = useChatStore((state) =>
    state.activeId !== null && Object.hasOwn(state.sessionCache, state.activeId)
      ? state.sessionCache[state.activeId]
      : undefined
  )
  const [checkpoint, setCheckpoint] = useState<CompactionCheckpoint | null>(null)
  const [historyTokens, setHistoryTokens] = useState(0)
  const [totalMessages, setTotalMessages] = useState(0)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [showSummary, setShowSummary] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)

  useEffect(() => {
    void (async () => {
      if (!activeId) {
        setCheckpoint(null)
        setHistoryTokens(0)
        setTotalMessages(0)
        return
      }
      const latest = await getLatestCheckpoint(activeId)
      setCheckpoint(latest ?? null)
      if (session) {
        const visible = getVisibleMessages(session)
        setTotalMessages(visible.length)
        setHistoryTokens(visible.reduce((sum, message) => sum + estimateLocalMessageTokens(message), 0))
      }
    })()
  }, [activeId, session?.messages.length, session?.updatedAt])

  const num = (key: 'maxHistoryTokens' | 'keepRecentRounds' | 'compactThresholdTokens' | 'compactKeepRecentRounds', min: number, max: number) => ({
    type: 'number' as const,
    min,
    max,
    className: styles.numberInput,
    value: s[key],
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => void setMemorySetting(key, Math.min(max, Math.max(min, Number(event.target.value) || min))),
  })

  return (
    <div className={styles.panel}>
      <Cell label={t('contextTitle')} />
      <Cell
        label={t('contextBudget')}
        description={t('contextBudgetDescription')}
        action={
          <button type="button" role="switch" aria-checked={s.contextBudgetEnabled} className={cellStyles.cellButton} onClick={() => void setMemorySetting('contextBudgetEnabled', !s.contextBudgetEnabled)}>
            {s.contextBudgetEnabled ? 'ON' : 'OFF'}
          </button>
        }
      />
      {s.contextBudgetEnabled ? (
        <div className={styles.budgetRow}>
          <label className={styles.budgetLabel}>{t('contextMaxHistory')} <input {...num('maxHistoryTokens', 2000, SAFE_HISTORY_TOKENS)} step={1000} /> <span className={styles.unit}>tokens</span></label>
          <label className={styles.budgetLabel}>{t('contextKeepRecent')} <input {...num('keepRecentRounds', 0, 20)} /></label>
        </div>
      ) : null}
      <Cell
        label={t('contextAutoCompact')}
        description={t('contextAutoCompactDescription')}
        action={
          <button type="button" role="switch" aria-checked={s.autoCompact} className={cellStyles.cellButton} onClick={() => void setMemorySetting('autoCompact', !s.autoCompact)}>
            {s.autoCompact ? 'ON' : 'OFF'}
          </button>
        }
      />
      {s.autoCompact ? (
        <div className={styles.budgetRow}>
          <label className={styles.budgetLabel}>{t('contextCompactThreshold')} <input {...num('compactThresholdTokens', 4000, SAFE_HISTORY_TOKENS)} step={1000} /> <span className={styles.unit}>tokens</span></label>
          <label className={styles.budgetLabel}>{t('contextCompactKeep')} <input {...num('compactKeepRecentRounds', 1, 30)} /></label>
        </div>
      ) : null}
      {activeId && session ? (
        <Cell
          label={session.title || t('untitledChat')}
          description={
            checkpoint
              ? t('contextSummaryProgress', {
                  covered: checkpoint.coveredIds.length,
                  total: totalMessages || checkpoint.coveredIds.length,
                })
              : `${t('contextSummaryEmpty')} · ~${historyTokens.toLocaleString()} tokens`
          }
          action={
            <div className={styles.editorFlags}>
              {checkpoint ? (
                <Button variant="outlined" size="s" onClick={() => setShowSummary(true)}>
                  {t('contextShowSummary')}
                </Button>
              ) : null}
              <Button
                variant="outlined"
                size="s"
                disabled={busy}
                onClick={async () => {
                  setBusy(true)
                  setMessage(null)
                  try {
                    const apiKey = useSettings.getState().apiKey
                    if (!apiKey) {
                      setMessage(t('changeApiKey'))
                      return
                    }
                    // 一次点击连压 4 段：每段最多 60k token / 1000 条消息，长历史点几次就能追上
                    let latest = null as Awaited<ReturnType<typeof compactSession>> | null
                    for (let i = 0; i < 4; i += 1) {
                      const result = await compactSession(
                        activeId,
                        getVisibleMessages(session),
                        apiKey,
                        undefined,
                        true
                      )
                      if (!result) {
                        break
                      }
                      latest = result
                    }
                    setMessage(
                      latest
                        ? t('contextCompactDone', { count: latest.coveredIds.length })
                        : t('contextCompactNothing')
                    )
                    if (latest) {
                      setCheckpoint(latest)
                    }
                  } catch (error) {
                    setMessage(t('contextCompactFailed', { message: error instanceof Error ? error.message : String(error) }))
                  } finally {
                    setBusy(false)
                  }
                }}
              >
                {busy ? t('contextCompacting') : t('contextCompactNow')}
              </Button>
              {checkpoint ? (
                <Button variant="dangerOutlined" size="s" onClick={() => setConfirmClear(true)}>
                  {t('contextClearCheckpoint')}
                </Button>
              ) : null}
            </div>
          }
        />
      ) : null}
      {message ? <div className={styles.hint}>{message}</div> : null}
      {showSummary && checkpoint ? (
        <Modal title={t('contextShowSummary')} className={styles.worldEditor} closable onClose={() => setShowSummary(false)}>
          <div className={styles.preview}>
            <Markdown content={checkpoint.summary} loading={false} cacheKey={`checkpoint-${checkpoint.id}`} disableLink={false} />
          </div>
        </Modal>
      ) : null}
      {confirmClear && checkpoint ? (
        <Modal
          title={t('contextClearCheckpoint')}
          className={styles.confirm}
          onClose={() => setConfirmClear(false)}
          footer={
            <>
              <Button variant="outlined" size="m" autoFocus onClick={() => setConfirmClear(false)}>{t('cancel')}</Button>
              <Button variant="danger" size="m" onClick={async () => { await deleteCheckpoints(activeId!); setCheckpoint(null); setConfirmClear(false) }}>{t('confirm')}</Button>
            </>
          }
        >
          {t('contextClearCheckpoint')}
        </Modal>
      ) : null}
    </div>
  )
}

const Cell = ({ label, description, action }: { label: string; description?: string; action?: React.ReactNode }) => (
  <div className={cellStyles.cell + ' ' + cellStyles.row}>
    <div className={cellStyles.text}>
      <div className={cellStyles.label}>{label}</div>
      {description ? <div className={cellStyles.description}>{description}</div> : null}
    </div>
    {action}
  </div>
)
