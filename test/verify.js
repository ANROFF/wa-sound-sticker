import assert from 'assert/strict';
import { execFile } from 'child_process';
import { createRequire } from 'module';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { proto } from '@whiskeysockets/baileys';
import {
  installAudioStickerEncodeHook,
  registerPendingAudioSticker,
  unregisterPendingAudioSticker
} from '../src/proto-patch.js';
import { buildSoundStickerAssets, probeMedia } from '../src/media.js';
import { parseChannelInput, normalizeTargetDescriptor } from '../src/wa-client.js';
import { createServer } from '../server.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const protobuf = require('protobufjs/minimal');

function readProtobufFields(buf) {
  const fields = [];
  const r = protobuf.Reader.create(buf);
  while (r.pos < r.len) {
    const tag = r.uint32();
    const fieldNo = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 2) {
      fields.push({ fieldNo, wireType, bytes: Buffer.from(r.bytes()) });
    } else {
      r.skipType(wireType);
      fields.push({ fieldNo, wireType, bytes: null });
    }
  }
  return fields;
}

async function testProtobufHook() {
  installAudioStickerEncodeHook(proto);
  installAudioStickerEncodeHook(proto); // Verify idempotency

  const fakeSha = crypto.randomBytes(32);
  const fakeAudioSha = crypto.randomBytes(32);

  const stickerMsg = proto.Message.StickerMessage.create({
    url: 'https://mmg.whatsapp.net/d/f/sticker.enc',
    fileSha256: fakeSha,
    mimetype: 'image/webp',
    width: 512,
    height: 512,
    isAnimated: true
  });

  const audioMsg = proto.Message.AudioMessage.create({
    url: 'https://mmg.whatsapp.net/d/f/audio.enc',
    fileSha256: fakeAudioSha,
    mimetype: 'audio/ogg; codecs=opus',
    seconds: 4,
    ptt: false
  });

  const key = registerPendingAudioSticker(fakeSha, audioMsg);
  let encoded;
  try {
    encoded = Buffer.from(proto.Message.encode({ stickerMessage: stickerMsg }).finish());
  } finally {
    unregisterPendingAudioSticker(key);
  }

  const topFields = readProtobufFields(encoded);
  const tag134 = topFields.find((f) => f.fieldNo === 134 && f.wireType === 2);
  assert.ok(tag134, 'Top-level field 134 must exist');
  assert.equal(
    topFields.some((f) => f.fieldNo === 26),
    false,
    'Top-level field 26 must be removed when wrapped in 134'
  );

  const fpFields = readProtobufFields(tag134.bytes);
  const tag1 = fpFields.find((f) => f.fieldNo === 1 && f.wireType === 2);
  assert.ok(tag1, 'Inside field 134, field 1 must exist');

  const innerFields = readProtobufFields(tag1.bytes);
  const tag26 = innerFields.find((f) => f.fieldNo === 26 && f.wireType === 2);
  assert.ok(tag26, 'Inside field 1, field 26 (StickerMessage) must exist');

  const decodedSticker = proto.Message.StickerMessage.decode(tag26.bytes);
  assert.equal(decodedSticker.width, 512);
  assert.equal(decodedSticker.height, 512);
  assert.equal(decodedSticker.isAnimated, true);

  const stickerSubFields = readProtobufFields(tag26.bytes);
  const nestedAudio = stickerSubFields.find((f) => f.fieldNo === 26 && f.wireType === 2);
  assert.ok(nestedAudio, 'Inside StickerMessage, field 26 (AudioMessage) must exist');

  const decodedAudio = proto.Message.AudioMessage.decode(nestedAudio.bytes);
  assert.equal(decodedAudio.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(decodedAudio.seconds, 4);
  assert.equal(decodedAudio.ptt, false);

  // Normal non-audio message must pass through unchanged
  const plainBuf = proto.Message.encode({ conversation: 'halo lokal' }).finish();
  const decodedPlain = proto.Message.decode(plainBuf);
  assert.equal(decodedPlain.conversation, 'halo lokal');

  console.log('[PASS] 1. Protobuf Sound Sticker wire-format & passthrough');
}

async function generateSyntheticAssets(workDir) {
  const videoWithAudio = path.join(workDir, 'test_av.mp4');
  const silentVideo = path.join(workDir, 'test_silent.mp4');
  const stillPng = path.join(workDir, 'test_img.png');
  const separateWav = path.join(workDir, 'test_audio.wav');

  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=8',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    videoWithAudio
  ]);

  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15:duration=3',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an',
    silentVideo
  ]);

  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'color=c=teal:size=800x600:duration=1',
    '-frames:v', '1',
    stillPng
  ]);

  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=660:duration=3',
    separateWav
  ]);

  return { videoWithAudio, silentVideo, stillPng, separateWav };
}

