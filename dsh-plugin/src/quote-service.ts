/**
 * Quote request coalescing, short-lived caching and diagnostics.
 *
 * Requirements (0.1.1 §行情数据源可诊断):
 *   - concurrent identical requests (same normalized code set) share ONE
 *     upstream Sina call;
 *   - a bounded 2-second cache absorbs repeated polls, but a cached response
 *     keeps the timestamp of the fetch that produced it (`fetchedAt`), so the
 *     UI can never mistake old data for a fresh fetch;
 *   - every response reports whether it came from the cache (`fromCache`),
 *     whether it joined another in-flight request (`deduped`) and why it is
 *     incomplete (`missingCodes`, `failureKind` = upstream | network | empty).
 */
import { marketStatus } from './market-status.js'
import { fetchQuotes } from './quote.js'
import type {
  Quote,
  QuoteFailureKind,
  QuoteFetchDiagnostics,
  QuoteFetchResult,
  SnapshotQuoteStatus,
} from './types.js'

/** Default TTL for repeated identical quote requests. */
export const QUOTE_CACHE_TTL_MS = 2_000

/** Hard bound on cached code sets (oldest inserted entry is evicted). */
export const QUOTE_CACHE_MAX_ENTRIES = 64

const DEFAULT_TIMEOUT_MS = 8_000

interface CacheEntry {
  quotes: Map<string, Quote>
  fetchedAt: number
  status: QuoteFetchDiagnostics['status']
  missingCodes: string[]
  failureKind?: QuoteFailureKind
}

export interface QuoteFetchOptions {
  timeoutMs?: number
  signal?: AbortSignal
  /** Override the cache TTL (tests); production uses QUOTE_CACHE_TTL_MS. */
  ttlMs?: number
  /** Override "now" for cache/freshness decisions (tests). */
  now?: () => number
}

const cache = new Map<string, CacheEntry>()
const inFlight = new Map<string, Promise<QuoteFetchResult>>()

/** Canonical form used for the request key: global indices keep their case. */
export function normalizeQuoteCode(code: string): string {
  const raw = String(code ?? '').trim()
  if (!raw) return ''
  if (raw.startsWith('b_') || raw.startsWith('int_')) return raw
  return raw.toLowerCase().replace(/\$/g, '.')
}

