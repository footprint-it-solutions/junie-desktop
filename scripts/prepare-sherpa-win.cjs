'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const tar = require('tar');

async function main() {
  const root = path.resolve(__dirname, '..');
  const packagePath = path.join(root, 'node_modules', 'sherpa-onnx-node', 'package.json');
  const addonDirectory = path.join(root, 'node_modules', 'sherpa-onnx-win-x64');
  const addonPath = path.join(addonDirectory, 'sherpa-onnx.node');
  if (!fs.existsSync(packagePath)) throw new Error('Install app dependencies before packaging the Windows app.');
  if (fs.existsSync(addonPath)) return;

  const { version } = JSON.parse(await fs.promises.readFile(packagePath, 'utf8'));
  const url = `https://registry.npmjs.org/sherpa-onnx-win-x64/-/sherpa-onnx-win-x64-${version}.tgz`;
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`Could not download the sherpa-onnx Windows runtime (HTTP ${response.status}).`);

  const stagingDirectory = await fs.promises.mkdtemp(path.join(path.dirname(addonDirectory), '.sherpa-win-'));
  try {
    await pipeline(Readable.fromWeb(response.body), tar.x({ cwd: stagingDirectory, strip: 1, gzip: true }));
    const addonPackage = JSON.parse(await fs.promises.readFile(path.join(stagingDirectory, 'package.json'), 'utf8'));
    if (addonPackage.name !== 'sherpa-onnx-win-x64' || addonPackage.version !== version || !fs.existsSync(path.join(stagingDirectory, 'sherpa-onnx.node'))) {
      throw new Error('The downloaded sherpa-onnx package is incomplete or has the wrong version.');
    }
    await fs.promises.rm(addonDirectory, { recursive: true, force: true });
    await fs.promises.rename(stagingDirectory, addonDirectory);
  } finally {
    await fs.promises.rm(stagingDirectory, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  process.stderr.write(`Windows speech runtime preparation failed: ${error.message}\n`);
  process.exitCode = 1;
});