function inspectWebpAnmf(webpBuf) {
  let pos = 12;
  let frameCount = 0;
  let totalMs = 0;
  while (pos + 8 <= webpBuf.length) {
    const fourcc = webpBuf.subarray(pos, pos + 4).toString('ascii');
    const size = webpBuf.readUInt32LE(pos + 4);
    if (fourcc === 'ANMF' && pos + 8 + 15 <= webpBuf.length) {
      const dur = webpBuf[pos + 8 + 12] | (webpBuf[pos + 8 + 13] << 8) | (webpBuf[pos + 8 + 14] << 16);
      frameCount += 1;
      totalMs += dur;
    }
    pos += 8 + size + (size & 1);
  }
  return { frameCount, totalMs };
}

async function assertWebpAndOpus(webpPath, audioPath, expectAnimated, minDurationSec = 0, maxKb = 2048) {
  const webpBytes = fs.readFileSync(webpPath);
  assert.equal(webpBytes.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(webpBytes.subarray(8, 12).toString('ascii'), 'WEBP');
  if (maxKb > 0) {
    assert.ok(webpBytes.length <= maxKb * 1024, `WebP size ${webpBytes.length} must be <= ${maxKb} KB`);
  }

  const wp = await probeMedia(webpPath);
  assert.equal(wp.width, 512, 'WebP width must be 512');
  assert.equal(wp.height, 512, 'WebP height must be 512');
  assert.equal(wp.isAnimated, expectAnimated, `Expected isAnimated=${expectAnimated}`);

  let anmf = { frameCount: 0, totalMs: 0 };
  if (expectAnimated && minDurationSec > 0) {
    anmf = inspectWebpAnmf(webpBytes);
    assert.ok(
      anmf.totalMs >= (minDurationSec * 1000) - 250,
      `WebP animation duration ${anmf.totalMs}ms must preserve >= ${minDurationSec}s`
    );
  }

  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-print_format', 'json',
    '-show_streams',
    '-show_format',
    audioPath
  ]);
  const audioProbe = JSON.parse(stdout);
  const aStream = audioProbe.streams.find((s) => s.codec_type === 'audio');
  assert.ok(aStream, 'Audio stream must exist in output .ogg');
  assert.equal(aStream.codec_name, 'opus');
  assert.equal(Number(aStream.channels), 1);
  assert.equal(Number(aStream.sample_rate), 48000);
  const actualAudioDur = Number(audioProbe.format.duration);
  assert.ok(actualAudioDur > 0, 'Audio duration must be > 0');
  if (minDurationSec > 0) {
    assert.ok(
      actualAudioDur >= minDurationSec - 0.5,
      `Audio duration ${actualAudioDur}s must preserve >= ${minDurationSec}s`
    );
  }
  return anmf;
}

