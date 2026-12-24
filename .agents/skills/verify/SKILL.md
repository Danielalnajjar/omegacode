---
name: verify
description: Break a real OmegaCode run on purpose. Use before a pull request that changes run, resume, dispatch or remote code. Not for docs-only or test-only changes.
---

# Verify OmegaCode

Run every step from the repository root, on Linux or a Mac, inside a BB thread. Each step must end as described; if one does not, stop, keep the run directory and report the step, the run ID and what happened. The agents are Claude Sonnet at low effort, the smallest model allowed.

## 1. Build

```sh
pnpm install --frozen-lockfile && pnpm build && node dist/cli.js doctor
```

If this fails, stop and report the error. Do not test another build instead.

```sh
SKILL="$PWD/.agents/skills/verify"; OC="$PWD/dist/cli.js"
export OMEGACODE_HOME="$(mktemp -d)"; REPO="$(mktemp -d)"
git init -q "$REPO" && git -C "$REPO" commit -q --allow-empty -m base && cd "$REPO"
```

## 2. Run and interrupt

```sh
node "$OC" run "$SKILL/local.workflow.js" --detach --json --no-serve   # prints the run ID
```

Agent `quick` answers at once. Agent `slow` commits `one`, then runs one command that sleeps 45 seconds and commits `two`. While that command sleeps (`git log aw/<run ID>-2` shows `one`), kill the run without warning:

```sh
kill -9 "$(cat "$OMEGACODE_HOME/runs/<run ID>/.heartbeat")"
```

## 3. Resume, and resume again while it runs

At once, before the 45 seconds are over, run this twice in a row:

```sh
node "$OC" run "$SKILL/local.workflow.js" --resume <run ID> --detach --json --no-serve
```

- The first starts. The second exits 1, and `run.log` says the run is still running.
- `node "$OC" wait <run ID> --json` ends `completed` with `ALPHA` and `BETA`.
- `quick` was replayed: its last event in `events.jsonl` has `"cached":true`.
- `git log aw/<run ID>-2` shows `one` and `two` once each. A second `two`, or one made less than 45 seconds after the resume, means the killed run's worker went on beside the new one.

## 4. Run it twice

Start step 2's command twice without waiting. Both runs complete, with different run IDs, and each has its own branch with `one` and `two`.

## 5. Drop a remote machine

Skip this only if the change cannot reach remote code. It creates one small thread VM, then a replacement, and takes about 8 minutes.

```sh
node "$OC" run "$SKILL/remote.workflow.js" --instabox-max 1 --instabox-ttl 1h --detach --json --no-serve
```

A new VM has main's build, and the run waits 6 minutes for it to get yours. Push your branch, and as soon as `events.jsonl` logs `thread VM host_…`, install it there. Do the same for the replacement.

```sh
bb terminal run --machine <host ID> -- bash -lc 'cd ~/code/omegacode && git fetch -q origin +<branch>:refs/remotes/origin/verify && git checkout -q --detach origin/verify && pnpm install --frozen-lockfile && bash scripts/refresh-global.sh --fast'
```

When `events.jsonl` logs `commits are arriving`, drop the VM within a minute: `bb thread archive <holder thread>`, the ID in the same `thread VM` line.

- `events.jsonl` logs `lost instabox-1` and then a new `thread VM` with another host ID.
- The run ends `completed` with `GAMMA`, and `git log aw/<run ID>-1` shows `one` and `two` once each, with `one` made before the drop.
- Every `instabox-*.json` in the run directory has `"released": true`, so no VM is left.

## Report

Per step: passed, or what happened instead, with the run ID. Delete `$REPO` and `$OMEGACODE_HOME` only when every step passed.
