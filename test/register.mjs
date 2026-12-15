// Never let an ambient BB session turn an offline test into live RPC traffic.
// Test-owned subprocesses inherit their explicit fixtures.
if (process.argv[1]?.endsWith(".test.ts")) {
  for (const key of ["BB_THREAD_ID", "BB_THREAD_STORAGE", "BB_PROJECT_ID", "BB_ENVIRONMENT_ID", "OMEGACODE_BB_ORIGIN", "OMEGACODE_CHILD", "OMEGACODE_REMOTE_RUNNER"]) delete process.env[key]
}
process.env.TSX_DISABLE_CACHE = "1"
await import("tsx")
