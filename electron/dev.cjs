/** `npm run electron:dev`: start Vite, wait for its port, then launch Electron against it. */
'use strict';
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

const root = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 5173);
const URL_ = `http://localhost:${PORT}/`;
const bin = (name) => path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);

const vite = spawn(bin('vite'), ['--port', String(PORT), '--strictPort'], { cwd: root, stdio: 'inherit' });
let electron = null;

function shutdown(code) {
  if (electron && electron.exitCode === null) electron.kill();
  if (vite.exitCode === null) vite.kill();
  process.exit(code);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
vite.on('exit', (code) => { if (!electron) shutdown(code ?? 1); });

function waitForPort(deadline) {
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = net.connect(PORT, 'localhost');
      s.once('connect', () => { s.end(); resolve(); });
      s.once('error', () => {
        s.destroy();
        if (Date.now() > deadline) reject(new Error(`vite did not open port ${PORT}`));
        else setTimeout(tryOnce, 200);
      });
    };
    tryOnce();
  });
}

waitForPort(Date.now() + 30_000).then(() => {
  const electronPath = require('electron'); // path to the binary when required from Node
  electron = spawn(electronPath, [path.join(__dirname, 'main.cjs')], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_DEV_URL: URL_ },
  });
  electron.on('exit', (code) => shutdown(code ?? 0));
}).catch((err) => {
  console.error(err.message);
  shutdown(1);
});
