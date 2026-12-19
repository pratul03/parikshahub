import { spawn, type ChildProcess } from 'node:child_process';
import { seedDemoData } from './seed.js';

const children: ChildProcess[] = [];

function startProc(name: string, cmd: string, args: string[]) {
  const proc = spawn(cmd, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  proc.stdout?.on('data', (d) => process.stdout.write(`[${name}] ${d}`));
  proc.stderr?.on('data', (d) => process.stderr.write(`[${name}:err] ${d}`));
  proc.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      console.error(`[${name}] exited with code ${code}`);
    }
  });
  children.push(proc);
  return proc;
}

function shutdown() {
  for (const c of children) {
    c.kill('SIGTERM');
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

async function main() {
  console.log('Starting ParikshaHub local stack...');
  startProc('simulators', 'pnpm', ['exec', 'tsx', 'services/simulators/src/index.ts']);
  startProc('app-svc', 'pnpm', ['exec', 'tsx', 'services/application-service/src/index.ts']);
  startProc('alloc-svc', 'pnpm', ['exec', 'tsx', 'services/allocation-service/src/index.ts']);
  startProc('admit-worker-1', 'pnpm', ['exec', 'tsx', 'services/allocation-service/src/worker.ts']);
  startProc('scoring-svc', 'pnpm', ['exec', 'tsx', 'services/scoring-service/src/index.ts']);
  startProc('scoring-worker-1', 'pnpm', ['exec', 'tsx', 'services/scoring-service/src/worker.ts']);
  startProc('notif-svc', 'pnpm', ['exec', 'tsx', 'services/notification-service/src/index.ts']);
  startProc('notif-worker-1', 'pnpm', ['exec', 'tsx', 'services/notification-service/src/worker.ts']);
  startProc('read-svc', 'pnpm', ['exec', 'tsx', 'services/read-model-service/src/index.ts']);
  startProc('web', 'pnpm', ['--filter', '@parikshahub/web', 'dev']);

  await seedDemoData();
  console.log('\nParikshaHub is live!');
  console.log('Frontend: http://localhost:3000');
}

main().catch((err) => {
  console.error(err);
  shutdown();
});