/** Normalize + deduplicate one requested code set, preserving input order. */
export function normalizeQuoteCodes(codes: Iterable<string>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const code of codes) {
    const normalized = normalizeQuoteCode(code)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

/** Stable cache key: same code set in any order maps to one entry. */
export function quoteRequestKey(codes: string[]): string {
  return [...codes].sort().join(',')
}

function abortError(): Error {
  return new DOMException('The operation was aborted.', 'AbortError')
}

/** Await `promise` but reject as soon as the caller's own signal aborts. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

function classifyFailure(error: unknown): { failureKind: QuoteFailureKind; message: string } {
  const message = error instanceof Error ? error.message : String(error)
  if (/^HTTP \d{3}$/.test(message)) {
    return { failureKind: 'upstream', message: `上游接口返回 ${message}` }
  }
  if (error instanceof SyntaxError) {
    return { failureKind: 'upstream', message: `上游响应无法解析：${message}` }
  }
  // Everything else reaching here is a transport-level failure (DNS, reset,
  // timeout, abort, fetch TypeError); HTTP/parse failures were classified above.
  return { failureKind: 'network', message: `网络请求失败：${message}` }
}

function resultFrom(
  keyQuotes: Map<string, Quote>,
  requested: string[],
  status: QuoteFetchDiagnostics['status'],
  fetchedAt: number,
  missingCodes: string[],
  options: { fromCache: boolean; deduped: boolean; failureKind?: QuoteFailureKind; error?: string }
): QuoteFetchResult {
  const quoteMap = new Map<string, Quote>()
  for (const code of requested) {
    const quote = keyQuotes.get(code)
    if (quote) quoteMap.set(code, quote)
  }
  return {
    quotes: requested.map((code) => keyQuotes.get(code)).filter((quote): quote is Quote => Boolean(quote)),
    quoteMap,
    diagnostics: {
      status,
      source: 'sina',
      fetchedAt: new Date(fetchedAt).toISOString(),
      fromCache: options.fromCache,
      deduped: options.deduped,
      failureKind: options.failureKind,
      error: options.error,
      missingCodes,
    },
  }
}

function remember(key: string, entry: CacheEntry): void {
  cache.delete(key)
  cache.set(key, entry)
  while (cache.size > QUOTE_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

async function upstreamCall(
  key: string,
  codes: string[],
  timeoutMs: number,
  now: () => number
): Promise<QuoteFetchResult> {
  try {
    const response = await fetchQuotes(codes, timeoutMs)
    const fetchedAt = now()
    const missingCodes = codes.filter((code) => !response.get(code))
    const status: QuoteFetchDiagnostics['status'] =
      missingCodes.length === 0 ? 'ok' : response.size === 0 ? 'failed' : 'partial'
    const failureKind: QuoteFailureKind | undefined = status === 'ok' ? undefined : 'empty'
    const error: string | undefined =
      status === 'failed' ? '上游未返回任何可用行情（响应为空或格式变化）' : undefined
    if (status !== 'failed') {
      remember(key, {
        quotes: new Map(response),
        fetchedAt,
        status,
        missingCodes,
        failureKind,
      })
    }
    return resultFrom(response, codes, status, fetchedAt, missingCodes, {
      fromCache: false,
      deduped: false,
      failureKind,
      error,
    })
  } catch (error) {
    const failure = classifyFailure(error)
    return resultFrom(new Map(), codes, 'failed', now(), codes, {
      fromCache: false,
      deduped: false,
      failureKind: failure.failureKind,
      error: failure.message,
    })
  }
}

/**
 * Fetch quotes with coalescing + caching + diagnostics.
 *
 * An empty code list is not an error: it returns an empty, successful result
 * without touching the cache. A caller-level abort rejects with AbortError;
 * the shared upstream request keeps running for the other waiters.
 */
export async function fetchQuotesWithDiagnostics(
  codes: Iterable<string>,
  options: QuoteFetchOptions = {}
): Promise<QuoteFetchResult> {
  const requested = normalizeQuoteCodes(codes)
  const now = options.now ?? Date.now
  if (requested.length === 0) {
    return resultFrom(new Map(), [], 'ok', now(), [], {
      fromCache: false,
      deduped: false,
    })
  }
  const ttl = options.ttlMs ?? QUOTE_CACHE_TTL_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const key = quoteRequestKey(requested)

  const cached = cache.get(key)
  if (cached && now() - cached.fetchedAt < ttl) {
    return resultFrom(cached.quotes, requested, cached.status, cached.fetchedAt, cached.missingCodes, {
      fromCache: true,
      deduped: false,
      failureKind: cached.failureKind,
    })
  }

  let pending = inFlight.get(key)
  const deduped = pending !== undefined
  if (pending === undefined) {
    pending = upstreamCall(key, requested, timeoutMs, now)
    inFlight.set(key, pending)
    // Clean up on settle regardless of success; both handlers keep an
    // unexpected rejection from becoming an unhandled promise.
    const settle = (): void => {
      if (inFlight.get(key) === pending) inFlight.delete(key)
    }
    pending.then(settle, settle)
  }
  const result = await raceAbort(pending, options.signal)
  return {
    ...result,
    diagnostics: { ...result.diagnostics, deduped },
  }
}

/** Clear cache + in-flight state (tests only). */
export function resetQuoteCacheForTests(): void {
  cache.clear()
  inFlight.clear()
}

/**
 * Classify the overall freshness of a quote result for the snapshot API.
 * A cached (≤ TTL) or deduped response is still labelled by its actual quote
 * time: cache metadata never upgrades old data to "real-time".
 */
export function summarizeQuoteStatus(
  result: Pick<QuoteFetchResult, 'quotes' | 'diagnostics'>,
  now = new Date()
): SnapshotQuoteStatus {
  const { diagnostics } = result
  const quoteTime = result.quotes
    .map((quote) => quote.time)
    .filter(Boolean)
    .sort()
    .at(-1) ?? ''
  let freshness: SnapshotQuoteStatus['freshness']
  let label: string
  if (diagnostics.status === 'failed') {
    freshness = 'upstream-failed'
    label = '行情获取失败'
  } else if (result.quotes.length === 0) {
    // A successful request with no codes (empty pinned list / empty
    // watchlist) is not a failure; report it explicitly.
    if (diagnostics.status === 'ok') {
      freshness = 'no-data'
      label = '暂无行情'
    } else {
      freshness = 'upstream-failed'
      label = '行情获取失败'
    }
  } else {
    const status = marketStatus(quoteTime, now)
    if (status.fresh) {
      freshness = 'live'
      label = '实时'
    } else if (status.phase === 'closed' || status.phase === 'lunch') {
      freshness = 'market-closed'
      label = '休市'
    } else {
      freshness = 'stale'
      label = '数据过期'
    }
  }
  return {
    freshness,
    label,
    status: diagnostics.status,
    source: diagnostics.source,
    fetchedAt: diagnostics.fetchedAt,
    quoteTime,
    fromCache: diagnostics.fromCache,
    deduped: diagnostics.deduped,
    failureKind: diagnostics.failureKind,
    error: diagnostics.error,
    missingCodes: diagnostics.missingCodes,
  }
}

/** One-line diagnostic summary used by the model tool renderer. */
export function describeQuoteDiagnostics(diagnostics: QuoteFetchDiagnostics): string {
  const parts: string[] = []
  if (diagnostics.fromCache) parts.push('缓存 2 秒内')
  if (diagnostics.deduped) parts.push('已合并并发请求')
  if (diagnostics.failureKind === 'network') parts.push('网络不可用')
  if (diagnostics.failureKind === 'upstream') parts.push('上游接口失败')
  if (diagnostics.failureKind === 'empty') parts.push('部分代码无有效数据')
  return parts.join('，')
}
