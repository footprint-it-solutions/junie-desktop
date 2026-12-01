'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const VERSION = '0.3.0';
const FILENAME = `nemo-speech-${VERSION}-windows-x86_64-cpu.zip`;
const SHA256 = '4ed9740e361e4653f56c3dce7d1e81883a1c8b831c1bd7d01567fff1130b5b05';
const SIZE = 8694509;
const URL = `https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v${VERSION}/${FILENAME}`;

async function hashFile(filename) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function main() {
  const root = path.resolve(__dirname, '..');
  const vendorDirectory = path.join(root, 'vendor');
  const destination = path.join(vendorDirectory, FILENAME);
  await fs.promises.mkdir(vendorDirectory, { recursive: true });
  try {
    const stat = await fs.promises.stat(destination);
    if (stat.size === SIZE && await hashFile(destination) === SHA256) return;
  } catch {}

  const temporary = `${destination}.download-${process.pid}`;
  await fs.promises.rm(temporary, { force: true });
  try {
    process.stdout.write(`Downloading NeMo-Speech.cpp ${VERSION} Windows CPU runtime…\n`);
    const response = await fetch(URL);
    if (!response.ok || !response.body) throw new Error(`Runtime download failed (HTTP ${response.status}).`);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(temporary, { flags: 'wx' }));
    if (bytes !== SIZE) throw new Error(`Runtime archive size mismatch: expected ${SIZE} bytes, received ${bytes}.`);
    if (hash.digest('hex') !== SHA256) throw new Error('Runtime archive failed its SHA-256 integrity check.');
    await fs.promises.rm(destination, { force: true });
    await fs.promises.rename(temporary, destination);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

main().catch((error) => {
  process.stderr.write(`NeMo-Speech.cpp runtime preparation failed: ${error.message}\n`);
  process.exitCode = 1;
});
