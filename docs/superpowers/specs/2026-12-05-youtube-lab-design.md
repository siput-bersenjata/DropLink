# Design Spec: YouTube Lab Downloader (`/youtube`)

**Date:** 2026-12-05
**Status:** Approved
**Hosting Target:** 100% Vercel Serverless (Next.js App Router)

## 1. Overview
Menambahkan halaman terpisah `/youtube` pada aplikasi DropLink untuk keperluan Lab pribadi, di mana pengguna dapat menempelkan tautan YouTube, melihat pratinjau metadata video, memilih format **Video** (berbagai resolusi) atau **Audio Saja**, dan mengunduhnya langsung ke perangkat.

## 2. Architecture (100% Vercel Serverless)
- **URL Validator & Parser (`src/lib/youtube/validator.ts`):**
  - Mendukung `youtube.com/watch?v=...`, `youtu.be/...`, `youtube.com/shorts/...`, `music.youtube.com/watch?v=...`, dan `youtube.com/embed/...`.
  - Mengekstrak `videoId` 11-karakter yang valid secara ketat (mencegah SSRF).
- **Multi-Engine Extractor (`src/lib/youtube/extractor.ts`):**
  - **Layer 1 (Metadata):** Mengambil thumbnail & info dasar via YouTube oEmbed resmi (cepat dan bebas blokir).
  - **Layer 2 (Primary Stream Extraction):** Menggunakan `@distube/ytdl-core` / YouTube InnerTube untuk mendapatkan daftar format:
    - *Progressive Video+Audio* (MP4 360p, 720p, dll)
    - *Adaptive Video-Only* (1080p, 1440p, 4K - ditandai jelas "Tanpa Suara")
    - *Audio-Only* (M4A / WEBM berbagai bitrate)
  - **Layer 3 (Free Public Fallback):** Jika IP datacenter Vercel terkena *bot-check* YouTube, otomatis mencoba instance publik gratis (Invidious / Piped API) untuk mengambil stream video & audio.
- **API Routes:**
  - `POST /api/yt/info`: Validasi URL, cek rate-limiter & bot-detector, kembalikan metadata video + daftar format video & audio yang terstruktur.
  - `GET /api/yt/download`: Streaming proxy (`ReadableStream`) yang meneruskan stream media dengan header `Content-Disposition: attachment` dan nama file yang aman, sehingga file langsung terunduh ke perangkat tanpa membebani limit payload JSON Vercel.

## 3. UI & UX (`/youtube`)
- **Navbar:** Menambahkan link navigasi **YouTube Lab** di `Navbar.tsx`.
- **Halaman `/youtube` (`src/app/youtube/page.tsx`):**
  - Input URL dengan tombol **Tempel (Paste)** & **Proses**, bergaya 3D shadow konsisten dengan DropLink.
  - Kartu Preview: Thumbnail HD, judul, channel, durasi.
  - **2 Tab Format:**
    1. **Video (MP4 / WEBM):** Menampilkan resolusi dengan badge jelas (`Dengan Audio` vs `Tanpa Suara / Video Only`) dan ukuran file.
    2. **Audio Saja (M4A / WEBM):** Menampilkan pilihan bitrate audio (`128 kbps`, `160 kbps`, dll).
  - **Riwayat Lab Lokal:** Menyimpan hingga 10 link terakhir yang dicek di `localStorage` untuk akses cepat.

## 4. Security
- Strict YouTube URL & Video ID validation (anti-SSRF).
- Protected by existing `checkRateLimit` and `detectBot`.
