/**
 * run-all.ts — convenience runner: spawns leader + api + web + engine as
 * child processes with prefixed logs. Boot itself never spawns daemons
 * (INTERFACES.md §8: the orchestrator runs each separately); this exists
 * purely for local convenience.
 *
 *   pnpm -C tools/synth run-all
 *
 * Override the engine command with ENGINE_CMD (default: `cargo run -p engine`).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { REPO_ROOT, loadEnv } from './lib.js';

interface Proc {
  name: string;
  color: string;
  cmd: string;
  args: string[];
}

const RESET = '\x1b[0m';

const PROCS: Proc[] = [
  { name: 'leader', color: '\x1b[36m', cmd: 'npx', args: ['tsx', 'tools/synth/src/leader.ts'] },
  { name: 'engine', color: '\x1b[33m', cmd: 'sh', args: ['-c', process.env['ENGINE_CMD'] ?? 'cargo run -p engine'] },
  { name: 'api', color: '\x1b[32m', cmd: 'npx', args: ['tsx', 'services/api/src/server.ts'] },
  { name: 'web', color: '\x1b[35m', cmd: 'pnpm', args: ['-C', 'apps/web', 'dev'] },
];

const children = new Map<string, ChildProcess>();
let shuttingDown = false;

function prefixPipe(name: string, color: string, stream: NodeJS.ReadableStream, err: boolean): void {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const out = `${color}[${name}]${RESET} ${line}`;
      if (err) process.stderr.write(`${out}\n`);
      else process.stdout.write(`${out}\n`);
    }
  });
  stream.on('end', () => {
    if (buf.length > 0) process.stdout.write(`${color}[${name}]${RESET} ${buf}\n`);
  });
}

function launch(p: Proc): void {
  const child = spawn(p.cmd, p.args, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  children.set(p.name, child);
  if (child.stdout !== null) prefixPipe(p.name, p.color, child.stdout, false);
  if (child.stderr !== null) prefixPipe(p.name, p.color, child.stderr, true);
  child.on('exit', (code, signal) => {
    children.delete(p.name);
    console.log(`${p.color}[${p.name}]${RESET} exited (code=${code ?? 'null'} signal=${signal ?? 'null'})`);
    if (!shuttingDown && children.size === 0) process.exit(code ?? 0);
  });
  child.on('error', (e) => {
    console.error(`${p.color}[${p.name}]${RESET} spawn error: ${e.message}`);
  });
  console.log(`${p.color}[${p.name}]${RESET} started: ${p.cmd} ${p.args.join(' ')}`);
}

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} — stopping ${children.size} child processes…`);
  for (const [, child] of children) child.kill('SIGINT');
  setTimeout(() => {
    for (const [, child] of children) child.kill('SIGKILL');
    process.exit(0);
  }, 8000).unref();
  const check = setInterval(() => {
    if (children.size === 0) {
      clearInterval(check);
      process.exit(0);
    }
  }, 250);
  check.unref();
}

function main(): void {
  loadEnv(); // ensures .env.local is loaded into child env expectations
  console.log('run-all: spawning leader + engine + api + web (Ctrl-C stops all)');
  for (const p of PROCS) launch(p);
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