async function testMediaConversions(workDir, assets) {
  const outHd = path.join(workDir, 'out_hd_2mb');
  const resHd = await buildSoundStickerAssets({
    visualPath: assets.videoWithAudio,
    startSec: 0,
    durationSec: 8,
    cropMode: 'center',
    fps: 20,
    maxKb: 2048,
    outDir: outHd
  });
  assert.equal(resHd.isAnimated, true);
  assert.equal(resHd.overLimit, false);
  assert.equal(resHd.fpsUsed, 20);
  const anmfHd = await assertWebpAndOpus(resHd.webpPath, resHd.audioPath, true, 8, 2048);
  console.log(`[PASS] 2. FFmpeg 8s HD (2MB limit) -> WebP (${(resHd.webpSizeBytes / 1024).toFixed(1)} KB, ${resHd.profileUsed}, ${anmfHd.frameCount}f/${anmfHd.totalMs}ms) + Opus (${resHd.durationSec}s)`);

  const outUnlim = path.join(workDir, 'out_unlim');
  const resUnlim = await buildSoundStickerAssets({
    visualPath: assets.videoWithAudio,
    startSec: 0,
    durationSec: 6,
    cropMode: 'contain',
    fps: 24,
    maxKb: 0,
    outDir: outUnlim
  });
  assert.equal(resUnlim.isAnimated, true);
  assert.equal(resUnlim.overLimit, false);
  assert.equal(resUnlim.fpsUsed, 24);
  assert.equal(resUnlim.maxKb, 0);
  const anmfUnlim = await assertWebpAndOpus(resUnlim.webpPath, resUnlim.audioPath, true, 6, 0);
  console.log(`[PASS] 2b. FFmpeg 6s contain (unlimited) -> WebP (${(resUnlim.webpSizeBytes / 1024).toFixed(1)} KB, ${resUnlim.profileUsed}, ${anmfUnlim.frameCount}f/${anmfUnlim.totalMs}ms) + Opus (${resUnlim.durationSec}s)`);

  const out495 = path.join(workDir, 'out_495');
  const res495 = await buildSoundStickerAssets({
    visualPath: assets.videoWithAudio,
    startSec: 0,
    durationSec: 8,
    cropMode: 'center',
    fps: 15,
    maxKb: 495,
    outDir: out495
  });
  assert.equal(res495.isAnimated, true);
  assert.equal(res495.overLimit, false);
  assert.ok(res495.fpsUsed >= 12);
  const anmf495 = await assertWebpAndOpus(res495.webpPath, res495.audioPath, true, 8, 495);
  console.log(`[PASS] 2c. FFmpeg 8s strict 495KB -> WebP (${(res495.webpSizeBytes / 1024).toFixed(1)} KB, ${res495.profileUsed}, ${anmf495.frameCount}f/${anmf495.totalMs}ms) + Opus (${res495.durationSec}s)`);

  const outImg = path.join(workDir, 'out_img');
  const resImg = await buildSoundStickerAssets({
    visualPath: assets.stillPng,
    audioPath: assets.separateWav,
    durationSec: 3,
    cropMode: 'contain',
    outDir: outImg
  });
  assert.equal(resImg.isAnimated, false);
  await assertWebpAndOpus(resImg.webpPath, resImg.audioPath, false);
  console.log(`[PASS] 3. FFmpeg static PNG + WAV -> WebP (${(resImg.webpSizeBytes / 1024).toFixed(1)} KB) + Opus (${resImg.durationSec}s)`);

  await assert.rejects(
    () => buildSoundStickerAssets({
      visualPath: assets.silentVideo,
      outDir: path.join(workDir, 'out_silent')
    }),
    /tidak memiliki suara/i
  );
  console.log('[PASS] 4. Silent video without separate audio rejected cleanly');
}

async function testCliPreview(workDir, assets) {
  const cliOut = path.join(workDir, 'cli_out');
  const projectRoot = path.resolve('.');
  const { stdout } = await execFileAsync(
    process.execPath,
    ['cli.js', '--input', assets.videoWithAudio, '--crop', 'center', '--duration', '3', '--fps', '15', '--preview-only', '--out', cliOut],
    { cwd: projectRoot }
  );
  assert.ok(stdout.includes('Selesai (--preview-only)'));
  assert.ok(fs.existsSync(path.join(cliOut, 'sticker.webp')));
  assert.ok(fs.existsSync(path.join(cliOut, 'audio.ogg')));
  console.log('[PASS] 5. CLI --preview-only execution');
}

