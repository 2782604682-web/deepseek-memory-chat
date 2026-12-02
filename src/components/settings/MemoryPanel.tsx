import clsx from 'clsx'
import { useEffect, useMemo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  createMemoryFile,
  deleteMemoryFile,
  listMemoryFiles,
  setMemoryEnabled,
  updateMemoryFileMeta,
  useMemory,
  writeMemoryFile,
} from '../../services/chat/memoryStore.js'
import { PROFILE_PATH, PREFERENCES_PATH, type MemoryFile } from '../../services/chat/memory.js'
import {
  createWorldEntry,
  deleteWorldEntry,
  loadWorldEntries,
  updateWorldEntry,
  useWorld,
} from '../../services/chat/worldStore.js'
import type { WorldEntry } from '../../services/chat/worldBook.js'
import { setMemorySetting, useSettings } from '../../services/settings.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Markdown } from '../markdown/Markdown.js'
import styles from './Memory.module.css'

/**
 * 记忆面板：上半部分是记忆文件（模型维护的长期记忆），下半部分是世界书（用户编写的参考资料）。
 * 所有条目可审计：用户能看到每一条、改掉、关掉。
 */
export const MemoryPanel = () => {
  const t = useTranslate()
  const memoryEnabled = useSettings((state) => state.memoryEnabled)
  const worldEnabled = useSettings((state) => state.worldEnabled)
  const budget = useSettings((state) => state.memoryBudget)
  const maxHits = useSettings((state) => state.memoryMaxKeywordHits)

  useEffect(() => {
    void listMemoryFiles()
  }, [])

  return (
    <div className={styles.panel}>
      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <div>
            <div className={styles.sectionTitle}>{t('memoryTitle')}</div>
            <div className={styles.sectionDesc}>{t('memoryDescription')}</div>
          </div>
          <Toggle checked={memoryEnabled} onChange={(value) => void setMemorySetting('memoryEnabled', value)} />
        </div>
        {memoryEnabled ? <MemoryFiles budget={budget} maxHits={maxHits} /> : null}
      </section>
      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <div>
            <div className={styles.sectionTitle}>{t('worldTitle')}</div>
            <div className={styles.sectionDesc}>{t('worldDescription')}</div>
          </div>
          <Toggle checked={worldEnabled} onChange={(value) => void setMemorySetting('worldEnabled', value)} />
        </div>
        {worldEnabled ? <WorldEntries /> : null}
      </section>
    </div>
  )
}

const Toggle = ({ checked, onChange, label }: { checked: boolean; onChange: (value: boolean) => void; label?: string }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    className={clsx(styles.toggle, checked && styles.toggleOn)}
    onClick={() => onChange(!checked)}
  >
    <span className={styles.toggleKnob} />
  </button>
)

const MemoryFiles = ({ budget, maxHits }: { budget: number; maxHits: number }) => {
  const t = useTranslate()
  const files = useMemory((state) => state.files)
  const [selected, setSelected] = useState<string>(PROFILE_PATH)
  const [newName, setNewName] = useState('')
  const [deleting, setDeleting] = useState<MemoryFile | null>(null)

  const ordered = useMemo(() => {
    const pinnedFirst = [...files].sort((a, b) => {
      if (a.pinned !== b.pinned) {
        return a.pinned ? -1 : 1
      }
      return b.updatedAt - a.updatedAt
    })
    return pinnedFirst
  }, [files])

  const current = ordered.find((file) => file.path === selected) ?? ordered[0]

  return (
    <div className={styles.memoryLayout}>
      <aside className={styles.fileList}>
        <div className={styles.budgetRow}>
          <label className={styles.budgetLabel}>
            {t('memoryBudget')}
            <input
              type="number"
              min={500}
              max={16000}
              step={500}
              className={styles.numberInput}
              value={budget}
              onChange={(event) => void setMemorySetting('memoryBudget', Number(event.target.value) || 4000)}
            />
            <span className={styles.unit}>tokens</span>
          </label>
          <label className={styles.budgetLabel}>
            {t('memoryMaxKeywordHits')}
            <input
              type="number"
              min={0}
              max={20}
              className={styles.numberInput}
              value={maxHits}
              onChange={(event) => void setMemorySetting('memoryMaxKeywordHits', Number(event.target.value) || 0)}
            />
          </label>
        </div>
        <div className={styles.files}>
          {ordered.map((file) => (
            <button
              key={file.path}
              type="button"
              className={clsx(styles.fileItem, file.path === current?.path && styles.fileItemActive)}
              onClick={() => setSelected(file.path)}
            >
              <span className={styles.fileName}>{file.path}</span>
              <span className={styles.fileMeta}>
                {file.pinned ? `📌 ` : ''}
                {file.enabled ? '' : `⛔ `}
                {file.keywords.length > 0 ? `🔑 ${file.keywords.length}` : ''}
              </span>
            </button>
          ))}
        </div>
        <form
          className={styles.newFile}
          onSubmit={async (event) => {
            event.preventDefault()
            const created = await createMemoryFile(newName)
            if (created) {
              setSelected(created.path)
              setNewName('')
            }
          }}
        >
          <input
            className={styles.textInput}
            placeholder={t('memoryNewFilePlaceholder')}
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
          />
          <Button variant="outlined" size="s" type="submit" disabled={!newName.trim()}>
            {t('memoryNewFile')}
          </Button>
        </form>
      </aside>
      <div className={styles.editor}>
        {current ? (
          <MemoryEditor file={current} onDelete={() => setDeleting(current)} />
        ) : null}
      </div>
      {deleting ? (
        <Modal
          title={t('memoryDelete')}
          className={styles.confirm}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <Button variant="outlined" size="m" autoFocus onClick={() => setDeleting(null)}>
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                size="m"
                onClick={async () => {
                  await deleteMemoryFile(deleting.path)
                  setDeleting(null)
                  setSelected(PROFILE_PATH)
                }}
              >
                {t('delete')}
              </Button>
            </>
          }
        >
          {t('memoryDeleteConfirm', { name: deleting.path })}
        </Modal>
      ) : null}
    </div>
  )
}

