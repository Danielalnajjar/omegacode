export const meta = {
  name: 'verify-remote',
  description: 'One agent on a VM this run creates: commits, waits, then commits again',
  machines: ['instabox-1'],
  instaboxSizes: { 'instabox-1': 'small' },
  defaultProvider: 'claude-code',
  defaultModel: 'claude-sonnet-5-6',
}
return await agent(
  'In this Git checkout, run these two commands exactly as written, in the foreground, one after the other. Skip a command whose file is already committed. ' +
    '(1) echo one > one.txt && git add one.txt && git commit -m one ' +
    '(2) sleep 110 && echo two >> two.txt && git add two.txt && git commit -m two ' +
    'Then reply with only the word GAMMA.',
  { label: 'remote', effort: 'low', machine: 'instabox-1', sandbox: 'workspace-write' },
)
