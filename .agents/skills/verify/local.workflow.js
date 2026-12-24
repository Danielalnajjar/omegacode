export const meta = {
  name: 'verify-local',
  description: 'One agent answers at once; one commits, then waits and commits again in a single command',
}
const claude = { provider: 'claude-code', model: models.sonnet, effort: 'low' }
const quick = await agent('Reply with only the word ALPHA.', { ...claude, label: 'quick' })
// The second command goes back to its directory by absolute path, as build tools do, so a worker
// left over from a killed run writes into the checkout a resume made in the same place.
const slow = await agent(
  'In this Git checkout, run these two commands exactly as written, in the foreground, one after the other. Skip a command whose file is already committed. ' +
    '(1) echo one > one.txt && git add one.txt && git commit -m one ' +
    '(2) DIR=$PWD; sleep 45; cd "$DIR" && echo two >> two.txt && git add two.txt && git commit -m two ' +
    'Then reply with only the word BETA.',
  { ...claude, label: 'slow', worktree: true, sandbox: 'workspace-write' },
)
return { quick, slow }
