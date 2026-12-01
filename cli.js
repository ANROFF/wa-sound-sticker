import fs from 'fs';
import path from 'path';
import { parseArgs } from 'util';
import QRCode from 'qrcode';
import { buildSoundStickerAssets } from './src/media.js';
import { WhatsAppLocalClient } from './src/wa-client.js';

function printHelp() {
  console.log(`
WA Sound Sticker CLI (Self-Tool Lokal, Non-Bot)

Penggunaan:
  node cli.js --input <video/gambar> [opsi]

Opsi:
  -i, --input <file>       Path file video, GIF, atau gambar (wajib)
      --video <file>       Alias untuk --input
  -a, --audio <file>       Path file audio terpisah (MP3/WAV/OGG/M4A)
  -s, --start <detik>      Mulai potong dari detik ke- (default: 0)
  -d, --duration <detik>   Durasi maksimal 1-15 detik (default: 5)
  -c, --crop <mode>        contain | center | top | bottom | left | right (default: contain)
  -f, --fps <angka>        Target FPS 10-30 (default: 15)
  -m, --max-kb <kb>        Batas WebP dalam KB, 0 = tanpa batas (default: 495)
  -t, --to <tujuan>        Nomor 628..., JID Grup (@g.us), JID Saluran (@newsletter), atau URL Saluran
  -l, --list-groups        Tampilkan daftar Grup WhatsApp yang diikuti lalu keluar
  -p, --preview-only       Hanya konversi WebP + OGG lokal tanpa kirim ke WhatsApp
  -o, --out <folder>       Folder output untuk --preview-only (default: ./preview-out)
  -h, --help               Tampilkan bantuan ini

Contoh:
  node cli.js -i klip.mp4 --crop center --duration 8 --fps 15
  node cli.js --list-groups
  node cli.js -i klip.mp4 --to 120363012345678901@g.us
  node cli.js -i klip.mp4 --to https://whatsapp.com/channel/0029Va...
  node cli.js -i foto.png -a suara.mp3 --preview-only
`);
}

async function connectCliClient() {
  const client = new WhatsAppLocalClient();
  let lastPrintedQr = '';

  const connectedPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Timeout menunggu koneksi/scan QR WhatsApp (120 detik).'));
    }, 120_000);

    const unsub = client.onStateChange(async (state) => {
      if (state.phase === 'qr' && state.qrText && state.qrText !== lastPrintedQr) {
        lastPrintedQr = state.qrText;
        console.log('\nScan QR Code berikut lewat WhatsApp HP -> Perangkat Tertaut:');
        console.log(await QRCode.toString(state.qrText, { type: 'terminal', small: true }));
      }
      if (state.phase === 'connected') {
        clearTimeout(timer);
        unsub();
        resolve(state);
      }
      if (state.phase === 'disconnected' && state.lastError && !state.lastError.includes('Mencoba ulang')) {
        clearTimeout(timer);
        unsub();
        reject(new Error(state.lastError));
      }
    });
  });

  await client.connect();
  const state = await connectedPromise;
  return { client, state };
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: 'string', short: 'i' },
      video: { type: 'string' },
      audio: { type: 'string', short: 'a' },
      start: { type: 'string', short: 's', default: '0' },
      duration: { type: 'string', short: 'd', default: '5' },
      crop: { type: 'string', short: 'c', default: 'contain' },
      fps: { type: 'string', short: 'f', default: '15' },
      'max-kb': { type: 'string', short: 'm', default: '495' },
      to: { type: 'string', short: 't', default: '' },
      'list-groups': { type: 'boolean', short: 'l', default: false },
      'preview-only': { type: 'boolean', short: 'p', default: false },
      out: { type: 'string', short: 'o', default: './preview-out' },
      help: { type: 'boolean', short: 'h', default: false }
    },
    allowPositionals: false
  });

  if (values.help) {
    printHelp();
    return;
  }

  if (values['list-groups']) {
    const { client, state } = await connectCliClient();
    try {
      console.log(`Terhubung sebagai: ${state.user?.name || state.user?.selfJid}`);
      const groups = await client.listGroups();
      console.log(`\nDitemukan ${groups.length} grup:`);
      for (const g of groups) {
        console.log(`- ${g.name} | ${g.jid} (${g.participantsCount} anggota)`);
      }
    } finally {
      await client.disconnect();
    }
    return;
  }

  const inputFile = values.input || values.video;
  if (!inputFile) {
    printHelp();
    console.error('Error: --input <file> wajib diisi.');
    process.exit(1);
  }

  const visualPath = path.resolve(inputFile);
  const audioPath = values.audio ? path.resolve(values.audio) : null;
  const previewOnly = Boolean(values['preview-only']);
  const outDir = previewOnly
    ? path.resolve(values.out)
    : path.resolve('./tmp', `cli-${Date.now()}`);

  console.log('Mengonversi media dengan FFmpeg...');
  const assets = await buildSoundStickerAssets({
    visualPath,
    audioPath,
    startSec: Number(values.start),
    durationSec: Number(values.duration),
    cropMode: values.crop,
    fps: Number(values.fps),
    maxKb: Number(values['max-kb']),
    outDir
  });

  console.log(`WebP   : ${assets.webpPath} (${(assets.webpSizeBytes / 1024).toFixed(1)} KB, ${assets.isAnimated ? `Animasi ${assets.fpsUsed}fps` : 'Statis'}, ${assets.profileUsed})`);
  console.log(`Audio  : ${assets.audioPath} (${(assets.audioSizeBytes / 1024).toFixed(1)} KB, ${assets.durationSec}s)`);

  if (previewOnly) {
    console.log('Selesai (--preview-only). Tidak terhubung ke WhatsApp.');
    return;
  }

  const { client, state } = await connectCliClient();
  try {
    console.log(`Terhubung sebagai: ${state.user?.name || state.user?.selfJid}`);

    const sent = await client.sendSoundSticker({
      webpPath: assets.webpPath,
      oggPath: assets.audioPath,
      isAnimated: assets.isAnimated,
      durationSec: assets.durationSec,
      targetPhone: values.to
    });

    console.log(`Terkirim ke ${sent.isSelf ? 'Message Yourself' : sent.targetJid} | ID: ${sent.messageId}`);
    console.log('Buka WhatsApp HP untuk mendengar suara stiker.');
    await new Promise((r) => setTimeout(r, 2000));
  } finally {
    await client.disconnect();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Gagal:', err.message || err);
  process.exit(1);
});
