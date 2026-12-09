import { spawn } from 'node:child_process';

const processes = [
  spawn('npm', ['run', 'dev', '--workspace', '@vstudio/api'], { stdio: 'inherit', shell: true }),
  spawn('npm', ['run', 'dev', '--workspace', '@vstudio/web'], { stdio: 'inherit', shell: true }),
];

let exiting = false;
function cleanup(code = 0) {
  if (exiting) return;
  exiting = true;
  for (const child of processes) {
    if (!child.killed) child.kill('SIGTERM');
  }
  setTimeout(() => process.exit(code), 300).unref();
}

process.on('SIGINT', () => cleanup(0));
process.on('SIGTERM', () => cleanup(0));

for (const child of processes) {
  child.on('exit', (code) => {
    if (code && code !== 0) cleanup(code);
  });
}
