// The instabox tests import this, and preload it into their child CLI processes: the tests also run
// on thread VMs, where a run reaches its instaboxes through BB terminals instead of Tailscale SSH, so
// they do not see the thread-VM marker unless a test sets it.
import fs from "node:fs"

const exists = fs.existsSync
fs.existsSync = (path) => path === "/etc/thread-vm/base-verified" ? false : exists(path)
