import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { test, expect } from 'vitest';

const run = promisify(execFile);
test('extracted transition journal survives every persistence boundary and recovery interruption', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'transition-recovery-'));
  try {
    const source = await fs.readFile('recipes/default/development-team.md', 'utf8');
    const recipe = YAML.parse(source.slice(4, source.indexOf('\n---\n', 4)));
    for (const [name, key] of [['ticket-transition.py', 'team.scripts_ticket_transition_py'], ['operational_policy.py', 'team.scripts_operational_policy_py']]) {
      await fs.writeFile(path.join(root, name), recipe.templates[key]);
    }
    const result = await run('python3', ['-B', 'tests/fixtures/ticket-transition-recovery.py', root], { timeout: 60000 });
    expect(result.stderr).toContain('OK');
    expect(result.stdout).toContain('PERSISTENCE_MATRIX');
    console.log(result.stdout.trim());
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 65000);
