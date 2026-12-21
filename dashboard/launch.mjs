// The API's long calendar ranges create short-lived JSON arrays. Node's default
// heap growth keeps their pages resident beyond the dashboard's 60 MB budget.
// Small young generations and size-oriented compilation keep GC incremental
// under this workload. This is a dashboard budget, separate from the collector.
export const DASHBOARD_NODE_FLAGS = Object.freeze([
  '--max-old-space-size=16', '--max-semi-space-size=1', '--initial-old-space-size=2',
  '--heap-growing-percent=10', '--optimize-for-size', '--single-threaded-gc',
  '--lite-mode', '--disable-warning=ExperimentalWarning'
]);
