/**
 * Client-side type re-exports. Type-only: erased at compile time, so the
 * browser bundle never carries host code through this module.
 */
export type {
  Quote,
  SpeedRankingItem,
  Group,
  State,
  StockCandidate,
  Category,
  Position,
  DisplayPreferences,
  ColorScheme,
  RowDensity,
  QuoteFetchDiagnostics,
  SnapshotQuoteStatus,
  QuoteFailureKind,
} from '../types.js'
