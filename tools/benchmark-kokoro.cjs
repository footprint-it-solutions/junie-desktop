'use strict';

const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { performance } = require('node:perf_hooks');

const SAMPLE = 'Although the office is quiet early in the morning, this small computer can take several seconds to turn a long explanation into speech, so starting with a short natural phrase may make the reply feel quicker while the rest continues in the background without losing its intended pacing and tone.';
const CHUNKS = [
  'Although the office is quiet early in the morning,',
  'this small computer can take several seconds to turn a long explanation into speech,',
  'so starting with a short natural phrase may make the reply feel quicker,',
  'while the rest continues in the background without losing its intended pacing and tone.',
];
const WORDS = 50;
const SPEAKER_ID = 23; // bf_lily
let activePhonemizer = null;

function options(argv) {
  const result = { modelDir: '', module: process.env.SHERPA_ONNX_NODE || 'sherpa-onnx-node', g2p: process.env.JUNIE_G2P_EXE || '', runs: 3 };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--model-dir') result.modelDir = argv[++i] || '';
    else if (arg === '--module') result.module = argv[++i] || result.module;
    else if (arg === '--g2p') result.g2p = argv[++i] || '';
    else if (arg === '--runs') result.runs = Math.max(1, Math.min(10, Number(argv[++i]) || 3));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!result.modelDir) throw new Error('Usage: node tools/benchmark-kokoro.cjs --model-dir <kokoro-model-folder> [--module <sherpa-onnx-node>] [--g2p <junie-g2p.exe>] [--runs 3]');
  return result;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function makePhonemizer(executable) {
  if (!executable) {
    const noOp = async () => null;
    noOp.close = () => {};
    return noOp;
  }
  const child = spawn(executable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = readline.createInterface({ input: child.stdout });
  let id = 0;
  let current = null;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  lines.on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!current || message.id !== current.id) return;
    const pending = current;
    current = null;
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.phonemeCodepoints || []);
  });
  child.once('error', (error) => current?.reject(error));
  child.once('exit', (code) => current?.reject(new Error(`Pronunciation helper exited ${code}: ${stderr}`)));
  const phonemize = (text) => new Promise((resolve, reject) => {
    id += 1;
    current = { id, resolve, reject };
    child.stdin.write(`${JSON.stringify({ id, text, dialect: 'gb' })}\n`, (error) => {
      if (error && current?.id === id) {
        current = null;
        reject(error);
      }
    });
  });
  phonemize.close = () => child.kill();
  return phonemize;
}

async function main() {
  const config = options(process.argv);
  const modelDir = path.resolve(config.modelDir);
  const sherpa = require(config.module);
  const phonemize = activePhonemizer = makePhonemizer(config.g2p);
  const numThreads = Math.max(1, Math.min(4, os.cpus().length - 1));
  const files = {
    model: path.join(modelDir, 'model.onnx'),
    voices: path.join(modelDir, 'voices.bin'),
    tokens: path.join(modelDir, 'tokens.txt'),
    lexicon: `${path.join(modelDir, 'lexicon-gb-en.txt')},${path.join(modelDir, 'lexicon-us-en.txt')}`,
  };
  const tts = await sherpa.OfflineTts.createAsync({
    model: { kokoro: { ...files, lang: 'en-gb' } },
    maxNumSentences: 1,
    numThreads,
    provider: 'cpu',
  });
  const input = async (text) => {
    const phonemeCodepoints = await phonemize(text);
    return {
      text,
      sid: SPEAKER_ID,
      speed: 1,
      enableExternalBuffer: false,
      generationConfig: {
        sid: SPEAKER_ID,
        speed: 1,
        ...(phonemeCodepoints ? { phonemeCodepoints } : {}),
      },
    };
  };

  // Warm the model and pronunciation path before recording timings.
  await tts.generateAsync(await input('Good morning.'));

  const results = { full: [], callback: [], chunked: [] };
  for (let run = 0; run < config.runs; run += 1) {
    let start = performance.now();
    await tts.generateAsync(await input(SAMPLE));
    results.full.push({ totalMs: performance.now() - start });

    start = performance.now();
    let callbacks = 0;
    let callbackSamples = 0;
    let firstChunkMs = null;
    await tts.generateAsync({
      ...await input(SAMPLE),
      onProgress: ({ samples }) => {
        callbacks += 1;
        callbackSamples += samples?.length || 0;
        if (firstChunkMs === null) firstChunkMs = performance.now() - start;
        return 1;
      },
    });
    results.callback.push({ totalMs: performance.now() - start, firstChunkMs, callbacks, callbackSamples });

    start = performance.now();
    let firstGeneratedMs = null;
    for (const chunk of CHUNKS) {
      await tts.generateAsync(await input(chunk));
      if (firstGeneratedMs === null) firstGeneratedMs = performance.now() - start;
    }
    results.chunked.push({ totalMs: performance.now() - start, firstChunkMs: firstGeneratedMs });
  }

  const summarize = (items) => ({
    firstChunkMs: items[0].firstChunkMs === null ? null : Math.round(median(items.map((item) => item.firstChunkMs ?? item.totalMs))),
    totalMs: Math.round(median(items.map((item) => item.totalMs))),
    callbacks: items[0].callbacks === undefined ? undefined : Math.round(median(items.map((item) => item.callbacks))),
    callbackSamples: items[0].callbackSamples === undefined ? undefined : Math.round(median(items.map((item) => item.callbackSamples))),
  });
  const report = {
    machine: { cpu: os.cpus()[0]?.model || 'unknown', logicalCores: os.cpus().length, node: process.version },
    input: { words: WORDS, voice: 'bf_lily', chunks: CHUNKS.length, runs: config.runs, numThreads, phonemizer: config.g2p ? 'Junie helper' : 'sherpa built-in' },
    measurements: {
      fullWait: summarize(results.full),
      nativeProgressCallback: summarize(results.callback),
      phraseChunked: summarize(results.chunked),
    },
    note: 'Times are warm-model synthesis availability, not speaker playback. Native progress callbacks are reported separately; phraseChunked firstChunkMs is when the first phrase is fully generated.',
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  phonemize.close();
  tts.dispose?.();
  process.exitCode = 0;
}

main().catch((error) => {
  activePhonemizer?.close();
  process.stderr.write(`Kokoro benchmark failed: ${error.stack || error}\n`);
  process.exitCode = 1;
});