async function testHttpServer(workDir, assets) {
  const app = createServer({
    port: 0,
    authDir: path.join(workDir, 'auth'),
    tmpDir: path.join(workDir, 'server_tmp')
  });
  const { url } = await app.start();
  try {
    const homeRes = await fetch(`${url}/`);
    assert.equal(homeRes.status, 200);
    const homeHtml = await homeRes.text();
    assert.ok(homeHtml.includes('WA Sound Sticker Studio'));
    assert.ok(homeHtml.includes('id="targetType"'));
    assert.ok(homeHtml.includes('id="groupSelect"'));
    assert.ok(homeHtml.includes('id="channelInput"'));

    const statusRes = await fetch(`${url}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.phase, 'disconnected');

    const groupsDisconnected = await fetch(`${url}/api/wa/groups`);
    assert.equal(groupsDisconnected.status, 400);

    const resolveDisconnected = await fetch(`${url}/api/wa/resolve-channel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'https://whatsapp.com/channel/0029VaAbCdEfGhIjKlMnOp' })
    });
    assert.equal(resolveDisconnected.status, 400);

    const form = new FormData();
    const mp4Buf = fs.readFileSync(assets.videoWithAudio);
    form.append('visual', new Blob([mp4Buf], { type: 'video/mp4' }), 'test_av.mp4');
    form.append('startSec', '0');
    form.append('durationSec', '7');
    form.append('cropMode', 'center');
    form.append('fps', '20');
    form.append('maxKb', '2048');

    const convRes = await fetch(`${url}/api/convert`, { method: 'POST', body: form });
    assert.equal(convRes.status, 200);
    const convJson = await convRes.json();
    assert.match(convJson.jobId, /^[a-f0-9]{16}$/);
    assert.equal(convJson.isAnimated, true);
    assert.equal(convJson.fpsUsed, 20);
    assert.equal(convJson.maxKb, 2048);
    assert.ok(convJson.durationSec >= 6.5);
    assert.equal(convJson.overLimit, false);

    const webpRes = await fetch(`${url}${convJson.webpUrl}`);
    assert.equal(webpRes.status, 200);
    assert.equal(webpRes.headers.get('content-type'), 'image/webp');
    const webpData = Buffer.from(await webpRes.arrayBuffer());
    assert.equal(webpData.subarray(0, 4).toString('ascii'), 'RIFF');

    const audioRes = await fetch(`${url}${convJson.audioUrl}`);
    assert.equal(audioRes.status, 200);
    assert.equal(audioRes.headers.get('content-type'), 'audio/ogg');
    const audioData = Buffer.from(await audioRes.arrayBuffer());
    assert.equal(audioData.subarray(0, 4).toString('ascii'), 'OggS');

    const badTraversal1 = await fetch(`${url}/api/preview/..%2F..%2Fpackage.json/sticker.webp`);
    assert.ok(badTraversal1.status === 400 || badTraversal1.status === 404);
    const badTraversal2 = await fetch(`${url}/api/preview/../../package.json`);
    assert.ok(badTraversal2.status === 400 || badTraversal2.status === 404);

    console.log('[PASS] 6. HTTP Server endpoints, multipart convert, preview & security checks');
  } finally {
    await app.close();
  }
}

async function testTargetHelpers() {
  assert.deepEqual(
    parseChannelInput('https://whatsapp.com/channel/0029VaAbCdEfGhIjKlMnOp?utm=1'),
    { type: 'invite', key: '0029VaAbCdEfGhIjKlMnOp' }
  );
  assert.deepEqual(
    parseChannelInput('120363123456789012@newsletter'),
    { type: 'jid', key: '120363123456789012@newsletter' }
  );
  assert.deepEqual(
    parseChannelInput('0029VaAbCdEfGhIjKlMnOp'),
    { type: 'invite', key: '0029VaAbCdEfGhIjKlMnOp' }
  );
  assert.equal(parseChannelInput('invalid'), null);

  const selfJid = '6281234567890@s.whatsapp.net';
  assert.deepEqual(normalizeTargetDescriptor({ selfJid }), { jid: selfJid, targetType: 'self' });
  assert.deepEqual(
    normalizeTargetDescriptor({ targetJid: '120363012345678901@g.us', selfJid }),
    { jid: '120363012345678901@g.us', targetType: 'group' }
  );
  assert.deepEqual(
    normalizeTargetDescriptor({ targetJid: '120363999999999999@newsletter', selfJid }),
    { jid: '120363999999999999@newsletter', targetType: 'channel' }
  );
  assert.deepEqual(
    normalizeTargetDescriptor({ targetPhone: '+62 811-2233-4455', selfJid }),
    { jid: '6281122334455@s.whatsapp.net', targetType: 'contact' }
  );
  assert.throws(() => normalizeTargetDescriptor({ targetPhone: '123', selfJid }));
  console.log('[PASS] 7. Group & Channel target parser helpers');
}

async function run() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sound-sticker-test-'));
  try {
    await testProtobufHook();
    await testTargetHelpers();
    const assets = await generateSyntheticAssets(workDir);
    await testMediaConversions(workDir, assets);
    await testCliPreview(workDir, assets);
    await testHttpServer(workDir, assets);
    console.log('\nALL VERIFICATION CHECKS PASSED.');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('\nVERIFICATION FAILED:', err);
  process.exit(1);
});
