import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const protobuf = require('protobufjs/minimal');

const HOOK_INSTALLED = Symbol('waSoundStickerEncodeHook');
const pendingAudioStickers = new Map();

function normalizeShaKey(fileSha256) {
  if (!fileSha256) return null;
  if (typeof fileSha256 === 'string') return fileSha256;
  return Buffer.from(fileSha256).toString('base64');
}

/**
 * Registers an AudioMessage payload to be embedded inside a StickerMessage
 * matching the given fileSha256 during the next proto.Message.encode call.
 */
export function registerPendingAudioSticker(fileSha256, audioMessage) {
  const key = normalizeShaKey(fileSha256);
  if (!key) {
    throw new Error('Sticker fileSha256 tidak valid untuk mendaftarkan audio sticker.');
  }
  pendingAudioStickers.set(key, audioMessage);
  return key;
}

/**
 * Removes a previously registered pending audio sticker entry.
 */
export function unregisterPendingAudioSticker(key) {
  if (!key) return;
  pendingAudioStickers.delete(key);
}

/**
 * Installs an idempotent encode hook on Baileys proto.Message.encode so that
 * registered sticker messages are wrapped as WhatsApp Sound Stickers:
 * proto.Message -> tag 134 (FutureProofMessage) -> tag 1 (inner Message) ->
 * tag 26 (StickerMessage bytes + tag 26 AudioMessage bytes).
 */
export function installAudioStickerEncodeHook(proto) {
  if (!proto?.Message?.encode) {
    throw new Error('proto.Message.encode tidak ditemukan pada modul Baileys.');
  }
  if (proto.Message.encode[HOOK_INSTALLED]) {
    return;
  }

  const origEncode = proto.Message.encode.bind(proto.Message);

  const hookedEncode = function (message, writer) {
    const key = normalizeShaKey(message?.stickerMessage?.fileSha256);
    if (key && pendingAudioStickers.has(key)) {
      const audioMsg = pendingAudioStickers.get(key);
      const w = writer || protobuf.Writer.create();

      const stickerBuf = proto.Message.StickerMessage.encode(message.stickerMessage).finish();
      const audioBuf = proto.Message.AudioMessage.encode(audioMsg).finish();

      const stickerWithAudio = Buffer.concat([
        stickerBuf,
        protobuf.Writer.create().uint32((26 << 3) | 2).bytes(audioBuf).finish()
      ]);

      const innerMessage = protobuf.Writer.create()
        .uint32((26 << 3) | 2)
        .bytes(stickerWithAudio)
        .finish();

      const futureProof = protobuf.Writer.create()
        .uint32((1 << 3) | 2)
        .bytes(innerMessage)
        .finish();

      w.uint32((134 << 3) | 2).bytes(futureProof);

      const rest = { ...message };
      delete rest.stickerMessage;
      origEncode(rest, w);

      return w;
    }

    return origEncode(message, writer);
  };

  hookedEncode[HOOK_INSTALLED] = true;
  proto.Message.encode = hookedEncode;
}
