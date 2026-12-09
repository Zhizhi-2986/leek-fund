/**
 * Top ticker: configurable pinned indices + watchlist stocks added to the bar,
 * refreshed together with the snapshot. A failed refresh is shown as a marker,
 * never by blanking the previously displayed prices.
 */
import type { Quote, SnapshotQuoteStatus } from './types.js'
import { displayPrice, formatPercent } from '../quote.js'
import s from './styles.module.css'

function priceClass(percent: number): string {
  if (percent > 0) return s.up
  if (percent < 0) return s.down
  return s.flat
}

function statusMark(status: SnapshotQuoteStatus | undefined): string | undefined {
  if (!status) return undefined
  if (status.freshness === 'upstream-failed') return '更新失败·显示上次数据'
  if (status.freshness === 'stale') return '数据过期'
  if (status.missingCodes.length > 0) return `部分代码无数据（${status.missingCodes.length}）`
  return undefined
}

export function TopTicker({
  quotes,
  status,
}: {
  quotes: Quote[]
  status?: SnapshotQuoteStatus
}): JSX.Element {
  const mark = statusMark(status)
  if (quotes.length === 0) {
    // An explicitly empty pinned list is not a failure: render an empty bar.
    if (status?.freshness === 'no-data') return <div className={s.ticker} />
    return (
      <div className={s.ticker}>
        <span className={s.tickerHint} title={status?.error}>
          {status?.freshness === 'upstream-failed' ? '指数行情获取失败' : '指数行情加载中…'}
        </span>
      </div>
    )
  }
  return (
    <div className={s.ticker}>
      {quotes.map((quote) => (
        <div key={quote.code} className={s.tickerItem}>
          <span className={s.tickerName}>{quote.name}</span>
          <span className={`${s.tickerValue} ${priceClass(quote.percent)}`}>
            {quote.percent > 0 ? '▲' : quote.percent < 0 ? '▼' : ''} {displayPrice(quote.code, quote.name, quote.price)} {formatPercent(quote.percent)}
          </span>
        </div>
      ))}
      {mark ? (
        <span className={s.tickerStatus} title={status?.error ?? status?.fetchedAt}>
          {mark}
        </span>
      ) : null}
    </div>
  )
}
