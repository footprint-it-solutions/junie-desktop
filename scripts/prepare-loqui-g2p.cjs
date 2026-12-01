'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const manifest = path.join(root, 'tools', 'junie-g2p', 'Cargo.toml');
const mode = process.argv[2] || '--native';
const windowsPackage = mode === '--windows';
if (!windowsPackage && mode !== '--native') {
  process.stderr.write('Usage: node scripts/prepare-loqui-g2p.cjs [--native|--windows]\n');
  process.exit(2);
}

function runCargo(args) {
  const result = spawnSync('cargo', args, { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.error) throw new Error(`Could not start cargo: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`cargo exited with status ${result.status ?? 'unknown'}.`);
}

async function main() {
  let target;
  if (windowsPackage && process.platform !== 'win32') target = 'x86_64-pc-windows-gnu';
  const args = ['build', '--release', '--manifest-path', manifest];
  if (target) args.push('--target', target);
  runCargo(args);

  if (windowsPackage) {
    const targetDirectory = target ? path.join(root, 'tools', 'junie-g2p', 'target', target) : path.join(root, 'tools', 'junie-g2p', 'target');
    const binary = path.join(targetDirectory, 'release', 'junie-g2p.exe');
    const destination = path.join(root, 'vendor', 'junie-g2p-win-x64.exe');
    await fs.promises.mkdir(path.dirname(destination), { recursive: true });
    await fs.promises.copyFile(binary, destination);
    process.stdout.write(`Prepared Windows G2P helper: ${path.relative(root, destination)}\n`);
  }
}

main().catch((error) => {
  process.stderr.write(`loqui-g2p preparation failed: ${error.message}\n`);
  if (windowsPackage && process.platform !== 'win32' && /target.*not installed|can't find crate/i.test(error.message)) {
    process.stderr.write('Install the Rust Windows GNU target with: rustup target add x86_64-pc-windows-gnu\n');
  }
  process.exitCode = 1;
});
