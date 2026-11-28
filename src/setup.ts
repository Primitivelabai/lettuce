import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type App =
  'Claude Code' | 'Claude Code (project)' | 'Claude Desktop' | 'Cursor' | 'Cursor (project)' | 'Gemini CLI';

interface Config {
  app: App;
  path: string;
}

export function findConfigs(env: {
  home: string;
  appData?: string;
  cwd: string;
  platform: NodeJS.Platform;
}): Config[] {
  const { home, appData, cwd, platform } = env;
  const configs: Config[] = [
    { app: 'Claude Code', path: join(home, '.claude.json') },
    { app: 'Claude Code (project)', path: join(cwd, '.mcp.json') },
    { app: 'Cursor', path: join(home, '.cursor', 'mcp.json') },
    { app: 'Cursor (project)', path: join(cwd, '.cursor', 'mcp.json') },
    { app: 'Gemini CLI', path: join(home, '.gemini', 'settings.json') },
  ];
  const desktop =
    platform === 'win32'
      ? appData && join(appData, 'Claude')
      : platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'Claude')
        : platform === 'linux'
          ? join(home, '.config', 'Claude')
          : undefined;
  if (desktop) {
    configs.splice(2, 0, { app: 'Claude Desktop', path: join(desktop, 'claude_desktop_config.json') });
  }

  const seen = new Set<string>();
  return configs.filter(({ path }) => {
    if (seen.has(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
    seen.add(path);
    return true;
  });
}

type Entry = Record<string, unknown>;
type Location = ['mcpServers', string] | ['projects', string, 'mcpServers', string];

export interface Server {
  name: string;
  location: Location;
  status: 'wrapped' | 'remote' | 'stdio';
  entry: Entry;
}

function asRecord(value: unknown): Entry | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Entry) : undefined;
}

function wrapIndex(entry: Entry): number {
  const args = Array.isArray(entry.args) ? entry.args : [];
  if ((entry.command === 'lettuce' || entry.command === 'lettuce-mcp') && args[0] === 'wrap') {
    return 0;
  }
  return args.findIndex((arg, i) => arg === 'wrap' && args[i - 1] === 'lettuce-mcp');
}

export function listServers(json: unknown): Server[] {
  const servers: Server[] = [];
  const add = (config: unknown, project?: string) => {
    for (const [name, value] of Object.entries(asRecord(asRecord(config)?.mcpServers) ?? {})) {
      const entry = asRecord(value);
      if (!entry) continue;
      let status: Server['status'];
      if (wrapIndex(entry) !== -1) status = 'wrapped';
      else if (
        Object.hasOwn(entry, 'url') ||
        ['http', 'sse', 'streamable-http'].some((type) => type === entry.type)
      ) {
        status = 'remote';
      } else if (typeof entry.command === 'string') status = 'stdio';
      else continue;
      const location: Location =
        project === undefined ? ['mcpServers', name] : ['projects', project, 'mcpServers', name];
      servers.push({ name, location, status, entry });
    }
  };
  add(json);
  for (const [project, config] of Object.entries(asRecord(asRecord(json)?.projects) ?? {})) {
    add(config, project);
  }
  return servers;
}

export function wrapEntry(
  entry: Entry,
  name: string,
  policyPath: string,
  platform: NodeJS.Platform = process.platform,
): Entry {
  if (wrapIndex(entry) !== -1) throw new Error('This server is already wrapped.');
  if (typeof entry.command !== 'string' || (entry.args != null && !Array.isArray(entry.args))) {
    throw new Error('Expected a command and an optional list of arguments.');
  }
  const args = Array.isArray(entry.args) ? entry.args : [];
  const prefix = platform === 'win32' ? ['/c', 'npx'] : [];
  const result = {
    ...entry,
    command: platform === 'win32' ? 'cmd' : 'npx',
    args: [
      ...prefix,
      '-y',
      'lettuce-mcp',
      'wrap',
      '--policy',
      policyPath,
      '--name',
      name,
      '--',
      entry.command,
      ...args,
    ],
  };
  return result;
}

