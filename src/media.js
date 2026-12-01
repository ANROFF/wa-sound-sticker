import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_WEBP_KB = 495;
const STILL_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.tiff', '.tif']);
const STILL_IMAGE_CODECS = new Set(['png', 'mjpeg', 'bmp', 'tiff']);

const CROP_OFFSETS = {
  center: '(iw-min(iw\\,ih))/2:(ih-min(iw\\,ih))/2',
  top: '(iw-min(iw\\,ih))/2:0',
  bottom: '(iw-min(iw\\,ih))/2:ih-min(iw\\,ih)',
  left: '0:(ih-min(iw\\,ih))/2',
  right: 'iw-min(iw\\,ih):(ih-min(iw\\,ih))/2'
};

function buildVideoProfiles(targetFps) {
  const fps = Math.round(clampNumber(targetFps, 10, 30, 15));
  const fpsMid = Math.min(fps, 15);
  const fpsLow = Math.min(fps, 12);
  return [
    { fps, size: 512, q: 78, denoise: false },
    { fps, size: 512, q: 65, denoise: false },
    { fps, size: 512, q: 50, denoise: false },
    { fps, size: 512, q: 35, denoise: true },
    { fps, size: 512, q: 22, denoise: true },
    { fps, size: 384, q: 26, denoise: true },
    { fps, size: 384, q: 16, denoise: true },
    { fps, size: 320, q: 22, denoise: true },
    { fps, size: 288, q: 16, denoise: true },
    { fps, size: 256, q: 15, denoise: true },
    { fps: fpsMid, size: 288, q: 16, denoise: true },
    { fps: fpsLow, size: 256, q: 12, denoise: true },
    { fps: fpsLow, size: 224, q: 8, denoise: true }
  ];
}

function isWebpAnimated(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(64);
    const bytesRead = fs.readSync(fd, buf, 0, 64, 0);
    fs.closeSync(fd);
    const header = buf.subarray(0, bytesRead);
    return header.includes(Buffer.from('ANIM'));
  } catch {
    return false;
  }
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeCropMode(cropMode) {
  if (!cropMode) return 'contain';
  const normalized = String(cropMode).trim().toLowerCase();
  if (normalized === 'contain' || normalized === 'inteiro' || normalized === 'utuh') return 'contain';
  if (normalized === 'centro' || normalized === 'corte') return 'center';
  if (normalized === 'atas' || normalized === 'cima' || normalized === 'topo') return 'top';
  if (normalized === 'bawah' || normalized === 'baixo') return 'bottom';
  if (normalized === 'kiri' || normalized === 'esquerda') return 'left';
  if (normalized === 'kanan' || normalized === 'direita') return 'right';
  if (Object.hasOwn(CROP_OFFSETS, normalized)) return normalized;
  return 'contain';
}

/**
 * Inspects a media file with ffprobe and classifies video/image/audio capabilities.
 */
export async function probeMedia(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`File media tidak ditemukan: ${filePath}`);
  }

  let data;
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath
    ], { maxBuffer: 4 * 1024 * 1024 });
    data = JSON.parse(stdout || '{}');
  } catch (err) {
    throw new Error(`Gagal membaca metadata media (ffprobe): ${err.message || err}`);
  }

  const streams = Array.isArray(data.streams) ? data.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const ext = path.extname(filePath).toLowerCase();
  const formatDuration = Number(data.format?.duration);
  const streamDuration = Number(videoStream?.duration || audioStream?.duration);
  const durationSec = Number.isFinite(formatDuration) && formatDuration > 0
    ? formatDuration
    : (Number.isFinite(streamDuration) && streamDuration > 0 ? streamDuration : 0);

  const nbFrames = videoStream?.nb_frames ? Number(videoStream.nb_frames) : null;
  const codecName = String(videoStream?.codec_name || '').toLowerCase();

  let isAnimated = false;
  if (videoStream) {
    if (ext === '.webp') {
      isAnimated = isWebpAnimated(filePath);
    } else if (STILL_IMAGE_EXTS.has(ext) || STILL_IMAGE_CODECS.has(codecName)) {
      isAnimated = false;
    } else if (nbFrames !== null && nbFrames > 1) {
      isAnimated = true;
    } else if (durationSec > 0.1 || ext === '.gif' || ext === '.mp4' || ext === '.mov' || ext === '.webm' || ext === '.mkv' || ext === '.avi') {
      isAnimated = true;
    }
  }

  const hasVideo = Boolean(videoStream);
  const isImage = hasVideo && !isAnimated;

  return {
    durationSec,
    hasVideo,
    hasAudio: Boolean(audioStream),
    width: Number(videoStream?.width || 0),
    height: Number(videoStream?.height || 0),
    nbFrames,
    isImage,
    isAnimated
  };
}

/**
 * Builds the FFmpeg -vf filter string for 512x512 WhatsApp stickers.
 */
