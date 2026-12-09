/**
 * LeekFund stock tree: A-share watchlist grouped into holdings / watch /
 * ungroupped / custom groups (two levels), with periodically refreshed quotes, red-up
 * green-down colors, group up/down/flat summaries, drag reordering, a right
 * click menu and the top ticker. Parity with the Hermes Desktop plugin.
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { displayPrice, formatPercent } from '../quote.js'
import { marketStatus } from '../market-status.js'
import { colorSchemeClass, normalizePreferences, rowDensityClass } from '../preferences.js'
import { categoryOf, fetchAlertRules, fetchSnapshot, mutate, reorder, type Snapshot } from './api.js'
import { MoveDialog } from './MoveDialog.js'
import { ConfirmDialog } from './ConfirmDialog.js'
import { PositionDialog } from './PositionDialog.js'
import { PromptDialog } from './PromptDialog.js'
import { SettingsDialog } from './SettingsDialog.js'
import { StockDetailPane } from './StockDetail.js'
import { AlertPanel } from './AlertPanel.js'
import { PlusIcon, RefreshIcon } from './icons.js'
import { SearchDialog } from './SearchDialog.js'
import { TopTicker } from './TopTicker.js'
import { startVisiblePolling } from './visible-polling.js'
import type { DisplayPreferences, Group, Position, Quote, SpeedRankingItem } from './types.js'
import s from './styles.module.css'

const REFRESH_MS = 3_000
/** Closed/holiday sessions change slowly; poll less often but still recover. */
const CLOSED_REFRESH_MS = 30_000

/**
 * Expanded group keys per tab id: the official right Sidebar keeps no per-tab
 * metadata, and a docked body unmounts while another tab of its pane is active,
 * so the tree parks its expansion set here for as long as the tab lives.
 */
const expandedByTab = new Map<string, string[]>()

type StockListKey = 'holding' | 'focus' | 'watch' | 'ungroupped' | `group:${string}`

interface StockDrag {
  kind: 'stock'
  code: string
  list: StockListKey
}

interface GroupDrag {
  kind: 'group'
  id: string
}

type DragPayload = StockDrag | GroupDrag

interface MenuItem {
  label: string
  danger?: boolean
  action: () => void
}

interface MenuState {
  x: number
  y: number
  items: MenuItem[]
}

interface DropHint {
  targetCode?: string
  position?: 'before' | 'after'
  groupId?: string
}

/**
 * Group name dialog state. The browser prompt API is not supported in the DSH
 * Desktop (Electron) client, so create / rename flows go through the in-app
 * PromptDialog instead.
 */
interface GroupPrompt {
  mode: 'create' | 'rename'
  title: string
  /** Parent group id for creating a second-level group (create mode). */
  parentId?: string
  /** Group id to rename (rename mode). */
  groupId?: string
  /** Current name, pre-filled (rename mode). */
  initialValue?: string
  placeholder?: string
}

/** Delete-group confirm dialog state (in-app, no browser confirm API). */
interface GroupConfirm {
  title: string
  message: string
  groupId: string
}

/** Delete-stock confirm dialog state, including linked alert-rule count. */
interface StockConfirm {
  title: string
  message: string
  code: string
}

function priceClass(percent: number): string {
  if (percent > 0) return s.up
  if (percent < 0) return s.down
  return s.flat
}

function timeLabel(epoch: number | null): string {
  if (epoch === null) return '--'
  return new Date(epoch).toLocaleTimeString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

/** Direction mark for the low-key color scheme (▲ up / ▼ down). */
function directionMark(percent: number): string {
  if (percent > 0) return '▲'
  if (percent < 0) return '▼'
  return ''
}

function quoteLine(quote: Quote | undefined): { price: string; percent: string; cls: string; mark: string } {
  if (!quote) return { price: '--', percent: '--', cls: s.flat, mark: '' }
  return {
    price: displayPrice(quote.code, quote.name, quote.price),
    percent: formatPercent(quote.percent),
    cls: priceClass(quote.percent),
    mark: directionMark(quote.percent),
  }
}

function summarize(codes: string[], quotes: Map<string, Quote>): string {
  let up = 0
  let down = 0
  let flat = 0
  for (const code of codes) {
    const quote = quotes.get(code)
    if (!quote) continue
    if (quote.percent > 0) up += 1
    else if (quote.percent < 0) down += 1
    else flat += 1
  }
  return `↑${up} ↓${down} =${flat}`
}

/** Read the drag payload synchronously (native event lifetime rules). */
function readDrag(event: React.DragEvent): DragPayload | undefined {
  const raw = event.dataTransfer.getData('text/plain')
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as DragPayload
  } catch {
    return undefined
  }
}

