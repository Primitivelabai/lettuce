import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyToFile, findConfigs, listServers, unwrapEntry, wrapEntry } from '../src/setup.js';

function temp(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'lettuce-setup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(path: string, raw: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, raw, 'utf8');
}

function desktop(home: string, appData: string, platform: NodeJS.Platform): string {
  const dir =
    platform === 'win32'
      ? appData
      : platform === 'darwin'
        ? join(home, 'Library', 'Application Support')
        : join(home, '.config');
  return join(dir, 'Claude', 'claude_desktop_config.json');
}

for (const platform of ['win32', 'darwin', 'linux'] as const) {
  test(`finds existing configs for ${platform}`, (t) => {
    const home = temp(t);
    const cwd = join(home, 'project');
    const appData = join(home, 'appdata');
    const expected = [
      { app: 'Claude Code', path: join(home, '.claude.json') },
      { app: 'Claude Code (project)', path: join(cwd, '.mcp.json') },
      { app: 'Claude Desktop', path: desktop(home, appData, platform) },
      { app: 'Cursor', path: join(home, '.cursor', 'mcp.json') },
      { app: 'Cursor (project)', path: join(cwd, '.cursor', 'mcp.json') },
      { app: 'Gemini CLI', path: join(home, '.gemini', 'settings.json') },
    ];
    assert.deepEqual(findConfigs({ home, appData, cwd, platform }), []);
    for (const { path } of expected) put(path, '{}');
    assert.deepEqual(findConfigs({ home, appData, cwd, platform }), expected);
    const sameDir = findConfigs({ home, appData, cwd: home, platform });
    assert.equal(sameDir.filter((c) => c.app.startsWith('Cursor')).length, 1);
  });
}

test('lists global and project servers without confusing remote and stdio', () => {
  const json = {
    mcpServers: {
      local: { command: 'node' },
      remote: { url: 'https://example.invalid' },
      http: { type: 'http', command: 'node' },
      sse: { type: 'sse' },
      stream: { type: 'streamable-http' },
      wrapped: { command: 'lettuce', args: ['wrap', '--', 'node'] },
    },
    projects: {
      '/project': {
        mcpServers: { other: { command: 'npx', args: ['-y', 'lettuce-mcp', 'wrap', '--', 'node'] } },
      },
    },
  };
  assert.deepEqual(
    listServers(json).map(({ location, status }) => [location, status]),
    [
      [['mcpServers', 'local'], 'stdio'],
      [['mcpServers', 'remote'], 'remote'],
      [['mcpServers', 'http'], 'remote'],
      [['mcpServers', 'sse'], 'remote'],
      [['mcpServers', 'stream'], 'remote'],
      [['mcpServers', 'wrapped'], 'wrapped'],
      [['projects', '/project', 'mcpServers', 'other'], 'wrapped'],
    ],
  );
  assert.deepEqual(unwrapEntry(json.mcpServers.wrapped), { command: 'node' });
});

for (const platform of ['win32', 'linux'] as const) {
  test(`wraps and unwraps exactly on ${platform}`, () => {
    for (const entry of [
      { command: 'node' },
      { command: 'node', args: [] },
      { command: 'node', args: null },
      {
        command: 'node',
        args: ['server.js', '--'],
        env: { KEEP: 'example' },
        cwd: '.',
        type: 'stdio',
      },
    ]) {
      const wrapped = wrapEntry(entry, 'test', '/policy', platform);
      assert.equal(wrapped.command, platform === 'win32' ? 'cmd' : 'npx');
      assert.deepEqual(wrapped.args, [
        ...(platform === 'win32' ? ['/c', 'npx'] : []),
        '-y',
        'lettuce-mcp',
        'wrap',
        '--policy',
        '/policy',
        '--name',
        'test',
        '--',
        'node',
        ...(entry.args ?? []),
      ]);
      const { args: _args, ...rest } = entry as { args?: unknown };
      const expected = entry.args?.length ? entry : rest;
      assert.deepEqual(unwrapEntry(wrapped), expected);
      assert.deepEqual(unwrapEntry(JSON.parse(JSON.stringify(wrapped))), expected);
      assert.ok(!Object.keys(wrapped).some((k) => k.startsWith('x-lettuce')));
      assert.throws(() => wrapEntry(wrapped, 'test', '/policy', platform), /already wrapped/);
    }
  });
}

test('edits only server values and keeps a backup for each write', (t) => {
  const path = join(temp(t), 'config.json');
  const untouched = String.raw`"other": { "n": 999999999999999999999, "s": "\u0061" }`;
  const raw = `{\n  ${untouched},\n  "projects": {"p":{"mcpServers":{"a":{"command":"node"}}}}\n}\n`;
  put(path, raw);
  assert.equal(
    applyToFile(path, () => undefined),
    undefined,
  );
  assert.deepEqual(readdirSync(dirname(path)), ['config.json']);
  const backup = applyToFile(path, ({ name, entry }) => wrapEntry(entry, name, '/policy'))!;
  assert.match(backup.slice(path.length), /^\.lettuce-backup-\d{14}$/);
  assert.equal(readFileSync(backup, 'utf8'), raw);
  const updated = readFileSync(path, 'utf8');
  assert.ok(updated.includes(untouched));
  assert.ok(updated.endsWith('\n'));
  assert.equal(listServers(JSON.parse(updated))[0].status, 'wrapped');
  const second = applyToFile(path, ({ entry }) => unwrapEntry(entry))!;
  assert.notEqual(second, backup);
  assert.equal(readFileSync(second, 'utf8'), updated);
  assert.equal(readFileSync(backup, 'utf8'), raw);
});

