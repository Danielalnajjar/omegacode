// Never let an ambient BB session turn an offline test into live RPC traffic.
// Test-owned subprocesses inherit their explicit fixtures.
if (process.argv[1]?.endsWith(".test.ts")) {
  for (const key of ["BB_THREAD_ID", "BB_THREAD_STORAGE", "BB_PROJECT_ID", "BB_ENVIRONMENT_ID", "OMEGACODE_BB_ORIGIN", "OMEGACODE_CHILD", "OMEGACODE_REMOTE_RUNNER"]) delete process.env[key]
  // This machine's own bb would book the test's agents in the live memory ledger. A test that needs bb names its fixture.
  process.env.BB_CLI = "/nonexistent/bb"
}
// Tests spawn `node` and `git` by name under a temp HOME. A mise shim then resolves its config
// against that HOME and fails on a host whose global mise config is untrusted. Resolve both tools
// without shims: the running node's own directory first, shim directories dropped.
{
  const { dirname, delimiter } = await import("node:path")
  const kept = (process.env.PATH ?? "").split(delimiter).filter(dir => dir && !/[\\/]mise[\\/]shims$/.test(dir))
  process.env.PATH = [dirname(process.execPath), ...kept].join(delimiter)
}
process.env.TSX_DISABLE_CACHE = "1"
await import("tsx")