export function buildScaleFilter(cropMode = 'contain', isVideo = false, fps = 15, size = 512, denoise = false) {
  const mode = normalizeCropMode(cropMode);
  const fpsPrefix = isVideo ? `fps=${fps},` : '';
  const denoisePart = isVideo && denoise ? ',hqdn3d=2:1.5:4:3' : '';

  if (mode === 'contain') {
    const scaled = `${fpsPrefix}scale=${size}:${size}:force_original_aspect_ratio=decrease:flags=lanczos${denoisePart}`;
    const at512 = size < 512
      ? `${scaled},scale=512:512:force_original_aspect_ratio=decrease:flags=bilinear`
      : scaled;
    return `${at512},format=yuva420p,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
  }

  const offset = CROP_OFFSETS[mode] || CROP_OFFSETS.center;
  const pixFmt = isVideo ? 'yuv420p' : 'yuva420p';
  const base = `${fpsPrefix}crop=min(iw\\,ih):min(iw\\,ih):${offset},scale=${size}:${size}:flags=lanczos${denoisePart},format=${pixFmt}`;
  return size < 512 ? `${base},scale=512:512:flags=bilinear` : base;
}

/**
 * Converts a still image, GIF, or video into a 512x512 WebP sticker
 * while preserving the full requested duration and smooth FPS.
 */
export async function convertToStickerWebp(
  inputPath,
  outWebp,
  {
    startSec = 0,
    durationSec = 5,
    cropMode = 'contain',
    isImage = false,
    fps = 15,
    maxKb = DEFAULT_MAX_WEBP_KB
  } = {}
) {
  const safeStart = clampNumber(startSec, 0, 36000, 0);
  const safeDur = clampNumber(durationSec, 1, 15, 5);
  const clampedFps = Math.round(clampNumber(fps, 10, 30, 15));
  const rawMaxKb = Number(maxKb);
  const maxBytes = rawMaxKb === 0
    ? Infinity
    : clampNumber(rawMaxKb, 100, 20480, DEFAULT_MAX_WEBP_KB) * 1024;
  const resolvedMaxKb = maxBytes === Infinity ? 0 : Math.round(maxBytes / 1024);
  const mode = normalizeCropMode(cropMode);

  fs.mkdirSync(path.dirname(outWebp), { recursive: true });

  if (isImage) {
    const vf = buildScaleFilter(mode, false, 15, 512, false);
    await execFileAsync('ffmpeg', [
      '-y', '-i', inputPath,
      '-vf', vf,
      '-vcodec', 'libwebp', '-lossless', '1',
      outWebp
    ], { maxBuffer: 4 * 1024 * 1024 });

    let sizeBytes = fs.statSync(outWebp).size;
    let profileUsed = 'lossless-512';
    if (sizeBytes > maxBytes) {
      await execFileAsync('ffmpeg', [
        '-y', '-i', inputPath,
        '-vf', vf,
        '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '80',
        outWebp
      ], { maxBuffer: 4 * 1024 * 1024 });
      sizeBytes = fs.statSync(outWebp).size;
      profileUsed = 'lossy-q80-512';
    }

    return {
      webpPath: outWebp,
      sizeBytes,
      isAnimated: false,
      effectiveDurationSec: safeDur,
      fpsUsed: 0,
      maxKb: resolvedMaxKb,
      profileUsed,
      overLimit: sizeBytes > maxBytes
    };
  }

  const profiles = buildVideoProfiles(clampedFps);

  async function encodeProfile(profile, targetPath) {
    const vf = buildScaleFilter(mode, true, profile.fps, profile.size, profile.denoise);
    const args = ['-y'];
    if (safeStart > 0) {
      args.push('-ss', String(safeStart));
    }
    args.push(
      '-i', inputPath,
      '-t', String(safeDur),
      '-vf', vf,
      '-vcodec', 'libwebp',
      '-lossless', '0',
      '-compression_level', '6',
      '-q:v', String(profile.q),
      '-loop', '0',
      '-preset', 'default',
      '-an',
      '-fps_mode', 'cfr',
      targetPath
    );

    await execFileAsync('ffmpeg', args, { maxBuffer: 8 * 1024 * 1024 });
    const sizeBytes = fs.statSync(targetPath).size;
    return {
      webpPath: targetPath,
      sizeBytes,
      isAnimated: true,
      effectiveDurationSec: safeDur,
      fpsUsed: profile.fps,
      maxKb: resolvedMaxKb,
      profileUsed: `${profile.size}px-${profile.fps}fps-q${profile.q}-${safeDur}s`,
      overLimit: sizeBytes > maxBytes
    };
  }

  let startIdx = 0;
  if (maxBytes !== Infinity && maxBytes < 1500 * 1024) {
    const budgetRatio = (safeDur * clampedFps) / (maxBytes / (495 * 1024));
    if (budgetRatio > 120) startIdx = 6;
    else if (budgetRatio > 85) startIdx = 4;
    else if (budgetRatio > 55) startIdx = 2;
  }

  let lastResult = await encodeProfile(profiles[startIdx], outWebp);

  if (maxBytes === Infinity) {
    return { ...lastResult, overLimit: false };
  }

  if (lastResult.sizeBytes <= maxBytes) {
    if (startIdx > 0 && lastResult.sizeBytes < maxBytes * 0.55) {
      const sharperIdx = startIdx >= 4 ? 2 : startIdx - 1;
      const tryPath = `${outWebp}.try.webp`;
      try {
        const sharperRes = await encodeProfile(profiles[sharperIdx], tryPath);
        if (sharperRes.sizeBytes <= maxBytes) {
          fs.renameSync(tryPath, outWebp);
          return { ...sharperRes, webpPath: outWebp };
        }
      } finally {
        if (fs.existsSync(tryPath)) fs.unlinkSync(tryPath);
      }
    }
    return lastResult;
  }

  for (let i = startIdx + 1; i < profiles.length; i++) {
    if (lastResult.sizeBytes > maxBytes * 1.4 && i + 1 < profiles.length) {
      i += 1;
    }
    lastResult = await encodeProfile(profiles[i], outWebp);
    if (lastResult.sizeBytes <= maxBytes) {
      return lastResult;
    }
  }

  return lastResult;
}

/**
 * Extracts and encodes an audio track to OGG/Opus (mono, 48 kHz, 64 kbps).
 */
export async function convertToStickerAudio(
  inputPath,
  outOgg,
  { startSec = 0, durationSec = 5 } = {}
) {
  const info = await probeMedia(inputPath);
  if (!info.hasAudio) {
    throw new Error(
      'File tidak memiliki track audio. Gunakan video yang bersuara atau unggah file audio terpisah (MP3/WAV/OGG/M4A).'
    );
  }

  const safeStart = clampNumber(startSec, 0, 36000, 0);
  const safeDur = clampNumber(durationSec, 1, 15, 5);
  fs.mkdirSync(path.dirname(outOgg), { recursive: true });

  const args = ['-y'];
  if (safeStart > 0) {
    args.push('-ss', String(safeStart));
  }
  args.push(
    '-i', inputPath,
    '-vn',
    '-t', String(safeDur),
    '-c:a', 'libopus',
    '-b:a', '64k',
    '-ac', '1',
    '-ar', '48000',
    '-avoid_negative_ts', 'make_zero',
    outOgg
  );

  await execFileAsync('ffmpeg', args, { maxBuffer: 4 * 1024 * 1024 });

  const outInfo = await probeMedia(outOgg);
  const sizeBytes = fs.statSync(outOgg).size;
  const finalDur = Number(Math.max(0.5, outInfo.durationSec || safeDur).toFixed(1));

  return {
    oggPath: outOgg,
    sizeBytes,
    durationSec: finalDur
  };
}

/**
 * Converts a visual input and optional separate audio input into sticker.webp + audio.ogg.
 */
export async function buildSoundStickerAssets({
  visualPath,
  audioPath = null,
  startSec = 0,
  durationSec = 5,
  cropMode = 'contain',
  fps = 15,
  maxKb = DEFAULT_MAX_WEBP_KB,
  outDir
}) {
  if (!outDir) {
    throw new Error('outDir wajib ditentukan.');
  }
  fs.mkdirSync(outDir, { recursive: true });

  const visualInfo = await probeMedia(visualPath);
  if (!visualInfo.hasVideo) {
    throw new Error('File visual tidak mengandung gambar atau video yang valid.');
  }

  const usingSeparateAudio = Boolean(audioPath);
  const audioSourcePath = usingSeparateAudio ? audioPath : visualPath;

  // Validate audio presence early so silent video fails fast before slow WebP encoding
  const audioSourceInfo = usingSeparateAudio ? await probeMedia(audioSourcePath) : visualInfo;
  if (!audioSourceInfo.hasAudio) {
    throw new Error(
      usingSeparateAudio
        ? 'File audio terpisah yang dipilih tidak memiliki stream audio yang valid.'
        : 'Video ini tidak memiliki suara (bisu). Centang opsi audio terpisah dan unggah file MP3/WAV/OGG.'
    );
  }

  const webpPath = path.join(outDir, 'sticker.webp');
  const oggPath = path.join(outDir, 'audio.ogg');

  const requestedDur = clampNumber(durationSec, 1, 15, 5);
  const webpRes = await convertToStickerWebp(visualPath, webpPath, {
    startSec: visualInfo.isImage ? 0 : startSec,
    durationSec: requestedDur,
    cropMode,
    isImage: visualInfo.isImage,
    fps,
    maxKb
  });

  const audioStart = usingSeparateAudio ? 0 : (visualInfo.isImage ? 0 : startSec);
  const audioRes = await convertToStickerAudio(audioSourcePath, oggPath, {
    startSec: audioStart,
    durationSec: requestedDur
  });

  return {
    webpPath: webpRes.webpPath,
    audioPath: audioRes.oggPath,
    webpSizeBytes: webpRes.sizeBytes,
    audioSizeBytes: audioRes.sizeBytes,
    isAnimated: webpRes.isAnimated,
    durationSec: audioRes.durationSec,
    fpsUsed: webpRes.fpsUsed,
    maxKb: webpRes.maxKb,
    profileUsed: webpRes.profileUsed,
    overLimit: webpRes.overLimit
  };
}
