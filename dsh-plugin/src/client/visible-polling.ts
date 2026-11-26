/** Poll only while the host document is visible; resume with an immediate refresh. */
export function startVisiblePolling(refresh: () => void, stopRequest: () => void, intervalMs: number): () => void {
  let timer: ReturnType<typeof setInterval> | undefined
  const syncVisibility = (): void => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    if (document.hidden) {
      stopRequest()
      return
    }
    refresh()
    timer = setInterval(refresh, intervalMs)
  }
  document.addEventListener('visibilitychange', syncVisibility)
  syncVisibility()
  return () => {
    document.removeEventListener('visibilitychange', syncVisibility)
    if (timer !== undefined) clearInterval(timer)
    stopRequest()
  }
}
