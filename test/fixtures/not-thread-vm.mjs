// The instabox tests import this, and preload it into their child CLI processes: the tests also run
// on thread VMs, where a top-level instabox run is refused, so they do not see the thread-VM marker.
import fs from "node:fs"

const exists = fs.existsSync
fs.existsSync = (path) => path === "/etc/thread-vm/base-verified" ? false : exists(path)
