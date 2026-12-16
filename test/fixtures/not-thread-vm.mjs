// Preloaded into child CLI processes of the instabox tests: the tests also run on thread VMs,
// where a top-level instabox run is refused, so the child does not see the thread-VM marker.
import fs from "node:fs"

const exists = fs.existsSync
fs.existsSync = (path) => path === "/etc/thread-vm/base-verified" ? false : exists(path)