test('does not change or back up invalid JSON', (t) => {
  const path = join(temp(t), 'config.json');
  const raw = '{"env":{"EXAMPLE":"do-not-print"},broken}';
  put(path, raw);
  assert.throws(() => applyToFile(path, () => assert.fail('invalid JSON')), /^Error: Not valid JSON\.$/);
  assert.equal(readFileSync(path, 'utf8'), raw);
  assert.deepEqual(readdirSync(dirname(path)), ['config.json']);
});

function cli(home: string, args: string[], input?: string): string {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../src/cli.js', import.meta.url)), ...args],
    {
      cwd: home,
      encoding: 'utf8',
      input,
      timeout: 5000,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, 'appdata'),
        LETTUCE_HOME: join(home, '.lettuce'),
      },
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout + result.stderr;
}

test('setup previews, protects, reports status and undoes on a temp home', (t) => {
  const home = temp(t);
  const path = desktop(home, join(home, 'appdata'), process.platform);
  const state = join(home, '.lettuce');
  const policy = join(state, 'default.yaml');
  const config = {
    mcpServers: {
      fake: { command: 'node', args: ['server.js'], env: { EXAMPLE: 'do-not-print' } },
      remote: { url: 'https://example.invalid' },
    },
  };
  const raw = `${JSON.stringify(config, null, 2)}\n`;
  put(path, raw);
  const preview = cli(home, ['setup', '--dry-run']);
  assert.match(preview, /Would protect Claude Desktop › fake/);
  assert.equal(readFileSync(path, 'utf8'), raw);
  assert.equal(existsSync(state), false);
  assert.deepEqual(readdirSync(dirname(path)), ['claude_desktop_config.json']);

  const setup = cli(home, ['setup', '--yes']);
  assert.match(setup, /fake: stdio/);
  assert.match(setup, /remote: remote/);
  assert.match(setup, /Backup: .*\.lettuce-backup-\d{14}/);
  assert.match(setup, /Restart Claude Desktop so they pick up the change/);
  assert.ok(setup.includes(`Your rules: ${policy}.`));
  assert.equal(existsSync(policy), true);
  const protectedConfig = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(protectedConfig.mcpServers.fake, wrapEntry(config.mcpServers.fake, 'fake', policy));
  assert.deepEqual(protectedConfig.mcpServers.remote, config.mcpServers.remote);
  assert.match(cli(home, ['setup', '--yes']), /No configs changed/);

  put(join(state, 'receipts.jsonl'), '{"ts":"2025-01-01T00:00:00Z"}\n{"ts":"2025-01-02T00:00:00Z"}\n');
  const status = cli(home, ['status']);
  assert.match(status, /fake: wrapped/);
  assert.ok(status.includes(`Policy: ${policy}`));
  assert.ok(status.includes(`Loads: ${policy}`));
  assert.match(status, /Receipts: 2\. Latest: 2025-01-02T00:00:00Z/);
  assert.doesNotMatch(preview + setup + status, /do-not-print/);

  put(policy, 'default_action: invalid\n');
  assert.match(cli(home, ['status']), /default_action must be allow, ask or never/);
  assert.match(cli(home, ['undo', '--yes']), /Changed /);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), config);
});

test('asks per server and checks the local policy for a manual wrap', (t) => {
  const home = temp(t);
  const path = join(home, '.mcp.json');
  put(path, '{"mcpServers":{"first":{"command":"node"},"second":{"command":"node"}}}\n');
  const setup = cli(home, ['setup'], 'n\n\n');
  assert.match(setup, /Protect Claude Code \(project\) › first\? \[Y\/n\]/);
  assert.match(setup, /Protect Claude Code \(project\) › second\? \[Y\/n\]/);
  assert.deepEqual(
    listServers(JSON.parse(readFileSync(path, 'utf8'))).map(({ status }) => status),
    ['stdio', 'wrapped'],
  );
  cli(home, ['undo'], 'no\n');
  assert.equal(listServers(JSON.parse(readFileSync(path, 'utf8')))[1].status, 'wrapped');

  put(path, '{"mcpServers":{"manual":{"command":"lettuce-mcp","args":["wrap","--","node"]}}}\n');
  const policy = join(home, 'lettuce.yaml');
  put(policy, 'default_action: ask\n');
  const status = cli(home, ['status']);
  assert.match(status, /lettuce\.yaml in the folder the app starts in, else /);
  assert.ok(status.includes(`Loads: ${policy}`));
});
