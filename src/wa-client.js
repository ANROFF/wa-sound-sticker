import dns from 'dns';
dns.setDefaultResultOrder('ipv4first');

import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  prepareWAMessageMedia,
  proto,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import pino from 'pino';
import QRCode from 'qrcode';
import {
  installAudioStickerEncodeHook,
  registerPendingAudioSticker,
  unregisterPendingAudioSticker
} from './proto-patch.js';

installAudioStickerEncodeHook(proto);

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 3000;
const RESTART_DELAY_MS = 1000;

export function parseChannelInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d+@newsletter$/i.test(s)) {
    return { type: 'jid', key: s.toLowerCase() };
  }
  const urlMatch = s.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]{10,64})/i);
  if (urlMatch) {
    return { type: 'invite', key: urlMatch[1] };
  }
  if (/^[A-Za-z0-9_-]{15,64}$/.test(s)) {
    return { type: 'invite', key: s };
  }
  return null;
}

export function normalizeTargetDescriptor({ targetJid = '', targetPhone = '', selfJid = '' } = {}) {
  const explicitJid = String(targetJid || '').trim();
  if (explicitJid) {
    if (explicitJid.endsWith('@g.us')) return { jid: explicitJid, targetType: 'group' };
    if (explicitJid.endsWith('@newsletter')) return { jid: explicitJid, targetType: 'channel' };
    if (explicitJid.endsWith('@s.whatsapp.net') || explicitJid.endsWith('@lid')) {
      return {
        jid: explicitJid,
        targetType: selfJid && explicitJid === selfJid ? 'self' : 'contact'
      };
    }
    throw new Error('Format JID tujuan tidak valid.');
  }

  const rawTarget = String(targetPhone || '').trim();
  if (!rawTarget) {
    if (!selfJid) throw new Error('JID diri sendiri belum tersedia.');
    return { jid: selfJid, targetType: 'self' };
  }
  if (rawTarget.endsWith('@g.us')) return { jid: rawTarget, targetType: 'group' };
  if (rawTarget.endsWith('@newsletter')) return { jid: rawTarget, targetType: 'channel' };

  const digits = rawTarget.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) {
    throw new Error('Nomor tujuan tidak valid. Kosongkan untuk Message Yourself, atau pakai format 628... / JID Grup / link Saluran.');
  }
  const jid = `${digits}@s.whatsapp.net`;
  return {
    jid,
    targetType: selfJid && jid === selfJid ? 'self' : 'contact'
  };
}

export class WhatsAppLocalClient {
  constructor({ authDir = path.resolve('./auth') } = {}) {
    this.authDir = authDir;
    this.sock = null;
    this.authState = null;
    this.phase = 'disconnected'; // 'disconnected' | 'connecting' | 'qr' | 'connected'
    this.qrText = '';
    this.qrDataUrl = '';
    this.user = null;
    this.lastError = '';
    this.history = [];
    this.listeners = new Set();
    this.manualDisconnect = false;
    this.retryCount = 0;
    this.reconnectTimer = null;
    this.connectingPromise = null;
  }

  getState() {
    return {
      phase: this.phase,
      qrText: this.qrText,
      qrDataUrl: this.qrDataUrl,
      user: this.user,
      lastError: this.lastError,
      history: this.history.slice(0, 20)
    };
  }

  onStateChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _emit() {
    const snapshot = this.getState();
    for (const fn of this.listeners) {
      try {
        fn(snapshot);
      } catch {
        // Ignore listener errors
      }
    }
  }

  _clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _clearAuthDir() {
    try {
      if (fs.existsSync(this.authDir)) {
        fs.rmSync(this.authDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup error
    }
  }

  async connect() {
    if (this.phase === 'connected' && this.sock) {
      return this.getState();
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = this._startSocket().finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  async _startSocket() {
    this._clearReconnectTimer();
    this.manualDisconnect = false;
    this.lastError = '';
    this.qrText = '';
    this.qrDataUrl = '';
    this.phase = 'connecting';
    this._emit();

    // Close any stale socket before opening a new one
    if (this.sock) {
      try {
        await this.sock.end(undefined);
      } catch {
        // Ignore close errors
      }
      this.sock = null;
    }

    fs.mkdirSync(this.authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    this.authState = state;

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      version = undefined;
    }

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: 'error' }),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      shouldIgnoreJid: (jid) =>
        jid === 'status@broadcast' || jid.endsWith('@broadcast')
    });

    this.sock = sock;

    // Quiet Linked Device: ONLY creds.update and connection.update (NO messages.upsert auto-reply bot)
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      if (this.sock !== sock) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.qrText = qr;
        try {
          this.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
        } catch {
          this.qrDataUrl = '';
        }
        this.phase = 'qr';
        this.lastError = '';
        this._emit();
      }

