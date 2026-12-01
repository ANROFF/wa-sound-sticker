import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import { buildSoundStickerAssets } from './src/media.js';
import { WhatsAppLocalClient } from './src/wa-client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = Number(process.env.PORT || 3456);
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_JOBS = 10;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

async function readBodyBuffer(req, maxBytes) {
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    const err = new Error(`Ukuran request melebihi batas ${(maxBytes / (1024 * 1024)).toFixed(0)} MB.`);
    err.statusCode = 413;
    throw err;
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error(`Ukuran upload melebihi batas ${(maxBytes / (1024 * 1024)).toFixed(0)} MB.`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const buf = await readBodyBuffer(req, MAX_JSON_BYTES);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    const err = new Error('Body JSON tidak valid.');
    err.statusCode = 400;
    throw err;
  }
}

async function parseMultipartForm(req) {
  const contentType = req.headers['content-type'] || '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    const err = new Error('Content-Type harus multipart/form-data.');
    err.statusCode = 400;
    throw err;
  }
  const buf = await readBodyBuffer(req, MAX_UPLOAD_BYTES);
  const webReq = new Response(Readable.toWeb(Readable.from(buf)), {
    headers: { 'content-type': contentType }
  });
  return webReq.formData();
}

function safeExt(filename, fallback) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : fallback;
}