const MemoryEditor = ({ file, onDelete }: { file: MemoryFile; onDelete: () => void }) => {
  const t = useTranslate()
  const [draft, setDraft] = useState(file.content)
  const [keywords, setKeywords] = useState(file.keywords.join(', '))
  const [status, setStatus] = useState<'idle' | 'saved' | 'error'>('idle')
  const dirty = draft !== file.content || keywords !== file.keywords.join(', ')

  useEffect(() => {
    setDraft(file.content)
    setKeywords(file.keywords.join(', '))
  }, [file.path, file.content, file.keywords])

  const hint = file.path === PROFILE_PATH ? t('memoryProfileHint') : file.path === PREFERENCES_PATH ? t('memoryPreferencesHint') : null

  return (
    <div className={styles.editorInner}>
      <div className={styles.editorHead}>
        <div className={styles.editorTitle}>
          <span className={styles.path}>{file.path}</span>
          {file.updatedAt ? <span className={styles.updated}>{t('memoryLastUpdated', { time: new Date(file.updatedAt).toLocaleString() })}</span> : null}
        </div>
        <div className={styles.editorFlags}>
          <label className={styles.check}>
            <input type="checkbox" checked={file.pinned} onChange={(event) => void updateMemoryFileMeta(file.path, { pinned: event.target.checked })} />
            {t('memoryPinned')}
          </label>
          <label className={styles.check}>
            <input type="checkbox" checked={file.enabled} onChange={(event) => void setMemoryEnabled(file.path, event.target.checked)} />
            {t('memoryEnabledFlag')}
          </label>
          {file.path !== PROFILE_PATH && file.path !== PREFERENCES_PATH ? (
            <Button variant="dangerOutlined" size="s" onClick={onDelete}>
              {t('memoryDelete')}
            </Button>
          ) : null}
        </div>
      </div>
      {hint ? <div className={styles.hint}>{hint}</div> : null}
      <textarea
        className={styles.contentArea}
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value)
          setStatus('idle')
        }}
        placeholder={t('memoryEmpty')}
        spellCheck={false}
      />
      <label className={styles.keywordsRow}>
        <span>{t('memoryKeywords')}</span>
        <input
          className={styles.textInput}
          value={keywords}
          placeholder={t('memoryKeywordsPlaceholder')}
          onChange={(event) => setKeywords(event.target.value)}
        />
      </label>
      <div className={styles.editorFoot}>
        <span className={clsx(styles.status, status === 'error' && styles.statusError)}>
          {status === 'saved' ? t('memorySaved') : status === 'error' ? t('unknownError') : ''}
        </span>
        <Button
          variant="primary"
          size="s"
          disabled={!dirty}
          onClick={async () => {
            try {
              await writeMemoryFile(file.path, draft, {
                keywords: keywords.split(',').map((item) => item.trim()).filter(Boolean),
              })
              setStatus('saved')
            } catch {
              setStatus('error')
            }
          }}
        >
          {t('memorySave')}
        </Button>
      </div>
      {draft.trim() ? (
        <details className={styles.preview}>
          <summary>Preview</summary>
          <Markdown content={draft} loading={false} cacheKey={`memory-preview-${file.path}`} disableLink={false} />
        </details>
      ) : null}
    </div>
  )
}