export function StockTreeView({
  tabId,
  visible,
}: {
  tabId: string
  visible: boolean
}): JSX.Element {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [clock, setClock] = useState(() => Date.now())
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(expandedByTab.get(tabId) ?? [])
  )
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [moveTarget, setMoveTarget] = useState<{ code: string; name: string; currentGroupId?: string } | null>(null)
  const [groupPrompt, setGroupPrompt] = useState<GroupPrompt | null>(null)
  const [groupConfirm, setGroupConfirm] = useState<GroupConfirm | null>(null)
  const [dropHint, setDropHint] = useState<DropHint | null>(null)
  const [dragging, setDragging] = useState<DragPayload | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const suppressClick = useRef(false)
  // Single-selection model: the detail pane is a sibling column, never an
  // inline accordion (dual-view spec §7: wide = tree ⧉ detail, narrow = stacked).
  const [selected, setSelected] = useState<{ code: string; name: string } | null>(null)
  const [alertTarget, setAlertTarget] = useState<string>()
  const [alertOpen, setAlertOpen] = useState(false)
  const [positionTarget, setPositionTarget] = useState<{ code: string; name: string } | null>(null)
  const [stockConfirm, setStockConfirm] = useState<StockConfirm | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [lastSuccessAt, setLastSuccessAt] = useState<number | null>(null)
  const alertTriggerRef = useRef<HTMLButtonElement | null>(null)
  const closeAlert = useCallback(() => {
    setAlertOpen(false)
    setAlertTarget(undefined)
    alertTriggerRef.current?.focus()
  }, [])

  const load = useCallback(async () => {
    if (abortRef.current) abortRef.current.abort()
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const data = await fetchSnapshot(controller.signal)
      if (controller.signal.aborted) return
      setSnapshot(data)
      setClock(Date.now())
      setLastSuccessAt(Date.now())
      setLoadFailed(false)
      setError(null)

    } catch (err) {
      if (controller.signal.aborted) return
      setLoadFailed(true)
      setError(`行情更新失败，以下显示上次数据：${String(err)}`)
    }
  }, [])

  // Poll quickly during a session, slowly while the market is closed. The
  // status comes from the host's honest freshness classification.
  const refreshMs = snapshot?.quoteStatus?.freshness === 'market-closed' ? CLOSED_REFRESH_MS : REFRESH_MS
  useEffect(() => {
    if (!visible) return
    return startVisiblePolling(() => void load(), () => abortRef.current?.abort(), refreshMs)
  }, [visible, load, refreshMs])

  // Keep the expansion set beside the tab: the docked body unmounts while
  // another tab of the pane is active, the tab record does not.
  useEffect(() => {
    expandedByTab.set(tabId, [...expanded])
  }, [expanded, tabId])

  // Close the context menu on any outside click.
  useEffect(() => {
    if (!menu) return
    const close = (): void => setMenu(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [menu])

  const quotes = useMemo(() => {
    const map = new Map<string, Quote>()
    for (const quote of snapshot?.quotes ?? []) map.set(quote.code, quote)
    return map
  }, [snapshot])

  // Close the detail pane when the selected stock disappears from the
  // watchlist (removed here, by a model tool, or by another window).
  useEffect(() => {
    if (!selected || !snapshot) return
    if (!snapshot.state.stocks.includes(selected.code)) setSelected(null)
  }, [selected, snapshot])

  const preferences = useMemo<Required<DisplayPreferences>>(
    () => normalizePreferences(snapshot?.state.preferences),
    [snapshot]
  )
  const positions: Record<string, Position> = snapshot?.state.positions ?? {}
  const quoteStatus = snapshot?.quoteStatus

  const tree = useMemo(() => {
    if (!snapshot) return null
    const state = snapshot.state
    const aStocks = state.stocks.filter((code) => categoryOf(code) === 'A')
    const grouped = new Set<string>()
    for (const group of state.groups) for (const code of group.stockCodes) grouped.add(code)
    const ungroupped = aStocks.filter((code) => !grouped.has(code))
    const aGroups = state.groups.filter((group) => group.category === 'A')
    const topGroups = aGroups.filter((group) => !group.parentId)
    const childrenOf = (groupId: string): Group[] => aGroups.filter((group) => group.parentId === groupId)
    const holding = (state.holdingCodes ?? []).filter((code) => categoryOf(code) === 'A')
    // Holdings are not shown in the key-focus group (focusCodes still keep
    // the mark; only the display excludes holdings).
    const focus = (state.focusCodes ?? [])
      .filter((code) => categoryOf(code) === 'A')
      .filter((code) => !(state.holdingCodes ?? []).includes(code))
    const watch = (state.watchCodes ?? []).filter((code) => categoryOf(code) === 'A')
    return { aStocks, ungroupped, topGroups, childrenOf, holding, focus, watch }
  }, [snapshot])

  const showError = useCallback((message: string) => {
    setError(message)
  }, [])

  function openMenu(x: number, y: number, items: MenuItem[]): void {
    setMenu({ x, y, items })
  }

  /** Toggle one expansion key (builtin groups use 'builtin:*', groups use their id). */
  function toggleKey(key: string): void {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  // ── stock row context menu ──────────────────────────────────────────────
  function stockMenu(event: React.MouseEvent, code: string, list: StockListKey): void {
    event.preventDefault()
    event.stopPropagation()
    const name = quotes.get(code)?.name ?? code
    const isHolding = (snapshot?.state.holdingCodes ?? []).includes(code)
    const isFocus = (snapshot?.state.focusCodes ?? []).includes(code)
    const inTicker = (snapshot?.state.statusBarStockCodes ?? []).includes(code)
    const items: MenuItem[] = [
      { label: '设置行情提醒', action: () => { setAlertTarget(code); setAlertOpen(true) } },
      {
        label: isFocus ? '取消重点关注' : '标记重点关注',
        action: () => void runMutate('mark', { code, mark: 'focus', value: !isFocus }),
      },
      {
        label: '移动到…',
        action: () => {
          const current = list.startsWith('group:') ? list.slice('group:'.length) : undefined
          setMoveTarget({ code, name, currentGroupId: current })
        },
      },
      {
        label: isHolding ? '取消持仓' : '标记持仓',
        action: () => void runMutate('mark', { code, mark: 'holding', value: !isHolding }),
      },
      {
        label: positions[code] ? '修改持仓…' : '设置持仓…',
        action: () => setPositionTarget({ code, name }),
      },
      ...(positions[code]
        ? [{ label: '清除持仓', action: () => void runMutate('positionClear', { code }) }]
        : []),
      {
        label: inTicker ? '移出平铺条' : '加入平铺条',
        action: () => void runMutate('statusBar', { code, value: !inTicker }),
      },
      { label: '删除', danger: true, action: () => void confirmDeleteStock(code, name) },
    ]
    openMenu(event.clientX, event.clientY, items)
  }

  // ── group title context menu ────────────────────────────────────────────
  function groupMenu(event: React.MouseEvent, group: Group): void {
    event.preventDefault()
    event.stopPropagation()
    const items: MenuItem[] = group.parentId
      ? [
          { label: '重命名', action: () => {
            setGroupPrompt({ mode: 'rename', title: '重命名分组', groupId: group.id, initialValue: group.name })
          } },
          {
            label: '删除分组（保留股票）',
            danger: true,
            action: () => {
              setGroupConfirm({
                title: `删除分组「${group.name}」`,
                message: '组内股票将回到未分组，关联提醒规则与持仓记录保留。',
                groupId: group.id,
              })
            },
          },
        ]
      : [
      {
        label: '创建二级分组',
        action: () => {
          setGroupPrompt({
            mode: 'create',
            title: `在「${group.name}」下创建二级分组`,
            parentId: group.id,
            placeholder: '二级分组名称',
          })
        },
      },
      { label: '重命名', action: () => {
        setGroupPrompt({ mode: 'rename', title: '重命名分组', groupId: group.id, initialValue: group.name })
      } },
      {
        label: '删除分组（保留股票）',
        danger: true,
        action: () => {
          setGroupConfirm({
            title: `删除分组「${group.name}」及其二级分组`,
            message: '组内股票将回到未分组，关联提醒规则与持仓记录保留。',
            groupId: group.id,
          })
        },
      },
    ]
    openMenu(event.clientX, event.clientY, items)
  }

  async function runMutate(op: string, args: Record<string, unknown>): Promise<boolean> {
    try {
      const res = await mutate(op, args)
      await load()
      if (res.data?.warning) showError(res.data.warning)
      if (op === 'groupCreate') {
        const id = res.data?.id
        if (id) {
          // Expand the new first-level group (or its parent for a second-level
          // group) so freshly created groups are immediately visible.
          setExpanded((prev) => {
            const next = new Set(prev)
            next.add(id)
            if (typeof args.parentId === 'string') next.add(args.parentId)
            return next
          })
        }
      }
      return true
    } catch (err) {
      // The previous UI/state is kept: `load()` is not called on failure.
      showError(String(err))
      return false
    }
  }

  /**
   * Delete confirmation names the linked alert rules explicitly: the host
   * removes those rules together with the stock (trigger history is kept).
   * If the rule list cannot be read, the confirmation still appears without
   * claiming a count.
   */
  async function confirmDeleteStock(code: string, name: string): Promise<void> {
    let ruleCount: number | undefined
    try {
      const rules = await fetchAlertRules()
      ruleCount = rules.rules.filter((rule) => rule.code === code).length
    } catch {
      ruleCount = undefined
    }
    const alertText =
      ruleCount === undefined
        ? '关联提醒规则的处理状态未知。'
        : ruleCount > 0
          ? `将同时删除该股票的 ${ruleCount} 条提醒规则（历史触发记录保留）。`
          : '该股票没有关联的提醒规则。'
    setStockConfirm({
      title: `删除自选「${name}」`,
      message: `将从自选列表、分组和持仓/关注标记中移除。${alertText}`,
      code,
    })
  }

  // ── drag & drop ─────────────────────────────────────────────────────────
  function startDrag(event: React.DragEvent, payload: DragPayload): void {
    event.dataTransfer.setData('text/plain', JSON.stringify(payload))
    event.dataTransfer.effectAllowed = 'move'
    setDragging(payload)
  }

  function endDrag(): void {
    setDragging(null)
    setDropHint(null)
  }

  /** Stock row drop target: same-list reorder or cross-group move. */
  function onStockDrop(event: React.DragEvent, targetCode: string, list: StockListKey): void {
    event.preventDefault()
    const payload = readDrag(event)
    endDrag()
    if (!payload || payload.kind !== 'stock') return
    if (payload.code === targetCode) return
    const rect = event.currentTarget.getBoundingClientRect()
    const position: 'before' | 'after' = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    const listCodes = listCodesOf(list)
    const targetIndex = listCodes.indexOf(targetCode)
    const beforeCode = position === 'before' ? targetCode : listCodes[targetIndex + 1]
    // Holding / watch / focus are overlay mark lists: they only reorder
    // within themselves (never drag between mark lists or real groups).
    if (list === 'holding' || list === 'watch' || list === 'focus') {
      if (payload.list !== list) return
      void runReorder('mark', { mark: list, code: payload.code, beforeCode })
      return
    }
    const args: Record<string, unknown> = { code: payload.code, beforeCode }
    if (list.startsWith('group:')) args.targetGroupId = list.slice('group:'.length)
    else if (list === 'ungroupped') args.targetGroupId = undefined
    void runReorder('stock', args)
  }

  /** Group title drop target: reorder group siblings, or move a stock here. */
  function onGroupDrop(event: React.DragEvent, group: Group): void {
    event.preventDefault()
    const payload = readDrag(event)
    endDrag()
    if (!payload) return
    if (payload.kind === 'group') {
      if (payload.id === group.id) return
      void runReorder('group', { id: payload.id, beforeId: group.id })
      return
    }
    // A stock dropped onto the group title appends to that group.
    void runReorder('stock', { code: payload.code, targetGroupId: group.id })
  }

  /** Ungroupped section title area is not a drop target; rows handle drops. */

  function listCodesOf(list: StockListKey): string[] {
    if (!tree) return []
    switch (list) {
      case 'holding':
        return tree.holding
      case 'focus':
        return tree.focus
      case 'watch':
        return tree.watch
      case 'ungroupped':
        return tree.ungroupped
      default: {
        const group = snapshot?.state.groups.find((item) => item.id === list.slice('group:'.length))
        return group ? group.stockCodes.filter((code) => categoryOf(code) === 'A') : []
      }
    }
  }

  async function runReorder(kind: string, args: Record<string, unknown>): Promise<void> {
    try {
      await reorder(kind, args)
      await load()
    } catch (err) {
      showError(String(err))
    }
  }

  // ── render helpers ──────────────────────────────────────────────────────
  function renderStockRow(code: string, list: StockListKey, level: number): JSX.Element {
    const quote = quotes.get(code)
    const line = quoteLine(quote)
    const status = marketStatus(quote?.time ?? '', new Date(clock))
    const hintKey = dropHint?.targetCode === code && !dropHint.groupId
      ? (dropHint.position === 'after' ? s.dropAfter : s.dropBefore)
      : ''
    return (
      <Fragment key={code}>
      <div
        className={`${s.stockRow} ${s[`level${level}`]} ${hintKey} ${dragging?.kind === 'stock' && dragging.code === code ? s.dragging : ''} ${selected?.code === code ? s.rowSelected : ''}`}
        title={`行情 ${loadFailed ? '更新失败，显示上次数据' : status.label} · ${quote?.time || '时间未知'}`}
        draggable
        onDragStart={(event) => startDrag(event, { kind: 'stock', code, list })}
        onDragEnd={() => {
          suppressClick.current = true
          endDrag()
        }}
        onClick={() => {
          if (suppressClick.current) {
            suppressClick.current = false
            return
          }
          setSelected({ code, name: quote?.name ?? code })
        }}
        onDragOver={(event) => {
          if (dragging?.kind === 'stock' && dragging.code !== code) {
            event.preventDefault()
            const rect = event.currentTarget.getBoundingClientRect()
            const position = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
            setDropHint({ targetCode: code, position })
          }
        }}
        onDragLeave={() => setDropHint((prev) => (prev?.targetCode === code ? null : prev))}
        onDrop={(event) => onStockDrop(event, code, list)}
        onContextMenu={(event) => stockMenu(event, code, list)}
      >
        <span className={s.stockIdentity}>
          <span className={s.stockName}>
            <span className={`${s.stockMark} ${line.cls}`}>{line.mark}</span> {quote?.name ?? code}
          </span>
          <span className={s.stockCode}>{code}</span>
        </span>
        <span className={s.stockQuote}>
          <span className={`${s.stockPrice} ${line.cls}`}>{line.price}</span>
          <span className={`${s.stockPercent} ${line.cls}`}>{line.percent}</span>
        </span>
        <button type="button" className={s.rowAction} aria-label={`${quote?.name ?? code}操作`} onClick={(event) => stockMenu(event, code, list)}>⋯</button>
      </div>
    </Fragment>
    )
  }

  function renderSpeedRankingRow(item: SpeedRankingItem, index: number): JSX.Element {
    const line = quoteLine(item)
    return (
      <div key={item.code} className={`${s.stockRow} ${s.level1}`}>
        <span className={`${s.stockMark} ${line.cls}`}>{index + 1}</span>
        <span className={s.stockName}>{item.name}</span>
        <span className={s.stockSector} title={`板块: ${item.sector || '未知'}`}>
          {item.sector || '--'}
        </span>
        <span className={s.stockCode}>{item.code}</span>
        <span className={s.stockQuote}>
          <span className={`${s.stockPrice} ${line.cls}`}>{line.price}</span>
          <span className={`${s.stockPercent} ${line.cls}`}>{line.percent}</span>
        </span>
      </div>
    )
  }

  function renderGroup(group: Group): JSX.Element {
    const children = tree?.childrenOf(group.id) ?? []
    const directCodes = group.stockCodes.filter((code) => categoryOf(code) === 'A')
    const childCodes = children.flatMap((child) => child.stockCodes.filter((code) => categoryOf(code) === 'A'))
    const summary = summarize([...new Set([...directCodes, ...childCodes])], quotes)
    const isOpen = expanded.has(group.id)
    return (
      <div key={group.id}>
        <div
          className={`${s.groupTitle} ${s.level0} ${dropHint?.groupId === group.id ? s.dropGroup : ''} ${dragging?.kind === 'group' && dragging.id === group.id ? s.dragging : ''}`}
          draggable
          onDragStart={(event) => startDrag(event, { kind: 'group', id: group.id })}
          onDragEnd={endDrag}
          onDragOver={(event) => {
            event.preventDefault()
            setDropHint({ groupId: group.id })
          }}
          onDragLeave={() => setDropHint((prev) => (prev?.groupId === group.id ? null : prev))}
          onDrop={(event) => onGroupDrop(event, group)}
          onContextMenu={(event) => groupMenu(event, group)}
          onClick={() =>
            setExpanded((prev) => {
              const next = new Set(prev)
              if (next.has(group.id)) next.delete(group.id)
              else next.add(group.id)
              return next
            })
          }
        >
          <span
            className={`${s.caret} ${isOpen ? s.caretOpen : ''}`}
            onClick={(event) => {
              event.stopPropagation()
              setExpanded((prev) => {
                const next = new Set(prev)
                if (next.has(group.id)) next.delete(group.id)
                else next.add(group.id)
                return next
              })
            }}
          >
            ▶
          </span>
          <span>{group.name}</span>
          <span className={s.groupSummary}>{summary}</span>
        </div>
        {isOpen && (
          <div>
            {children.map((child) => {
              const childOpen = expanded.has(child.id)
              return (
              <div key={child.id}>
                <div
                  className={`${s.groupTitle} ${s.level1} ${dropHint?.groupId === child.id ? s.dropGroup : ''}`}
                  draggable
                  onDragStart={(event) => startDrag(event, { kind: 'group', id: child.id })}
                  onDragEnd={endDrag}
                  onDragOver={(event) => {
                    event.preventDefault()
                    setDropHint({ groupId: child.id })
                  }}
                  onDragLeave={() => setDropHint((prev) => (prev?.groupId === child.id ? null : prev))}
                  onDrop={(event) => onGroupDrop(event, child)}
                  onContextMenu={(event) => groupMenu(event, child)}
                  onClick={() => toggleKey(child.id)}
                >
                  <span className={`${s.caret} ${childOpen ? s.caretOpen : ''}`}>▶</span>
                  <span>{child.name}</span>
                  <span className={s.groupSummary}>
                    {summarize(child.stockCodes.filter((code) => categoryOf(code) === 'A'), quotes)}
                  </span>
                </div>
                {childOpen && directCodesOf(child).map((code) => renderStockRow(code, `group:${child.id}`, 2))}
              </div>
              )
            })}
            {directCodes.map((code) => renderStockRow(code, `group:${group.id}`, 1))}
          </div>
        )}
      </div>
    )
  }

  function directCodesOf(group: Group): string[] {
    return group.stockCodes.filter((code) => categoryOf(code) === 'A')
  }

  const rootClass = [
    s.root,
    s[colorSchemeClass(preferences.colorScheme)],
    s[rowDensityClass(preferences.rowDensity)],
    preferences.privacyMode ? s.privacyMode : '',
  ].filter(Boolean).join(' ')
  const freshnessText = quoteStatus?.label ?? (lastSuccessAt ? '已更新' : '加载中')
  const freshnessTone = quoteStatus?.freshness === 'upstream-failed'
    ? s.freshnessFailed
    : quoteStatus?.freshness === 'stale' || (quoteStatus?.missingCodes.length ?? 0) > 0
      ? s.freshnessStale
      : ''

  return (
    <div className={rootClass}>
      <TopTicker quotes={snapshot?.indexQuotes ?? []} status={snapshot?.indexQuoteStatus} />
      <div className={s.toolbar}>
        <button className={s.addButton} onClick={() => setSearchOpen(true)}>
          <PlusIcon /> 添加股票
        </button>
        <button className={s.addButton} onClick={() => {
          setGroupPrompt({ mode: 'create', title: '新建分组', placeholder: '分组名称' })
        }}>
          新建分组
        </button>
        <button ref={alertTriggerRef} type="button" className={s.addButton} onClick={() => { setAlertTarget(undefined); setAlertOpen(true) }}>
          提醒
        </button>
        <button type="button" className={s.addButton} onClick={() => setSettingsOpen(true)}>
          设置
        </button>
        <span
          className={`${s.freshness} ${freshnessTone}`}
          title={[
            quoteStatus?.error,
            quoteStatus?.missingCodes.length ? `无数据: ${quoteStatus.missingCodes.join(', ')}` : '',
            quoteStatus?.fromCache ? '本次来自 2 秒短缓存' : '',
            quoteStatus?.deduped ? '与并发请求合并' : '',
            lastSuccessAt ? `最近成功刷新 ${timeLabel(lastSuccessAt)}` : '',
          ].filter(Boolean).join(' · ')}
        >
          行情 {freshnessText} · 最近成功 {timeLabel(lastSuccessAt)}
          {quoteStatus?.fromCache ? ' · 缓存' : ''}
          {quoteStatus && quoteStatus.missingCodes.length > 0 ? ` · 缺 ${quoteStatus.missingCodes.length} 个代码` : ''}
        </span>
        <button className={s.refreshButton} title="刷新" onClick={() => void load()}>
          <RefreshIcon />
        </button>
      </div>
      <div className={s.split}>
        <div className={s.treeSide}>
          {error && <div className={s.error}>{error}</div>}
          <div className={s.tree}>
            {!tree && <div className={s.hint}>加载中…</div>}
            {tree && (
              <>
                <div
                  className={`${s.groupTitle} ${s.level0}`}
                  onClick={() => toggleKey('builtin:holding')}
                >
                  <span className={`${s.caret} ${expanded.has('builtin:holding') ? s.caretOpen : ''}`}>▶</span>
                  <span>持仓股</span>
                  <span className={s.groupSummary}>{summarize(tree.holding, quotes)}</span>
                </div>
                {expanded.has('builtin:holding') && tree.holding.map((code) => renderStockRow(code, 'holding', 1))}
                <div
                  className={`${s.groupTitle} ${s.level0}`}
                  onClick={() => toggleKey('builtin:focus')}
                >
                  <span className={`${s.caret} ${expanded.has('builtin:focus') ? s.caretOpen : ''}`}>▶</span>
                  <span>重点关注</span>
                  <span className={s.groupSummary}>{summarize(tree.focus, quotes)}</span>
                </div>
                {expanded.has('builtin:focus') && tree.focus.map((code) => renderStockRow(code, 'focus', 1))}
                <div
                  className={`${s.groupTitle} ${s.level0}`}
                  onClick={() => toggleKey('builtin:watch')}
                >
                  <span className={`${s.caret} ${expanded.has('builtin:watch') ? s.caretOpen : ''}`}>▶</span>
                  <span>未分组</span>
                  <span className={s.groupSummary}>{summarize(tree.ungroupped, quotes)}</span>
                </div>
                {expanded.has('builtin:watch') && tree.ungroupped.map((code) => renderStockRow(code, 'ungroupped', 1))}
                {tree.topGroups.map((group) => renderGroup(group))}
                <div
                  className={`${s.groupTitle} ${s.level0}`}
                  onClick={() => toggleKey('builtin:speed-ranking')}
                >
                  <span className={`${s.caret} ${expanded.has('builtin:speed-ranking') ? s.caretOpen : ''}`}>▶</span>
                  <span>涨速榜</span>
                  <span className={s.groupSummary}>{(snapshot?.speedRanking ?? []).length} 条</span>
                </div>
                {expanded.has('builtin:speed-ranking') && (snapshot?.speedRanking ?? []).map(renderSpeedRankingRow)}
              </>
            )}
          </div>
        </div>
        {selected && (
          <div className={s.detailSide}>
            <StockDetailPane
              key={selected.code}
              code={selected.code}
              name={quotes.get(selected.code)?.name ?? selected.name}
              tabKey={tabId}
              visible={visible}
              position={positions[selected.code]}
              preferences={preferences}
              onClose={() => setSelected(null)}
            />
          </div>
        )}
      </div>
      {alertOpen && (
        <AlertPanel
          codes={tree?.aStocks ?? []}
          selectedCode={alertTarget}
          onClose={closeAlert}
        />
      )}
      {searchOpen && (
        <SearchDialog
          onClose={() => setSearchOpen(false)}
          onAdded={() => void load()}
          onError={showError}
        />
      )}
      {moveTarget && tree && (
        <MoveDialog
          code={moveTarget.code}
          name={moveTarget.name}
          currentGroupId={moveTarget.currentGroupId}
          groups={tree ? snapshot?.state.groups.filter((group) => group.category === 'A') ?? [] : []}
          onClose={() => setMoveTarget(null)}
          onMoved={() => void load()}
          onError={showError}
        />
      )}
      {groupPrompt && (
        <PromptDialog
          title={groupPrompt.title}
          initialValue={groupPrompt.initialValue}
          placeholder={groupPrompt.placeholder}
          onConfirm={(name) => {
            if (groupPrompt.mode === 'rename') {
              const id = groupPrompt.groupId
              if (id && name !== groupPrompt.initialValue) void runMutate('groupRename', { id, name })
            } else {
              const args: Record<string, unknown> = { name, category: 'A' }
              if (groupPrompt.parentId) args.parentId = groupPrompt.parentId
              void runMutate('groupCreate', args)
            }
            setGroupPrompt(null)
          }}
          onCancel={() => setGroupPrompt(null)}
        />
      )}
      {groupConfirm && (
        <ConfirmDialog
          title={groupConfirm.title}
          message={groupConfirm.message}
          confirmLabel="删除"
          onConfirm={() => {
            void runMutate('groupDelete', { id: groupConfirm.groupId })
            setGroupConfirm(null)
          }}
          onCancel={() => setGroupConfirm(null)}
        />
      )}
      {stockConfirm && (
        <ConfirmDialog
          title={stockConfirm.title}
          message={stockConfirm.message}
          confirmLabel="删除"
          onConfirm={() => {
            const removed = stockConfirm.code
            void runMutate('remove', { code: removed }).then((ok) => {
              if (ok && selected?.code === removed) setSelected(null)
            })
            setStockConfirm(null)
          }}
          onCancel={() => setStockConfirm(null)}
        />
      )}
      {positionTarget && (
        <PositionDialog
          code={positionTarget.code}
          name={positionTarget.name}
          current={positions[positionTarget.code]}
          onClose={() => setPositionTarget(null)}
          onSaved={() => void load()}
          onError={showError}
        />
      )}
      {settingsOpen && (
        <SettingsDialog
          preferences={preferences}
          tickerCodes={snapshot?.state.tickerCodes ?? []}
          onClose={() => setSettingsOpen(false)}
          onSaved={() => void load()}
          onError={showError}
        />
      )}
      {menu && createPortal(
        (<div className={s.menu} style={{ left: menu.x, top: menu.y, zIndex: 999999, background: '#fff' }} onClick={(event) => event.stopPropagation()}>
          {menu.items.map((item) => (
            <button
              key={item.label}
              className={s.menuItem}
              onClick={() => {
                setMenu(null)
                item.action()
              }}
            >
              {item.label}
            </button>
          ))}
        </div>),
        document.body
      )}
    </div>
  )
}