      if (connection === 'open') {
        this.retryCount = 0;
        this.qrText = '';
        this.qrDataUrl = '';
        this.lastError = '';
        const selfJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
        this.user = {
          id: sock.user?.id || '',
          selfJid,
          name: sock.user?.name || ''
        };
        this.phase = 'connected';
        this._emit();
        sock.sendPresenceUpdate('unavailable').catch(() => {});
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errMsg = lastDisconnect?.error?.message || '';
        this.sock = null;
        this.qrText = '';
        this.qrDataUrl = '';

        if (this.manualDisconnect) {
          this.phase = 'disconnected';
          this._emit();
          return;
        }

        if (statusCode === DisconnectReason.loggedOut) {
          this._clearAuthDir();
          this.user = null;
          this.phase = 'disconnected';
          this.lastError = 'Sesi WhatsApp telah keluar (logged out). Hubungkan ulang untuk scan QR.';
          this._emit();
          return;
        }

        if (statusCode === DisconnectReason.connectionReplaced) {
          this.user = null;
          this.phase = 'disconnected';
          this.lastError = 'Koneksi digantikan oleh sesi lain (440 connectionReplaced).';
          this._emit();
          return;
        }

        if (statusCode === DisconnectReason.restartRequired) {
          this.phase = 'connecting';
          this.lastError = '';
          this._emit();
          this.reconnectTimer = setTimeout(() => {
            this.connect().catch((e) => {
              this.phase = 'disconnected';
              this.lastError = e.message || String(e);
              this._emit();
            });
          }, RESTART_DELAY_MS);
          return;
        }

        if (this.retryCount < MAX_RETRIES) {
          this.retryCount += 1;
          this.phase = 'connecting';
          this.lastError = `Koneksi terputus (${statusCode || 'unknown'}). Mencoba ulang (${this.retryCount}/${MAX_RETRIES})...`;
          this._emit();
          this.reconnectTimer = setTimeout(() => {
            this.connect().catch((e) => {
              this.phase = 'disconnected';
              this.lastError = e.message || String(e);
              this._emit();
            });
          }, RETRY_DELAY_MS);
          return;
        }

        this.phase = 'disconnected';
        this.lastError = errMsg
          ? `Koneksi terputus (${statusCode || 'unknown'}): ${errMsg}`
          : 'Koneksi WhatsApp terputus.';
        this._emit();
      }
    });

    return this.getState();
  }

  async disconnect() {
    this._clearReconnectTimer();
    this.manualDisconnect = true;
    this.qrText = '';
    this.qrDataUrl = '';
    if (this.sock) {
      try {
        await this.sock.end(undefined);
      } catch {
        // Ignore
      }
      this.sock = null;
    }
    this.phase = 'disconnected';
    this._emit();
    return this.getState();
  }

  async logout() {
    this._clearReconnectTimer();
    this.manualDisconnect = true;
    this.qrText = '';
    this.qrDataUrl = '';
    if (this.sock) {
      try {
        if (this.phase === 'connected') {
          await this.sock.logout('Logout dari WA Sound Sticker Studio');
        } else {
          await this.sock.end(undefined);
        }
      } catch {
        try {
          await this.sock.end(undefined);
        } catch {
          // Ignore
        }
      }
      this.sock = null;
    }
    this._clearAuthDir();
    this.user = null;
    this.lastError = '';
    this.phase = 'disconnected';
    this._emit();
    return this.getState();
  }

  async requestPairingCode(phoneNumber) {
    const digits = String(phoneNumber || '').replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) {
      throw new Error('Nomor HP tidak valid. Gunakan format internasional tanpa +, misal: 6281234567890');
    }

    if (this.phase === 'connected') {
      throw new Error('WhatsApp sudah terhubung. Logout terlebih dahulu jika ingin menautkan ulang.');
    }

    if (!this.sock) {
      await this.connect();
    }

    // Wait briefly until socket/authState initializes
    for (let i = 0; i < 20 && (!this.sock || !this.authState); i++) {
      await new Promise((r) => setTimeout(r, 200));
    }

    if (!this.sock) {
      throw new Error('Socket WhatsApp belum siap.');
    }
    if (this.authState?.creds?.registered) {
      throw new Error('Sesi sudah terdaftar. Klik Logout & Unlink jika ingin pairing ulang.');
    }

    const rawCode = await this.sock.requestPairingCode(digits);
    const formatted = rawCode.length === 8
      ? `${rawCode.slice(0, 4)}-${rawCode.slice(4)}`
      : rawCode;
    return formatted;
  }

  async listGroups() {
    if (!this.sock || this.phase !== 'connected') {
      throw new Error('WhatsApp belum terhubung. Silakan hubungkan perangkat terlebih dahulu.');
    }
    const raw = await this.sock.groupFetchAllParticipating();
    return Object.values(raw || {})
      .map((g) => ({
        jid: g.id,
        name: g.subject || g.id,
        participantsCount: Array.isArray(g.participants) ? g.participants.length : 0,
        announce: Boolean(g.announce)
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'id'));
  }

  async resolveChannel(rawInput) {
    if (!this.sock || this.phase !== 'connected') {
      throw new Error('WhatsApp belum terhubung. Silakan hubungkan perangkat terlebih dahulu.');
    }
    const parsed = parseChannelInput(rawInput);
    if (!parsed) {
      throw new Error('Link atau ID Saluran tidak valid. Contoh: https://whatsapp.com/channel/0029Va... atau 120363...@newsletter');
    }
    let meta = await this.sock.newsletterMetadata(parsed.type, parsed.key);
    if (!meta?.id) {
      throw new Error('Saluran tidak ditemukan atau tidak dapat diakses.');
    }
    if (parsed.type === 'invite' && !meta.viewer_metadata?.role) {
      try {
        const byJid = await this.sock.newsletterMetadata('jid', meta.id);
        if (byJid?.id) {
          meta = {
            ...meta,
            ...byJid,
            viewer_metadata: byJid.viewer_metadata || meta.viewer_metadata,
            thread_metadata: byJid.thread_metadata || meta.thread_metadata
          };
        }
      } catch {
        // Ignore secondary JID lookup errors
      }
    }
    const name = meta.thread_metadata?.name?.text || meta.name || meta.id;
    const subscribers = Number(meta.thread_metadata?.subscribers_count ?? meta.subscribers ?? 0);
    const role = meta.viewer_metadata?.role || 'UNKNOWN';
    const invite = meta.thread_metadata?.invite || '';
    const isDeniedRole = role === 'SUBSCRIBER' || role === 'GUEST';
    return {
      jid: meta.id,
      name,
      role,
      subscribers,
      invite,
      canPost: !isDeniedRole
    };
  }

  async sendSoundSticker({
    webpPath,
    oggPath,
    isAnimated,
    durationSec,
    targetPhone = '',
    targetJid = '',
    targetLabel = ''
  }) {
    if (!this.sock || this.phase !== 'connected' || !this.sock.user?.id) {
      throw new Error('WhatsApp belum terhubung. Silakan hubungkan perangkat terlebih dahulu.');
    }

    const selfJid = jidNormalizedUser(this.sock.user.id);
    let resolved;
    let resolvedLabel = String(targetLabel || '').trim();

    if (!targetJid && /whatsapp\.com\/channel\//i.test(String(targetPhone || ''))) {
      const ch = await this.resolveChannel(targetPhone);
      if (ch.role === 'SUBSCRIBER' || ch.role === 'GUEST') {
        throw new Error(`Akun kamu berstatus ${ch.role} di saluran "${ch.name}" — hanya OWNER atau ADMIN yang bisa mengirim ke Saluran.`);
      }
      resolved = { jid: ch.jid, targetType: 'channel' };
      if (!resolvedLabel) resolvedLabel = ch.name;
    } else {
      resolved = normalizeTargetDescriptor({ targetJid, targetPhone, selfJid });
    }

    const finalJid = resolved.jid;
    const isNewsletter = finalJid.endsWith('@newsletter');
    const uploadOpts = isNewsletter
      ? { upload: this.sock.waUploadToServer, jid: finalJid }
      : { upload: this.sock.waUploadToServer };

    const stickerMedia = await prepareWAMessageMedia(
      { sticker: { url: webpPath } },
      uploadOpts
    );

    const audioMedia = await prepareWAMessageMedia(
      { audio: { url: oggPath }, mimetype: 'audio/ogg; codecs=opus', ptt: false },
      uploadOpts
    );

    stickerMedia.stickerMessage.width = 512;
    stickerMedia.stickerMessage.height = 512;
    stickerMedia.stickerMessage.isAnimated = Boolean(isAnimated);
    stickerMedia.stickerMessage.stickerSentTs = Date.now();
    stickerMedia.stickerMessage.isAvatar = false;
    stickerMedia.stickerMessage.isAiSticker = false;
    stickerMedia.stickerMessage.isLottie = false;

    if (!audioMedia.audioMessage.seconds) {
      audioMedia.audioMessage.seconds = Math.max(1, Math.round(durationSec || 5));
    }

    const key = registerPendingAudioSticker(
      stickerMedia.stickerMessage.fileSha256,
      audioMedia.audioMessage
    );

    const messageId = '3EB0' + crypto.randomBytes(9).toString('hex').toUpperCase();
    const relayOpts = isNewsletter
      ? { messageId, additionalAttributes: { mediatype: 'sticker' } }
      : { messageId };

    try {
      await this.sock.relayMessage(
        finalJid,
        { stickerMessage: stickerMedia.stickerMessage },
        relayOpts
      );
    } finally {
      unregisterPendingAudioSticker(key);
    }

    this.sock.sendPresenceUpdate('unavailable').catch(() => {});

    const record = {
      messageId,
      targetJid: finalJid,
      targetType: resolved.targetType,
      targetLabel: resolvedLabel,
      isSelf: finalJid === selfJid,
      isAnimated: Boolean(isAnimated),
      durationSec: audioMedia.audioMessage.seconds,
      sentAt: new Date().toISOString()
    };
    this.history.unshift(record);
    if (this.history.length > 20) this.history.length = 20;
    this._emit();

    return record;
  }
}