const WorldEntries = () => {
  const t = useTranslate()
  const entries = useWorld((state) => state.entries)
  const [editing, setEditing] = useState<WorldEntry | null>(null)
  const [deleting, setDeleting] = useState<WorldEntry | null>(null)

  useEffect(() => {
    if (!useWorld.getState().loaded) {
      void loadWorldEntries()
    }
  }, [])

  return (
    <div className={styles.world}>
      <div className={styles.worldHead}>
        <Button
          variant="outlined"
          size="s"
          onClick={async () => setEditing(await createWorldEntry({ name: '' }))}
        >
          {t('worldNewEntry')}
        </Button>
      </div>
      {entries.length === 0 ? <div className={styles.empty}>{t('worldEmpty')}</div> : null}
      <div className={styles.worldList}>
        {entries.map((entry) => (
          <div key={entry.id} className={styles.worldItem}>
            <button type="button" className={styles.worldItemMain} onClick={() => setEditing(entry)}>
              <span className={styles.worldItemName}>{entry.name || entry.id.slice(0, 8)}</span>
              <span className={styles.worldItemKeys}>
                {entry.constant ? '★ ' : ''}
                {entry.keys.slice(0, 4).join(' · ')}
                {entry.keys.length > 4 ? ' …' : ''}
              </span>
            </button>
            <div className={styles.worldItemActions}>
              <label className={styles.check}>
                <input type="checkbox" checked={entry.enabled} onChange={(event) => void updateWorldEntry(entry.id, { enabled: event.target.checked })} />
              </label>
              <Button variant="dangerOutlined" size="s" onClick={() => setDeleting(entry)}>
                {t('delete')}
              </Button>
            </div>
          </div>
        ))}
      </div>
      {editing ? <WorldEditor entry={editing} onClose={() => setEditing(null)} /> : null}
      {deleting ? (
        <Modal
          title={t('delete')}
          className={styles.confirm}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <Button variant="outlined" size="m" autoFocus onClick={() => setDeleting(null)}>
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                size="m"
                onClick={async () => {
                  await deleteWorldEntry(deleting.id)
                  setDeleting(null)
                }}
              >
                {t('delete')}
              </Button>
            </>
          }
        >
          {t('worldDeleteConfirm', { name: deleting.name || deleting.id })}
        </Modal>
      ) : null}
    </div>
  )
}

const WorldEditor = ({ entry, onClose }: { entry: WorldEntry; onClose: () => void }) => {
  const t = useTranslate()
  const [draft, setDraft] = useState<WorldEntry>(entry)
  useEffect(() => setDraft(entry), [entry])
  const set = <K extends keyof WorldEntry>(key: K, value: WorldEntry[K]) => setDraft((prev) => ({ ...prev, [key]: value }))
  const listInput = (value: string) => value.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean)

  return (
    <Modal title={t('worldNewEntry')} className={styles.worldEditor} closable onClose={onClose}
      footer={
        <>
          <Button variant="outlined" size="m" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" size="m" onClick={async () => { await updateWorldEntry(entry.id, draft); onClose() }}>{t('memorySave')}</Button>
        </>
      }
    >
      <div className={styles.form}>
        <label className={styles.field}><span>{t('worldName')}</span><input className={styles.textInput} value={draft.name} onChange={(e) => set('name', e.target.value)} /></label>
        <label className={styles.field}><span>{t('worldKeys')}</span><input className={styles.textInput} value={draft.keys.join(', ')} onChange={(e) => set('keys', listInput(e.target.value))} /></label>
        <div className={styles.fieldRow}>
          <label className={styles.field}><span>{t('worldSecondaryMode')}</span>
            <select className={styles.textInput} value={draft.secondaryMode} onChange={(e) => set('secondaryMode', e.target.value as WorldEntry['secondaryMode'])}>
              <option value="NONE">{t('worldSecondaryNone')}</option>
              <option value="AND_ANY">{t('worldSecondaryAnd')}</option>
              <option value="NOT_ANY">{t('worldSecondaryNot')}</option>
            </select>
          </label>
          {draft.secondaryMode !== 'NONE' ? (
            <label className={styles.field}><span>{t('worldSecondaryKeys')}</span><input className={styles.textInput} value={draft.secondaryKeys.join(', ')} onChange={(e) => set('secondaryKeys', listInput(e.target.value))} /></label>
          ) : null}
        </div>
        <label className={styles.field}><span>{t('worldContent')}</span><textarea className={styles.contentArea} rows={6} value={draft.content} onChange={(e) => set('content', e.target.value)} /></label>
        <div className={styles.fieldRow}>
          <label className={styles.check}><input type="checkbox" checked={draft.constant} onChange={(e) => set('constant', e.target.checked)} />{t('worldConstant')}</label>
          <label className={styles.fieldInline}><span>{t('worldScanDepth')}</span><input type="number" min={1} max={50} className={styles.numberInput} value={draft.scanDepth} onChange={(e) => set('scanDepth', Number(e.target.value) || 4)} /></label>
          <label className={styles.fieldInline}><span>{t('worldOrder')}</span><input type="number" className={styles.numberInput} value={draft.order} onChange={(e) => set('order', Number(e.target.value) || 100)} /></label>
          <label className={styles.fieldInline}><span>{t('worldPosition')}</span>
            <select className={styles.textInput} value={draft.position} onChange={(e) => set('position', e.target.value as WorldEntry['position'])}>
              <option value="after">{t('worldPositionAfter')}</option>
              <option value="before">{t('worldPositionBefore')}</option>
            </select>
          </label>
        </div>
      </div>
    </Modal>
  )
}
