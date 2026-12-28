// Runs the tests. The API tests need PostgreSQL: unless TEST_DATABASE_URL is set, a temporary
// one is started in Docker and removed afterwards. Without Docker those tests are skipped.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const IMAGE = 'postgres:17-alpine';
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8' });
const env = { ...process.env };
let container = '';
const cleanUp = () => { if (container) docker('stop', '-t', '1', container); container = ''; };
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanUp(); process.exit(130); });

if (!env.TEST_DATABASE_URL) {
  // Data lives in memory and the port is open to this machine only.
  const run = docker('run', '-d', '--rm', '--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_PASSWORD=test', '-p', '127.0.0.1::5432', IMAGE, '-c', 'fsync=off');
  if (run.status === 0) {
    container = run.stdout.trim();
    const ready = () => docker('exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres').status === 0;
    for (let i = 0; i < 60 && !ready(); i++) await new Promise((r) => { setTimeout(r, 500); });
    const port = docker('port', container, '5432/tcp').stdout.trim().split(':').pop();
    env.TEST_DATABASE_URL = `postgres://postgres:test@127.0.0.1:${port}/postgres`;
  } else {
    console.log('Docker is not available, so the API tests will be skipped.');
  }
}

const files = fs.readdirSync('test').filter((f) => f.endsWith('.test.js')).map((f) => `test/${f}`);
const child = spawn(process.execPath, ['--test', ...process.argv.slice(2), ...files], { env, stdio: 'inherit' });
child.on('exit', (code) => { cleanUp(); process.exit(code ?? 1); });
