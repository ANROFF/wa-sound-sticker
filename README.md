# WA Sound Sticker Studio (Lokal & Non-Bot)

Alat lokal di laptop (Web Studio `localhost` + CLI) untuk membuat dan mengirim **Stiker Video Bersuara (Sound Sticker)** langsung dari akun WhatsApp kamu sendiri ke **Message Yourself**, **Grup (`@g.us`)**, **Saluran/Channel (`@newsletter`)**, atau kontak lain — **tanpa bot auto-reply** dan **tanpa server pihak ketiga**.

## Prasyarat

- **Node.js** `>= 20` (disarankan LTS / v22+)
- **FFmpeg** dan **FFprobe** terpasang di `PATH` (dengan dukungan `libwebp` dan `libopus`)

## Instalasi

```bash
git clone https://github.com/ANROFF/wa-sound-sticker
cd wa-sound-sticker
npm install
```

## Cara Kerja

1. **FFmpeg lokal** mengonversi file video/GIF/gambar menjadi **Animated/Static WebP** (`512x512`) dan audio **OGG/Opus** (mono, 48 kHz).
2. Saat mengirim lewat sesi **Perangkat Tertaut (*Linked Device*)**, hook Protobuf (`src/proto-patch.js`) membungkus `StickerMessage` + `AudioMessage` sesuai struktur protokol WhatsApp Sound Sticker (`tag 134 -> 1 -> 26 -> [StickerMessage + 26: AudioMessage]`).
3. Untuk **Saluran/Channel (`@newsletter`)**, media diunggah dalam mode plaintext saluran dengan atribut `mediatype="sticker"`.
4. Aplikasi **tidak memasang listener `messages.upsert`**, jadi tidak pernah membaca atau membalas pesan siapa pun.

## Menjalankan Web Studio (Rekomendasi)

Klik dua kali `start-studio.bat` (Windows) atau jalankan di terminal:

```bash
node server.js
```

Lalu buka `http://127.0.0.1:3456` di browser.

### Langkah Pemakaian:
1. Klik **Hubungkan**, lalu scan **QR Code** (atau pakai **Kode Pairing** dengan format `628...`) lewat WhatsApp HP → *Perangkat Tertaut*.
2. Pilih file video/GIF/gambar (pakai suara asli video atau unggah audio MP3/WAV/OGG terpisah), atur detik awal, durasi (`1–15` detik), mode crop, **Target FPS** (`12–30`), dan **Batas Ukuran WebP**.
   > **Tips ukuran:** Gunakan batas default **`495 KB`** + **`15 FPS`** agar stiker animasi dijamin bergerak mulus di WhatsApp HP (file WebP > 500 KB–1 MB berisiko membeku di frame pertama pada decoder WhatsApp HP).
3. Klik **Konversi & Buat Preview** untuk mengecek visual & audionya secara lokal sebelum dikirim.
4. Pilih **Tujuan Pengiriman**:
   - **Message Yourself** (default, paling aman — cek di WhatsApp HP lalu *Tambah ke Favorit*)
   - **Grup WhatsApp** (pilih dari daftar atau tempel JID `...@g.us`)
   - **Saluran / Channel WhatsApp** (khusus Admin/Pemilik saluran, tempel link saluran atau JID `...@newsletter`)
   - **Nomor Pribadi Lain** (`628...`)
5. Klik **Kirim Stiker Bersuara**, lalu cek hasilnya di **WhatsApp HP (Android/iOS)** (WhatsApp Web/Desktop saat ini belum memutar suara pada stiker).

## Mode CLI

```bash
# Preview lokal saja (tanpa login WhatsApp)
node cli.js --input klip.mp4 --crop center --duration 8 --fps 15 --preview-only

# Konversi lalu kirim ke Message Yourself
node cli.js --input klip.mp4 --crop center --duration 8 --fps 15

# Lihat daftar grup WhatsApp beserta JID-nya
node cli.js --list-groups

# Kirim langsung ke Grup atau Saluran
node cli.js --input klip.mp4 --to 120363012345678901@g.us
node cli.js --input klip.mp4 --to https://whatsapp.com/channel/0029Va...

# Gambar statis + audio terpisah
node cli.js --input gambar.png --audio suara.mp3 --duration 4
```

## Keamanan & Privasi

- Folder `auth/` (kunci sesi WhatsApp pribadi), `tmp/` (file unggahan & preview), `preview-out/`, `.env`, dan file media (`*.mp4`, `*.webp`, `*.ogg`, dll.) sudah diblokir di `.gitignore`. **Jangan pernah membagikan atau meng-commit isi folder `auth/`.**
- Server web hanya mengikat alamat lokal `127.0.0.1` (tidak terekspos ke jaringan luar).
- **Risiko ToS:** Pustaka `@whiskeysockets/baileys` menggunakan protokol WhatsApp Web tidak resmi. Alat ini dibuat pasif (tanpa auto-reply / spam), namun tetap gunakan secara wajar dan klik **Logout & Unlink** bila sudah selesai.