export function unwrapEntry(entry: Entry): Entry {
  const wrap = wrapIndex(entry);
  const args: unknown[] = Array.isArray(entry.args) ? entry.args : [];
  const sep = args.indexOf('--', wrap + 1);
  const command = args[sep + 1];
  if (wrap === -1 || sep === -1 || typeof command !== 'string') {
    throw new Error('Could not find the original command.');
  }
  const result: Entry = { ...entry, command };
  const upstream = args.slice(sep + 2);
  // No marker keys are added to the config (strict config checkers may reject unknown keys),
  // so an entry that had no arguments, an empty list or null unwraps to one with no args.
  if (upstream.length) result.args = upstream;
  else delete result.args;
  return result;
}

export function wrappedPolicy(entry: Entry): string | undefined {
  const start = wrapIndex(entry);
  if (start === -1 || !Array.isArray(entry.args)) return;
  let policy: string | undefined;
  for (let i = start + 1; i < entry.args.length && entry.args[i] !== '--'; i++) {
    const flag = entry.args[i];
    const value = entry.args[i + 1];
    if (
      (flag === '--policy' || flag === '--name' || flag === '--agent') &&
      typeof value === 'string' &&
      value &&
      value !== '--'
    ) {
      i++;
      if (flag === '--policy') policy = value;
    }
  }
  return policy;
}

function parseConfig(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    // JSON.parse errors can contain parts of the config, including tokens.
    throw new Error('Not valid JSON.');
  }
}

export function readConfig(path: string): unknown {
  return parseConfig(readFileSync(path, 'utf8'));
}

interface Span {
  start: number;
  end: number;
  fields: Map<string, Span> | undefined;
}

// The JSON is already validated. Locate values without re-encoding the rest of the file.
function spans(raw: string): Span {
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/gs;
  let token = tokens.exec(raw);
  const peek = () => token?.[0];
  const take = () => {
    const current = token!;
    token = tokens.exec(raw);
    return current;
  };
  const read = (): Span => {
    const first = take();
    let last = first;
    let fields: Map<string, Span> | undefined;
    if (first[0] === '{') {
      fields = new Map();
      while (peek() !== '}') {
        const key = JSON.parse(take()[0]) as string;
        take(); // colon
        fields.set(key, read());
        if (peek() !== ',') break;
        take();
      }
      last = take();
    } else if (first[0] === '[') {
      for (let depth = 1; depth > 0;) {
        last = take();
        if (last[0] === '[') depth++;
        if (last[0] === ']') depth--;
      }
    }
    return { start: first.index, end: last.index + last[0].length, fields };
  };
  return read();
}

function backupFile(path: string, raw: string): string {
  for (let time = Date.now(); ; time += 1000) {
    const stamp = new Date(time).toISOString().slice(0, 19).replace(/\D/g, '');
    const backup = `${path}.lettuce-backup-${stamp}`;
    try {
      writeFileSync(backup, raw, { flag: 'wx', mode: 0o600 });
      return backup;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

export function applyToFile(
  path: string,
  transform: (server: Server) => Entry | undefined,
): string | undefined {
  const raw = readFileSync(path, 'utf8');
  const changes = listServers(parseConfig(raw)).flatMap((server) => {
    const entry = transform(server);
    return entry && entry !== server.entry ? [{ server, entry }] : [];
  });
  if (!changes.length) return;

  const root = spans(raw);
  const edits = changes.map(({ server, entry }) => {
    const span = server.location.reduce((node, key) => node.fields!.get(key)!, root);
    const indent = '  '.repeat(server.location.length);
    const fields = Object.entries(entry).flatMap(([key, value]) => {
      const old = span.fields?.get(key);
      const text =
        old && Object.is(value, server.entry[key])
          ? raw.slice(old.start, old.end)
          : JSON.stringify(value, null, 2)?.replace(/\n/g, `\n${indent}  `);
      return text === undefined ? [] : [`${indent}  ${JSON.stringify(key)}: ${text}`];
    });
    const text = fields.length ? `{\n${fields.join(',\n')}\n${indent}}` : '{}';
    return { ...span, text };
  });
  let next = raw;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    next = next.slice(0, start) + text + next.slice(end);
  }
  if (!next.endsWith('\n')) next += '\n';
  if (next === raw) return;

  const backup = backupFile(path, raw);
  const temp = `${path}.lettuce-tmp-${randomUUID()}`;
  const fd = openSync(temp, 'wx', statSync(path).mode & 0o777);
  try {
    try {
      writeFileSync(fd, next, 'utf8');
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  return backup;
}
