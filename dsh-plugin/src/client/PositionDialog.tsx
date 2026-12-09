/**
 * Position editor: set the cost price / share count of one watchlist stock,
 * or clear its position. Validation mirrors the host (`positive finite`).
 */
import { useState } from 'react'
import type { Position } from './types.js'
import { mutate } from './api.js'
import s from './styles.module.css'

export function PositionDialog({
  code,
  name,
  current,
  onClose,
  onSaved,
  onError,
}: {
  code: string
  name: string
  current?: Position
  onClose: () => void
  onSaved: () => void
  onError: (message: string) => void
}): JSX.Element {
  const [costPrice, setCostPrice] = useState(() => (current ? String(current.costPrice) : ''))
  const [shares, setShares] = useState(() => (current ? String(current.shares) : ''))
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)

  const save = async (): Promise<void> => {
    const cost = Number(costPrice)
    const count = Number(shares)
    if (!Number.isFinite(cost) || cost <= 0) {
      setError('成本价必须是大于 0 的数字')
      return
    }
    if (!Number.isFinite(count) || count <= 0) {
      setError('持仓数量必须是大于 0 的数字')
      return
    }
    setBusy(true)
    try {
      await mutate('position', { code, costPrice: cost, shares: count })
      onSaved()
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      onError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const clear = async (): Promise<void> => {
    setBusy(true)
    try {
      await mutate('positionClear', { code })
      onSaved()
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={s.overlay} onClick={onClose}>
      <div className={s.dialog} onClick={(event) => event.stopPropagation()}>
        <div className={s.dialogTitle}>持仓 · {name}（{code}）</div>
        <div className={s.dialogBody}>
          <label className={s.fieldLabel}>
            成本价（元/股）
            <input
              className={s.input}
              type="number"
              step="any"
              min="0"
              autoFocus
              value={costPrice}
              onChange={(event) => setCostPrice(event.target.value)}
            />
          </label>
          <label className={s.fieldLabel}>
            持仓数量（股）
            <input
              className={s.input}
              type="number"
              step="any"
              min="0"
              value={shares}
              onChange={(event) => setShares(event.target.value)}
            />
          </label>
          <p className={s.hint}>持仓仅保存在本地状态文件，用于计算市值与浮动盈亏，不构成交易或投资建议。</p>
          {error ? <div className={s.formError} role="alert">{error}</div> : null}
        </div>
        <div className={s.dialogFooter}>
          {current ? (
            <button type="button" className={s.buttonDanger} disabled={busy} onClick={() => void clear()}>
              清除持仓
            </button>
          ) : null}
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
