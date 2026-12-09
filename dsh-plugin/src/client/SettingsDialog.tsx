/**
 * Display preferences: up/down color scheme, row density, privacy mode and the
 * pinned top-ticker index list. Values persist in the host state file.
 */
import { useState } from 'react'
import { normalizeTickerCode } from '../preferences.js'
import type { ColorScheme, DisplayPreferences, RowDensity } from './types.js'
import { mutate } from './api.js'
import s from './styles.module.css'

export function SettingsDialog({
  preferences,
  tickerCodes,
  onClose,
  onSaved,
  onError,
}: {
  preferences: Required<DisplayPreferences>
  tickerCodes: string[]
  onClose: () => void
  onSaved: () => void
  onError: (message: string) => void
}): JSX.Element {
  const [colorScheme, setColorScheme] = useState<ColorScheme>(preferences.colorScheme)
  const [rowDensity, setRowDensity] = useState<RowDensity>(preferences.rowDensity)
  const [privacyMode, setPrivacyMode] = useState(preferences.privacyMode)
  const [codesText, setCodesText] = useState(tickerCodes.join(', '))
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)

  const save = async (): Promise<void> => {
    const tokens = codesText
      .split(/[\s,，;；]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    const invalid = tokens.filter((token) => normalizeTickerCode(token) === '')
    if (invalid.length > 0) {
      setError(`无法识别的代码：${invalid.join(', ')}（A 股 sh/sz/bj 或 b_/int_ 指数）`)
      return
    }
    setBusy(true)
    try {
      await mutate('preferences', { colorScheme, rowDensity, privacyMode })
      await mutate('tickerCodes', { codes: tokens })
      onSaved()
      onClose()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setError(message)
      onError(message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={s.overlay} onClick={onClose}>
      <div className={s.dialog} onClick={(event) => event.stopPropagation()}>
        <div className={s.dialogTitle}>行情显示设置</div>
        <div className={s.dialogBody}>
          <fieldset className={s.fieldGroup}>
            <legend>涨跌配色</legend>
            <label className={s.radioRow}>
              <input
                type="radio"
                name="lf-color-scheme"
                checked={colorScheme === 'red-up'}
                onChange={() => setColorScheme('red-up')}
              />
              红涨绿跌（A 股默认）
            </label>
            <label className={s.radioRow}>
              <input
                type="radio"
                name="lf-color-scheme"
                checked={colorScheme === 'green-up'}
                onChange={() => setColorScheme('green-up')}
              />
              绿涨红跌
            </label>
          </fieldset>
          <fieldset className={s.fieldGroup}>
            <legend>行密度</legend>
            <label className={s.radioRow}>
              <input
                type="radio"
                name="lf-row-density"
                checked={rowDensity === 'comfortable'}
                onChange={() => setRowDensity('comfortable')}
              />
              舒适
            </label>
            <label className={s.radioRow}>
              <input
                type="radio"
                name="lf-row-density"
                checked={rowDensity === 'compact'}
                onChange={() => setRowDensity('compact')}
              />
              紧凑
            </label>
          </fieldset>
          <label className={s.radioRow}>
            <input
              type="checkbox"
              checked={privacyMode}
              onChange={(event) => setPrivacyMode(event.target.checked)}
            />
            隐私模式（隐藏持仓金额与盈亏百分比）
          </label>
          <label className={s.fieldLabel}>
            顶部平铺条固定指数
            <input
              className={s.input}
              value={codesText}
              placeholder="sh000001, sz399006, b_NKY"
              onChange={(event) => setCodesText(event.target.value)}
            />
          </label>
          <p className={s.hint}>
            自选股可通过股票行「⋯ → 加入平铺条/移出平铺条」加入或移出；上述指数列表留空则不显示固定指数。
          </p>
          {error ? <div className={s.formError} role="alert">{error}</div> : null}
        </div>
        <div className={s.dialogFooter}>
          <button type="button" className={s.button} onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className={`${s.button} ${s.buttonPrimary}`}
            disabled={busy}
            onClick={() => void save()}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  )
}