export function createServer({
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  authDir = path.join(__dirname, 'auth'),
  tmpDir = path.join(__dirname, 'tmp'),
  waClient = null
} = {}) {
  const client = waClient || new WhatsAppLocalClient({ authDir });
  const jobs = new Map();
  const jobOrder = [];
  const sseClients = new Set();
  const indexHtmlPath = path.join(__dirname, 'src', 'public', 'index.html');

  fs.mkdirSync(tmpDir, { recursive: true });

  const unsubscribe = client.onStateChange((state) => {
    const data = `event: state\ndata: ${JSON.stringify(state)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(data);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  function pruneOldJobs() {
    while (jobOrder.length > MAX_JOBS) {
      const oldId = jobOrder.shift();
      const oldJob = jobs.get(oldId);
      jobs.delete(oldId);
      if (oldJob?.jobDir) {
        fs.rmSync(oldJob.jobDir, { recursive: true, force: true });
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${host}`);
      const pathname = urlObj.pathname;
      const method = req.method || 'GET';

      if (method === 'GET' && pathname === '/') {
        const html = fs.readFileSync(indexHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        sendJson(res, 200, client.getState());
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });
        res.write(`event: state\ndata: ${JSON.stringify(client.getState())}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/wa/connect') {
        const state = await client.connect();
        sendJson(res, 200, state);
        return;
      }

      if (method === 'POST' && pathname === '/api/wa/pairing-code') {
        const body = await readJsonBody(req);
        const code = await client.requestPairingCode(body.phone);
        sendJson(res, 200, { ok: true, code });
        return;
      }

      if (method === 'POST' && pathname === '/api/wa/disconnect') {
        const state = await client.disconnect();
        sendJson(res, 200, state);
        return;
      }

      if (method === 'POST' && pathname === '/api/wa/logout') {
        const state = await client.logout();
        sendJson(res, 200, state);
        return;
      }

      if (method === 'GET' && pathname === '/api/wa/groups') {
        try {
          const groups = await client.listGroups();
          sendJson(res, 200, { groups });
        } catch (err) {
          sendJson(res, 400, { error: err.message || 'Gagal memuat daftar grup.' });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/wa/resolve-channel') {
        const body = await readJsonBody(req);
        try {
          const channel = await client.resolveChannel(body.input);
          sendJson(res, 200, { channel });
        } catch (err) {
          sendJson(res, 400, { error: err.message || 'Gagal mengecek saluran.' });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/convert') {
        const form = await parseMultipartForm(req);
        const visualFile = form.get('visual');
        if (!visualFile || typeof visualFile === 'string' || visualFile.size === 0) {
          sendJson(res, 400, { error: 'File video, GIF, atau gambar wajib dipilih.' });
          return;
        }

        const audioFile = form.get('audio');
        const hasSeparateAudio = audioFile && typeof audioFile !== 'string' && audioFile.size > 0;

        const jobId = crypto.randomBytes(8).toString('hex');
        const jobDir = path.join(tmpDir, jobId);
        fs.mkdirSync(jobDir, { recursive: true });

        const visualInPath = path.join(jobDir, `input_visual${safeExt(visualFile.name, '.mp4')}`);
        fs.writeFileSync(visualInPath, Buffer.from(await visualFile.arrayBuffer()));

        let audioInPath = null;
        if (hasSeparateAudio) {
          audioInPath = path.join(jobDir, `input_audio${safeExt(audioFile.name, '.mp3')}`);
          fs.writeFileSync(audioInPath, Buffer.from(await audioFile.arrayBuffer()));
        }

        const startSec = Number(form.get('startSec') ?? 0);
        const durationSec = Number(form.get('durationSec') ?? 5);
        const cropMode = String(form.get('cropMode') ?? 'contain');
        const fps = Number(form.get('fps') ?? 15);
        const maxKbRaw = form.get('maxKb');
        const maxKb = maxKbRaw === null || maxKbRaw === '' ? 495 : Number(maxKbRaw);

        try {
          const result = await buildSoundStickerAssets({
            visualPath: visualInPath,
            audioPath: audioInPath,
            startSec,
            durationSec,
            cropMode,
            fps,
            maxKb,
            outDir: jobDir
          });

          jobs.set(jobId, {
            jobId,
            jobDir,
            ...result,
            createdAt: Date.now()
          });
          jobOrder.push(jobId);
          pruneOldJobs();

          sendJson(res, 200, {
            jobId,
            webpUrl: `/api/preview/${jobId}/sticker.webp`,
            audioUrl: `/api/preview/${jobId}/audio.ogg`,
            webpSizeBytes: result.webpSizeBytes,
            audioSizeBytes: result.audioSizeBytes,
            isAnimated: result.isAnimated,
            durationSec: result.durationSec,
            fpsUsed: result.fpsUsed,
            maxKb: result.maxKb,
            profileUsed: result.profileUsed,
            overLimit: result.overLimit
          });
        } catch (err) {
          fs.rmSync(jobDir, { recursive: true, force: true });
          sendJson(res, 400, { error: err.message || 'Gagal mengonversi media.' });
        }
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/preview/')) {
        const parts = pathname.slice('/api/preview/'.length).split('/');
        if (parts.length !== 2) {
          sendText(res, 404, 'Not found');
          return;
        }
        const [jobId, filename] = parts;
        if (!/^[a-f0-9]{16}$/.test(jobId) || (filename !== 'sticker.webp' && filename !== 'audio.ogg')) {
          sendText(res, 400, 'Invalid preview request');
          return;
        }
        const job = jobs.get(jobId);
        if (!job) {
          sendText(res, 404, 'Preview job tidak ditemukan atau sudah kedaluwarsa');
          return;
        }
        const filePath = filename === 'sticker.webp' ? job.webpPath : job.audioPath;
        if (!fs.existsSync(filePath)) {
          sendText(res, 404, 'File tidak ditemukan');
          return;
        }
        const mime = filename === 'sticker.webp' ? 'image/webp' : 'audio/ogg';
        const data = fs.readFileSync(filePath);
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': data.length,
          'Cache-Control': 'no-store'
        });
        res.end(data);
        return;
      }

      if (method === 'POST' && pathname === '/api/send') {
        const body = await readJsonBody(req);
        const jobId = String(body.jobId || '');
        if (!/^[a-f0-9]{16}$/.test(jobId) || !jobs.has(jobId)) {
          sendJson(res, 404, { error: 'Preview stiker tidak ditemukan. Buat preview terlebih dahulu.' });
          return;
        }
        const job = jobs.get(jobId);
        const result = await client.sendSoundSticker({
          webpPath: job.webpPath,
          oggPath: job.audioPath,
          isAnimated: job.isAnimated,
          durationSec: job.durationSec,
          targetPhone: body.targetPhone ? String(body.targetPhone) : '',
          targetJid: body.targetJid ? String(body.targetJid) : '',
          targetLabel: body.targetLabel ? String(body.targetLabel) : ''
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      sendText(res, 404, 'Not found');
    } catch (err) {
      const status = err.statusCode || 500;
      sendJson(res, status, { error: err.message || 'Terjadi kesalahan internal server.' });
    }
  });

  async function start() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    return {
      host,
      port: typeof addr === 'object' && addr ? addr.port : port,
      url: `http://${host}:${typeof addr === 'object' && addr ? addr.port : port}`
    };
  }

  async function close() {
    unsubscribe();
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // Ignore
      }
    }
    sseClients.clear();
    await client.disconnect();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, client, start, close };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const app = createServer();
  app.start()
    .then(({ url }) => {
      console.log(`WA Sound Sticker Studio berjalan di ${url}`);
      console.log('Mode: Self-Tool Lokal (bukan bot auto-reply). Tekan Ctrl+C untuk berhenti.');
    })
    .catch((err) => {
      console.error('Gagal menjalankan server:', err);
      process.exit(1);
    });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
