// Canonical collector flags. The C# widget mirrors this list; the launch
// contract test checks that mirror without launching the widget executable.
export const COLLECTOR_NODE_FLAGS = Object.freeze([
  '--max-old-space-size=96', '--max-semi-space-size=1', '--initial-old-space-size=4',
  '--heap-growing-percent=10', '--optimize-for-size', '--single-threaded-gc',
  // Node's fetch needs WebAssembly for its HTTP parser; --lite-mode disables it.
  '--expose-gc', '--disable-warning=ExperimentalWarning'
]);
