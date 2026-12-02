import { useTranslate } from '../../i18n/index.js'
import { setMemorySetting, useSettings } from '../../services/settings.js'
import { TOOL_NAMES } from '../../services/chat/tools.js'
import cellStyles from './Settings.module.css'
import styles from './Memory.module.css'

const TOOL_LABEL_KEYS = {
  memory_list: 'toolMemoryList',
  memory_read: 'toolMemoryRead',
  memory_write: 'toolMemoryWrite',
  memory_append: 'toolMemoryAppend',
  memory_str_replace: 'toolMemoryStrReplace',
  memory_delete: 'toolMemoryDelete',
  get_current_time: 'toolGetCurrentTime',
  calculate: 'toolCalculate',
  fetch_url: 'toolFetchUrl',
  search_conversation: 'toolSearchConversation',
} as const

/** Agent 面板：总开关、允许的工具、最大步数 */
export const AgentPanel = () => {
  const t = useTranslate()
  const enabled = useSettings((state) => state.agentEnabled)
  const tools = useSettings((state) => state.agentTools)
  const maxSteps = useSettings((state) => state.agentMaxSteps)

  const toggleTool = (name: string) => {
    const next = tools.includes(name) ? tools.filter((item) => item !== name) : [...tools, name]
    void setMemorySetting('agentTools', next)
  }

  return (
    <div className={styles.panel}>
      <div className={cellStyles.cell + ' ' + cellStyles.row}>
        <div className={cellStyles.text}>
          <div className={cellStyles.label}>{t('agentTitle')}</div>
          <div className={cellStyles.description}>{t('agentDescription')}</div>
        </div>
        <button type="button" role="switch" aria-checked={enabled} className={cellStyles.cellButton} onClick={() => void setMemorySetting('agentEnabled', !enabled)}>
          {enabled ? 'ON' : 'OFF'}
        </button>
      </div>
      {enabled ? (
        <>
          <div className={cellStyles.cell}>
            <div className={cellStyles.label}>{t('agentTools')}</div>
            <div className={styles.checkGrid}>
              {TOOL_NAMES.map((name) => {
                // 空 = 全部允许；非空时按列表
                const checked = tools.length === 0 || tools.includes(name)
                return (
                  <label key={name} className={styles.check}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleTool(name)}
                    />
                    {t(TOOL_LABEL_KEYS[name])}
                    <span className={styles.unit}>{name}</span>
                  </label>
                )
              })}
            </div>
          </div>
          <div className={cellStyles.cell + ' ' + cellStyles.row}>
            <div className={cellStyles.text}>
              <div className={cellStyles.label}>{t('agentMaxSteps')}</div>
            </div>
            <input
              type="number"
              min={1}
              max={30}
              className={styles.numberInput}
              value={maxSteps}
              onChange={(event) => void setMemorySetting('agentMaxSteps', Math.min(30, Math.max(1, Number(event.target.value) || 8)))}
            />
          </div>
        </>
      ) : null}
    </div>
  )
}
