'use client';

import React, { useState, useEffect } from 'react';
import {
  Youtube,
  ClipboardPaste,
  Search,
  Loader2,
  Download,
  Video,
  Music,
  Volume2,
  VolumeX,
  Clock,
  User,
  AlertCircle,
  X,
  FlaskConical,
  History,
  Trash2,
  Copy,
  Check,
  Terminal,
  ArrowUpDown,
  Filter,
  Sparkles,
} from 'lucide-react';
import Navbar from '@/components/layout/Navbar';
import Footer from '@/components/layout/Footer';
import BotBlockedModal from '@/components/security/BotBlockedModal';
import { extractAudioFromVideoProxy } from '@/lib/youtube/audio-extractor';
import {
  extractYouTubeVideoId,
  sanitizeDownloadFilename,
} from '@/lib/youtube/validator';
import { formatBytes } from '@/lib/validation/file-validator';
import { fetchYouTubeInfoFromBrowser } from '@/lib/youtube/client-fallback';
import {
  buildAudioOptionsWithMp3,
  getFilteredAndSortedVideos,
  getFilteredAndSortedAudios,
  type YouTubeVideoInfo,
  type YouTubeFormatOption,
  type VideoSortOrder,
  type AudioSortOrder,
  type AudioFormatFilter,
} from '@/lib/youtube/parser';

interface LabHistoryEntry {
  videoId: string;
  url: string;
  title: string;
  author: string;
  thumbnailUrl: string;
  checkedAt: string;
}

const LAB_HISTORY_KEY = 'droplink_yt_lab_history_v1';
const YT_WORKER_URL =
  process.env.NEXT_PUBLIC_YT_WORKER_URL ||
  'https://yt-worker-production-9bfefed0.up.railway.app';

export default function YouTubeLabPage() {
  const [urlInput, setUrlInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [extractProgress, setExtractProgress] = useState(0);
  const [extractPhase, setExtractPhase] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorLog, setErrorLog] = useState<string | null>(null);
  const [copiedError, setCopiedError] = useState(false);
  const [videoInfo, setVideoInfo] = useState<YouTubeVideoInfo | null>(null);
  const [activeTab, setActiveTab] = useState<'video' | 'audio'>('video');
  const [videoSort, setVideoSort] = useState<VideoSortOrder>('best');
  const [audioFormatFilter, setAudioFormatFilter] = useState<AudioFormatFilter>('all');
  const [audioSort, setAudioSort] = useState<AudioSortOrder>('best');

  // Real-time download / muxing progress state
  const [activeDownload, setActiveDownload] = useState<{
    formatId: string;
    label: string;
    progress: number;
    phase: string;
    downloadedBytes: number;
    totalBytes: number;
  } | null>(null);

  // Security states
  const [honeypot, setHoneypot] = useState('');
  const [pageLoadTime, setPageLoadTime] = useState<number>(Date.now());
  const [botBlockedOpen, setBotBlockedOpen] = useState(false);
  const [botBlockedMsg, setBotBlockedMsg] = useState('');
  const [isRateLimit, setIsRateLimit] = useState(false);

  // Local Lab history
  const [labHistory, setLabHistory] = useState<LabHistoryEntry[]>([]);
  const [extractingAudio, setExtractingAudio] = useState(false);
  const [extractAudioStatus, setExtractAudioStatus] = useState('');

  useEffect(() => {
    setPageLoadTime(Date.now());
    try {
      const raw = localStorage.getItem(LAB_HISTORY_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setLabHistory(parsed);
      }
    } catch {
      // Ignore storage error
    }
  }, []);

  const saveToLabHistory = (info: YouTubeVideoInfo, originalUrl: string) => {
    try {
      const entry: LabHistoryEntry = {
        videoId: info.videoId,
        url: originalUrl || `https://www.youtube.com/watch?v=${info.videoId}`,
        title: info.title,
        author: info.author,
        thumbnailUrl: info.thumbnailUrl,
        checkedAt: new Date().toISOString(),
      };
      const updated = [
        entry,
        ...labHistory.filter((item) => item.videoId !== info.videoId),
      ].slice(0, 10);
      setLabHistory(updated);
      localStorage.setItem(LAB_HISTORY_KEY, JSON.stringify(updated));
    } catch {
      // Safe to ignore
    }
  };

  const clearLabHistory = () => {
    setLabHistory([]);
    try {
      localStorage.removeItem(LAB_HISTORY_KEY);
    } catch {
      // Ignore
    }
  };

  const handlePasteClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setUrlInput(text.trim());
        setErrorMsg(null);
      }
    } catch {
      setErrorMsg('Izin clipboard tidak tersedia. Silakan tempel link secara manual (Ctrl+V).');
    }
  };

  const handleAnalyzeUrl = async (targetUrl?: string) => {
    const urlToCheck = (targetUrl ?? urlInput).trim();
    if (!urlToCheck) {
      setErrorMsg('Tempelkan tautan YouTube terlebih dahulu.');
      return;
    }

    setLoading(true);
    setExtractProgress(5);
    setExtractPhase('Memulai validasi tautan YouTube...');
    setErrorMsg(null);
    setErrorLog(null);
    setCopiedError(false);
    setVideoInfo(null);

    try {
      const res = await fetch('/api/yt/info', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          url: urlToCheck,
          honeypot,
          timeTakenMs: Date.now() - pageLoadTime,
        }),
      });

      const contentType = res.headers.get('content-type') || '';

      // Handle immediate non-SSE errors (bot block, 400 validation, etc.)
      if (!contentType.includes('text/event-stream')) {
        const data = await res.json();
        if (data.isBotBlocked || res.status === 403 || res.status === 429) {
          setIsRateLimit(Boolean(data.isRateLimit || res.status === 429));
          setBotBlockedMsg(
            data.message || 'Aktivitas mencurigakan terdeteksi oleh sistem keamanan.'
          );
          setBotBlockedOpen(true);
          return;
        }
        if (!res.ok) {
          const logPayload = data.debugLog || {
            timestamp: new Date().toISOString(),
            httpStatus: res.status,
            url: urlToCheck,
            error: data.error || 'Unknown API error',
          };
          setErrorLog(JSON.stringify(logPayload, null, 2));
          throw new Error(data.error || 'Gagal mengambil informasi video YouTube.');
        }

        setExtractProgress(100);
        setExtractPhase('Selesai!');
        setVideoInfo(data);
        saveToLabHistory(data, urlToCheck);
        setActiveTab(data.videoFormats?.length > 0 ? 'video' : 'audio');
        return;
      }

      // Parse real-time SSE stream from /api/yt/info
      if (!res.body) throw new Error('Stream respons server kosong.');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let sseResult: YouTubeVideoInfo | null = null;
      let sseError: any = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() || '';

        for (const block of blocks) {
          const lines = block.split('\n');
          let eventName = 'message';
          let dataLine = '';
          for (const line of lines) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
          }
          if (!dataLine) continue;
          const payload = JSON.parse(dataLine);

          if (eventName === 'progress') {
            setExtractProgress(payload.percent ?? 50);
            setExtractPhase(payload.message || 'Memproses...');
          } else if (eventName === 'result') {
            sseResult = payload;
          } else if (eventName === 'error') {
            sseError = payload;
          }
        }
      }

      if (sseResult) {
        setExtractProgress(100);
        setExtractPhase('Ekstraksi berhasil!');
        setVideoInfo(sseResult);
        saveToLabHistory(sseResult, urlToCheck);
        if (sseResult.videoFormats?.length > 0) setActiveTab('video');
        else if (sseResult.audioFormats?.length > 0) setActiveTab('audio');
        return;
      }

      if (sseError) {
        // Server failed (e.g. cloud datacenter IP blocked by YouTube).
        // Automatically attempt Browser-Side CORS Fallback with real-time progress!
        const parsedUrl = extractYouTubeVideoId(urlToCheck);
        if (parsedUrl.valid && parsedUrl.videoId) {
          const browserResult = await fetchYouTubeInfoFromBrowser(
            parsedUrl.videoId,
            (pct, msg) => {
              setExtractProgress(pct);
              setExtractPhase(msg);
            }
          );
          if ('info' in browserResult) {
            setExtractProgress(100);
            setExtractPhase('Selesai melalui Browser Direct Bypass!');
            setVideoInfo(browserResult.info);
            saveToLabHistory(browserResult.info, urlToCheck);
            if (browserResult.info.videoFormats?.length > 0) setActiveTab('video');
            else if (browserResult.info.audioFormats?.length > 0) setActiveTab('audio');
            return;
          }

          const logPayload = {
            ...(sseError.debugLog || {
              timestamp: new Date().toISOString(),
              httpStatus: sseError.status || 500,
              url: urlToCheck,
              error: sseError.error || 'Unknown API error',
            }),
            browserFallbackError: browserResult.error,
          };
          setErrorLog(JSON.stringify(logPayload, null, 2));
          throw new Error(sseError.error || 'Gagal mengambil informasi video YouTube.');
        }

        if (sseError.debugLog) {
          setErrorLog(JSON.stringify(sseError.debugLog, null, 2));
        }
        throw new Error(sseError.error || 'Gagal mengambil informasi video YouTube.');
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'Terjadi kesalahan saat memproses link YouTube.');
      setErrorLog((prev) =>
        prev
          ? prev
          : JSON.stringify(
              {
                timestamp: new Date().toISOString(),
                url: urlToCheck,
                error: err?.message || String(err),
              },
              null,
              2
            )
      );
    } finally {
      setLoading(false);
    }
  };

  const handleCopyErrorLog = async () => {
    if (!errorLog) return;
    try {
      await navigator.clipboard.writeText(errorLog);
      setCopiedError(true);
      setTimeout(() => setCopiedError(false), 2500);
    } catch {
      // Fallback
    }
  };

  const displayedVideos = videoInfo
    ? getFilteredAndSortedVideos(videoInfo.videoFormats, videoSort)
    : [];

  const allAudioOptions = videoInfo
    ? buildAudioOptionsWithMp3(
        videoInfo.audioFormats,
        videoInfo.durationSeconds,
        YT_WORKER_URL ? videoInfo.videoFormats : undefined
      )
    : [];

  const displayedAudios = videoInfo
    ? getFilteredAndSortedAudios(allAudioOptions, audioFormatFilter, audioSort)
    : [];

  const bestMuxAudio =
    videoInfo?.audioFormats?.find((a) => a.container === 'm4a') ||
    videoInfo?.audioFormats?.find((a) => a.container !== 'mp3') ||
    null;

  const canAutoMux = Boolean(YT_WORKER_URL && bestMuxAudio);

  const buildDownloadHref = (fmt: YouTubeFormatOption) => {
    if (!videoInfo) return '#';

    // 1. Video format: auto-mux with audio on Railway ffmpeg worker if video-only
    if (fmt.type === 'video' && !fmt.hasAudio && bestMuxAudio && YT_WORKER_URL) {
      const params = new URLSearchParams({
        video_url: fmt.directUrl,
        audio_url: bestMuxAudio.directUrl,
        title: videoInfo.title,
        audio_is_mp4: bestMuxAudio.container === 'm4a' ? 'true' : 'false',
      });
      return `${YT_WORKER_URL}/mux?${params.toString()}`;
    }

    // 2. Audio (native M4A/WEBM): proxy cleanly via Railway so matching IP + Content-Disposition downloads reliably
    if (fmt.type === 'audio' && YT_WORKER_URL) {
      const params = new URLSearchParams({
        audio_url: fmt.directUrl,
        title: videoInfo.title,
        ext: fmt.container || 'm4a',
      });
      return `${YT_WORKER_URL}/audio-proxy?${params.toString()}`;
    }

    if (fmt.deliveryMode === 'direct-browser') {
      return fmt.directUrl;
    }

    const params = new URLSearchParams({
      streamUrl: fmt.directUrl,
      title: videoInfo.title,
      ext: fmt.container || (fmt.type === 'audio' ? 'm4a' : 'mp4'),
    });
    return `/api/yt/download?${params.toString()}`;
  };

  const triggerBlobSave = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const streamToBrowserWithProgress = async (
    downloadUrl: string,
    filename: string,
    formatId: string,
    label: string,
    basePercent = 0,
    spanPercent = 100
  ) => {
    const res = await fetch(downloadUrl);
    if (!res.ok) {
      throw new Error(`Unduhan gagal (HTTP ${res.status}).`);
    }
    const total = Number(res.headers.get('content-length') || 0);
    if (!res.body) {
      const blob = await res.blob();
      triggerBlobSave(blob, filename);
      return;
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        const ratio = total > 0 ? Math.min(1, received / total) : 0.5;
        const pct = Math.min(100, Math.round(basePercent + ratio * spanPercent));
        setActiveDownload({
          formatId,
          label,
          progress: pct,
          phase: `Mengunduh ke perangkat...`,
          downloadedBytes: received,
          totalBytes: total,
        });
      }
    }

    const blob = new Blob(chunks as BlobPart[], {
      type: res.headers.get('content-type') || 'application/octet-stream',
    });
    setActiveDownload({
      formatId,
      label,
      progress: 100,
      phase: 'Selesai! Menyimpan file...',
      downloadedBytes: received,
      totalBytes: total || received,
    });
    triggerBlobSave(blob, filename);
  };

  const runRailwayWorkerDownload = async (
    startPath: '/mux-start' | '/audio-start',
    payload: Record<string, unknown>,
    formatId: string,
    label: string,
    ext: string,
    initialPhase: string,
    initialTotalBytes: number
  ) => {
    if (!videoInfo) return;

    setActiveDownload({
      formatId,
      label,
      progress: 2,
      phase: initialPhase,
      downloadedBytes: 0,
      totalBytes: initialTotalBytes,
    });

    const startRes = await fetch(`${YT_WORKER_URL}${startPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!startRes.ok) {
      throw new Error(`Gagal memulai worker Railway (HTTP ${startRes.status}).`);
    }

    const { job_id } = await startRes.json();
    let finalSize = 0;

    while (true) {
      await new Promise((r) => setTimeout(r, 500));
      const stRes = await fetch(`${YT_WORKER_URL}/mux-status/${job_id}`);
      if (!stRes.ok) throw new Error('Gagal memeriksa status pemrosesan.');
      const st = await stRes.json();

      if (st.status === 'error') {
        throw new Error(st.error || 'Gagal memproses media di server.');
      }

      if (st.status === 'ready') {
        finalSize = st.final_size || 0;
        break;
      }

      const mappedPct = Math.min(82, Math.round((st.progress || 0) * 0.82));
      setActiveDownload({
        formatId,
        label,
        progress: mappedPct,
        phase: st.phase || 'Memproses...',
        downloadedBytes: st.downloaded_bytes || 0,
        totalBytes: st.total_bytes || 0,
      });
    }

    const fileUrl = `${YT_WORKER_URL}/mux-file/${job_id}`;
    const safeName = sanitizeDownloadFilename(videoInfo.title, ext);

    if (finalSize > 0 && finalSize <= 220 * 1024 * 1024) {
      await streamToBrowserWithProgress(fileUrl, safeName, formatId, label, 82, 18);
    } else {
      setActiveDownload({
        formatId,
        label,
        progress: 100,
        phase: 'Siap! Mengunduh langsung via Download Manager browser...',
        downloadedBytes: finalSize,
        totalBytes: finalSize,
      });
      const a = document.createElement('a');
      a.href = fileUrl;
      a.download = safeName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }
  };

  const handleDownloadFormat = async (fmt: YouTubeFormatOption) => {
    if (!videoInfo || activeDownload) return;
    setErrorMsg(null);
    const label = `${fmt.qualityLabel} (${fmt.container.toUpperCase()})`;
    const resMatch = fmt.qualityLabel.match(/(\d+)p/);
    const targetHeight = resMatch ? parseInt(resMatch[1], 10) : 720;

    try {
      // Case 1: Video requires Railway ffmpeg auto-muxing or came from Railway worker -> poll REAL server progress (with 403 recovery via video_id)!
      if (
        fmt.type === 'video' &&
        YT_WORKER_URL &&
        ((!fmt.hasAudio && bestMuxAudio) || fmt.source === 'railway-worker')
      ) {
        await runRailwayWorkerDownload(
          '/mux-start',
          {
            video_url: fmt.directUrl,
            audio_url: bestMuxAudio?.directUrl || '',
            video_id: videoInfo.videoId,
            target_height: targetHeight,
            title: videoInfo.title,
            audio_is_mp4: bestMuxAudio ? bestMuxAudio.container === 'm4a' : true,
          },
          fmt.id,
          label,
          'mp4',
          'Mengirim tugas video ke server Railway...',
          fmt.contentLength || 0
        );
        setTimeout(() => setActiveDownload(null), 2500);
        return;
      }

      // Case 1b: MP3 Audio transcoding via Railway ffmpeg -> poll REAL progress (with 403 recovery via video_id)!
      if (fmt.type === 'audio' && fmt.container === 'mp3' && YT_WORKER_URL) {
        await runRailwayWorkerDownload(
          '/audio-start',
          {
            audio_url: fmt.directUrl,
            video_id: videoInfo.videoId,
            title: videoInfo.title,
            bitrate_kbps: fmt.bitrate || 320,
            duration_seconds: videoInfo.durationSeconds || 0,
            target_ext: 'mp3',
          },
          fmt.id,
          label,
          'mp3',
          'Mengirim tugas konversi MP3 ke server Railway...',
          fmt.contentLength || 0
        );
        setTimeout(() => setActiveDownload(null), 2500);
        return;
      }

      // Case 2: Direct audio (M4A/WEBM) or progressive video -> try fast stream, auto-recover via Railway on 403/error!
      const downloadUrl = buildDownloadHref(fmt);
      const safeName = sanitizeDownloadFilename(
        videoInfo.title,
        fmt.container || (fmt.type === 'audio' ? 'm4a' : 'mp4')
      );

      setActiveDownload({
        formatId: fmt.id,
        label,
        progress: 1,
        phase: 'Menghubungkan stream unduhan...',
        downloadedBytes: 0,
        totalBytes: fmt.contentLength || 0,
      });

      try {
        await streamToBrowserWithProgress(downloadUrl, safeName, fmt.id, label, 0, 100);
      } catch (streamErr) {
        if (!YT_WORKER_URL || !videoInfo.videoId) throw streamErr;
        if (fmt.type === 'audio') {
          await runRailwayWorkerDownload(
            '/audio-start',
            {
              audio_url: fmt.directUrl,
              video_id: videoInfo.videoId,
              title: videoInfo.title,
              bitrate_kbps: fmt.bitrate || 192,
              duration_seconds: videoInfo.durationSeconds || 0,
              target_ext: fmt.container === 'webm' ? 'webm' : 'm4a',
            },
            fmt.id,
            label,
            fmt.container === 'webm' ? 'webm' : 'm4a',
            'Stream dibatasi (403) — memulihkan unduhan audio...',
            fmt.contentLength || 0
          );
        } else {
          await runRailwayWorkerDownload(
            '/mux-start',
            {
              video_url: fmt.directUrl,
              audio_url: bestMuxAudio?.directUrl || '',
              video_id: videoInfo.videoId,
              target_height: targetHeight,
              title: videoInfo.title,
              audio_is_mp4: bestMuxAudio?.container === 'm4a',
            },
            fmt.id,
            label,
            'mp4',
            'Stream dibatasi (403) — memulihkan unduhan video...',
            fmt.contentLength || 0
          );
        }
      }
      setTimeout(() => setActiveDownload(null), 2500);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal mengunduh media.');
      setActiveDownload(null);
    }
  };

  const fallbackAudioSource = videoInfo?.videoFormats?.find((f) => f.hasAudio);

  const handleBrowserAudioExtract = async () => {
    if (!videoInfo || !fallbackAudioSource || extractingAudio) return;
    try {
      setExtractingAudio(true);
      setErrorMsg(null);
      await extractAudioFromVideoProxy(
        buildDownloadHref(fallbackAudioSource),
        videoInfo.title,
        (status) => setExtractAudioStatus(status)
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal mengekstrak audio dari stream.');
    } finally {
      setExtractingAudio(false);
      setExtractAudioStatus('');
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#f8fafc]">
      <Navbar />

      <main className="flex-1 max-w-4xl w-full mx-auto px-4 py-8 sm:py-12">
        {/* Hero Header */}
        <section className="text-center mb-8 sm:mb-10">
          <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-rose-50 border border-rose-200/80 text-rose-700 text-xs font-extrabold mb-4 shadow-sm">
            <FlaskConical className="w-3.5 h-3.5" />
            <span>LAB PRIBADI • FULL VERCEL SERVERLESS</span>
          </div>

          <h1 className="text-3xl sm:text-4xl font-black text-slate-900 tracking-tight leading-tight">
            YouTube Video &amp; Audio{' '}
            <span className="text-transparent bg-clip-text bg-gradient-to-r from-rose-600 to-blue-600">
              Extractor
            </span>
          </h1>
          <p className="mt-2.5 text-sm sm:text-base text-slate-600 max-w-xl mx-auto leading-relaxed">
            Tempel tautan YouTube untuk mengekstrak video dalam berbagai resolusi atau suaranya saja secara instan dan langsung terunduh ke perangkat Anda.
          </p>
        </section>

        {/* Input Card with 3D Shadow */}
        <section className="w-full max-w-2xl mx-auto bg-white rounded-3xl border-2 border-slate-200/90 shadow-[0_20px_50px_rgba(37,99,235,0.1),0_8px_20px_rgba(0,0,0,0.04)] p-5 sm:p-7 mb-8">
          {/* Hidden Honeypot */}
          <input
            type="text"
            name="_hp_yt_check"
            value={honeypot}
            onChange={(e) => setHoneypot(e.target.value)}
            tabIndex={-1}
            autoComplete="off"
            className="hidden"
            aria-hidden="true"
          />

          <label className="block text-xs font-extrabold text-slate-700 uppercase tracking-wider mb-2.5">
            Tautan Video / Shorts YouTube:
          </label>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
            <div className="relative flex-1">
              <div className="absolute left-3.5 top-1/2 -translate-y-1/2 text-rose-500">
                <Youtube className="w-5 h-5" />
              </div>
              <input
                type="url"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !loading) {
                    handleAnalyzeUrl();
                  }
                }}
                placeholder="https://www.youtube.com/watch?v=... atau https://youtu.be/..."
                className="w-full pl-11 pr-10 py-3.5 bg-slate-50 border border-slate-200 rounded-2xl text-xs sm:text-sm text-slate-800 font-medium focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-400 transition-all"
                disabled={loading}
              />
              {urlInput && !loading && (
                <button
                  type="button"
                  onClick={() => {
                    setUrlInput('');
                    setErrorMsg(null);
                  }}
                  className="absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200/70 transition-colors"
                  title="Bersihkan input"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handlePasteClipboard}
                disabled={loading}
                className="px-4 py-3.5 rounded-2xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs sm:text-sm inline-flex items-center justify-center gap-1.5 transition-all active:scale-95 shadow-sm"
                title="Tempel link dari clipboard"
              >
                <ClipboardPaste className="w-4 h-4 text-blue-600" />
                <span>Tempel</span>
              </button>

              <button
                type="button"
                onClick={() => handleAnalyzeUrl()}
                disabled={loading || !urlInput.trim()}
                className={`flex-1 sm:flex-initial px-6 py-3.5 rounded-2xl font-black text-xs sm:text-sm inline-flex items-center justify-center gap-2 transition-all duration-150 ${
                  loading || !urlInput.trim()
                    ? 'bg-slate-200 text-slate-400 cursor-not-allowed'
                    : 'bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white shadow-[0_4px_0_0_#1e40af,0_8px_18px_rgba(37,99,235,0.3)] hover:translate-y-0.5 active:translate-y-1 active:shadow-none'
                }`}
              >
                {loading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>{extractProgress}%</span>
                  </>
                ) : (
                  <>
                    <Search className="w-4 h-4" />
                    <span>Proses Link</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Real-Time Extraction Progress Bar */}
          {loading && (
            <div className="mt-4 bg-blue-50/80 border border-blue-200/80 rounded-2xl p-4 shadow-sm animate-in fade-in">
              <div className="flex items-center justify-between text-xs font-bold text-blue-900 mb-2">
                <span className="flex items-center gap-2 truncate pr-2">
                  <Loader2 className="w-4 h-4 animate-spin text-blue-600 flex-shrink-0" />
                  <span className="truncate">{extractPhase || 'Memproses tautan...'}</span>
                </span>
                <span className="font-mono text-blue-700 font-black flex-shrink-0">
                  {extractProgress}%
                </span>
              </div>
              <div className="w-full bg-blue-200/70 rounded-full h-2.5 overflow-hidden">
                <div
                  className="bg-gradient-to-r from-blue-600 to-indigo-600 h-2.5 rounded-full transition-all duration-300"
                  style={{ width: `${extractProgress}%` }}
                />
              </div>
            </div>
          )}

          {errorMsg && (
            <div className="mt-4 flex items-start gap-2.5 bg-red-50 border border-red-200 text-red-700 text-xs rounded-2xl p-3.5 shadow-sm animate-in fade-in">
              <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
              <span className="font-medium leading-relaxed">{errorMsg}</span>
            </div>
          )}
        </section>

        {/* Dedicated Copyable Error Log Card */}
        {errorLog && (
          <section className="w-full max-w-2xl mx-auto bg-slate-900 text-slate-100 rounded-3xl border border-slate-800 shadow-[0_20px_50px_rgba(15,23,42,0.25)] p-5 sm:p-6 mb-8 animate-in fade-in zoom-in-95 duration-200">
            <div className="flex items-center justify-between gap-3 mb-3 pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-rose-500/20 border border-rose-500/30 text-rose-400 flex items-center justify-center">
                  <Terminal className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs sm:text-sm font-extrabold text-white">
                    Log Debug Error
                  </h3>
                  <p className="text-[11px] text-slate-400">
                    Salin log ini untuk memudahkan analisa perbaikan
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopyErrorLog}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold shadow-sm transition-all active:scale-95"
                >
                  {copiedError ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-200" />
                      <span>Tersalin!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Salin Error</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setErrorLog(null)}
                  className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white transition-colors"
                  title="Tutup log"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <pre className="bg-slate-950/80 border border-slate-800/90 rounded-2xl p-3.5 text-[11px] leading-relaxed font-mono text-rose-200 overflow-x-auto max-h-60 select-all">
              {errorLog}
            </pre>
          </section>
        )}

        {/* Extracted Video Result Card */}
        {videoInfo && (
          <section className="w-full max-w-2xl mx-auto bg-white rounded-3xl border border-slate-200/90 shadow-[0_20px_50px_rgba(37,99,235,0.12),0_8px_20px_rgba(0,0,0,0.04)] overflow-hidden mb-8 animate-in fade-in zoom-in-95 duration-200">
            {/* Video Preview Header */}
            <div className="p-5 sm:p-6 border-b border-slate-100 flex flex-col sm:flex-row gap-4 sm:gap-5 items-start bg-gradient-to-br from-slate-50/80 to-white">
              <div className="relative w-full sm:w-48 aspect-video rounded-2xl overflow-hidden bg-slate-900 shadow-md flex-shrink-0">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={videoInfo.thumbnailUrl}
                  alt={videoInfo.title}
                  className="w-full h-full object-cover"
                />
                {videoInfo.durationFormatted !== '0:00' && (
                  <span className="absolute bottom-2 right-2 bg-black/80 text-white text-[11px] font-bold px-2 py-0.5 rounded-lg flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    {videoInfo.durationFormatted}
                  </span>
                )}
              </div>

              <div className="flex-1 min-w-0">
                <span className="inline-block text-[10px] font-extrabold uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200 mb-2">
                  {videoInfo.engineUsed === 'railway-worker'
                    ? 'Anti-Blokir Cloud (PO-Token Engine)'
                    : videoInfo.engineUsed === 'ytdl'
                    ? 'Direct YouTube Stream'
                    : videoInfo.engineUsed === 'browser-direct'
                    ? 'Browser Direct Bypass (Anti-Blokir Cloud)'
                    : videoInfo.engineUsed === 'hybrid-cloud'
                    ? 'Hybrid Cloud Engine'
                    : videoInfo.engineUsed === 'invidious-fallback'
                    ? 'Invidious Cloud Engine'
                    : 'Piped Cloud Engine'}
                </span>
                <h2 className="text-base sm:text-lg font-black text-slate-900 leading-snug line-clamp-2 mb-2">
                  {videoInfo.title}
                </h2>
                <div className="flex items-center gap-2 text-xs text-slate-600 font-semibold">
                  <User className="w-3.5 h-3.5 text-slate-400" />
                  <span className="truncate">{videoInfo.author}</span>
                </div>
                {videoInfo.engineUsed === 'browser-direct' && (
                  <p className="mt-2.5 text-[11px] text-emerald-800 bg-emerald-50/90 border border-emerald-200/80 rounded-xl px-3 py-1.5 leading-relaxed">
                    <b>Auto-Mux Aktif:</b> Setiap unduhan video otomatis digabungkan dengan suaranya oleh server Railway (`ffmpeg`) menjadi satu file `.mp4` bersuara penuh! (Proses file besar memerlukan beberapa detik sebelum unduhan dimulai).
                  </p>
                )}
              </div>
            </div>

            {/* Active Real-Time Download / Mux Progress Banner */}
            {activeDownload && (
              <div className="mx-5 sm:mx-6 mt-4 bg-gradient-to-r from-blue-50 to-emerald-50 border border-blue-200 rounded-2xl p-4 shadow-sm animate-in fade-in">
                <div className="flex items-center justify-between gap-2 text-xs font-extrabold text-slate-800 mb-1.5">
                  <span className="flex items-center gap-2 truncate">
                    <Loader2 className="w-4 h-4 animate-spin text-blue-600 flex-shrink-0" />
                    <span className="truncate">
                      {activeDownload.label} — {activeDownload.phase}
                    </span>
                  </span>
                  <span className="font-mono text-blue-700 flex-shrink-0">
                    {activeDownload.progress}%
                  </span>
                </div>
                <div className="w-full bg-slate-200/80 rounded-full h-2.5 overflow-hidden mb-1.5">
                  <div
                    className="bg-gradient-to-r from-blue-600 to-emerald-500 h-2.5 rounded-full transition-all duration-300"
                    style={{ width: `${activeDownload.progress}%` }}
                  />
                </div>
                {activeDownload.totalBytes > 0 && (
                  <p className="text-[11px] font-mono text-slate-600 text-right">
                    {formatBytes(activeDownload.downloadedBytes)} /{' '}
                    {formatBytes(activeDownload.totalBytes)}
                  </p>
                )}
              </div>
            )}

            {/* Format Tabs: Video vs Audio Only */}
            <div className="px-5 sm:px-6 pt-4 border-b border-slate-100 flex items-center gap-2">
              <button
                type="button"
                onClick={() => setActiveTab('video')}
                className={`flex-1 sm:flex-initial px-5 py-2.5 rounded-t-2xl text-xs sm:text-sm font-extrabold inline-flex items-center justify-center gap-2 border-b-2 transition-all ${
                  activeTab === 'video'
                    ? 'border-blue-600 text-blue-700 bg-blue-50/50'
                    : 'border-transparent text-slate-500 hover:text-slate-800 hover:bg-slate-50'
                }`}
              >
                <Video className="w-4 h-4" />
                <span>Video ({videoInfo.videoFormats.length})</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('audio')}
                className={`flex-1 sm:flex-initial px-5 py-2.5 rounded-t-2xl text-xs sm:text-sm font-extrabold inline-flex items-center justify-center gap-2 border-b-2 transition-all ${
                  activeTab === 'audio'
                    ? 'border-emerald-600 text-emerald-700 bg-emerald-50/50'
                    : 'border-transparent text-slate-500 hover:text-slate-800 hover:bg-slate-50'
                }`}
              >
                <Music className="w-4 h-4" />
                <span>
                  Suara Saja / Audio (
                  {allAudioOptions.length > 0
                    ? allAudioOptions.length
                    : fallbackAudioSource
                    ? 1
                    : 0}
                  )
                </span>
              </button>
            </div>

            {/* Format Options List */}
            <div className="p-5 sm:p-6 space-y-2.5 max-h-[460px] overflow-y-auto">
              {activeTab === 'video' && (
                <>
                  {/* Video Sort Bar */}
                  {videoInfo.videoFormats.length > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-2 border-b border-slate-100">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-slate-500">
                        <ArrowUpDown className="w-3.5 h-3.5 text-blue-600" />
                        Urutkan Kualitas:
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setVideoSort('best')}
                          className={`px-3 py-1.5 rounded-xl text-[11px] font-bold transition-all ${
                            videoSort === 'best'
                              ? 'bg-blue-600 text-white shadow-sm'
                              : 'bg-slate-100 hover:bg-slate-200 text-slate-600'
                          }`}
                        >
                          Kualitas Terbaik
                        </button>
                        <button
                          type="button"
                          onClick={() => setVideoSort('smallest')}
                          className={`px-3 py-1.5 rounded-xl text-[11px] font-bold transition-all ${
                            videoSort === 'smallest'
                              ? 'bg-blue-600 text-white shadow-sm'
                              : 'bg-slate-100 hover:bg-slate-200 text-slate-600'
                          }`}
                        >
                          Hemat Kuota (Terkecil)
                        </button>
                      </div>
                    </div>
                  )}

                  {displayedVideos.length === 0 ? (
                    <p className="text-xs text-slate-500 text-center py-6">
                      Tidak ada format video yang tersedia untuk video ini.
                    </p>
                  ) : (
                    displayedVideos.map((fmt, idx) => (
                      <div
                        key={fmt.id}
                        className={`flex items-center justify-between gap-3 p-3.5 rounded-2xl border transition-all hover:shadow-md hover:border-blue-400 ${
                          idx % 2 === 0
                            ? 'bg-white border-slate-200/90'
                            : 'bg-blue-50/75 border-blue-200/70'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="px-3 py-1.5 rounded-xl bg-slate-900 text-white text-xs font-black tracking-wide flex-shrink-0">
                            {fmt.qualityLabel}
                          </div>

                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-bold uppercase text-slate-700">
                                {fmt.hasAudio || canAutoMux ? 'MP4' : fmt.container}
                              </span>
                              {idx === 0 && videoSort === 'best' && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-extrabold bg-amber-100 text-amber-800 border border-amber-300">
                                  <Sparkles className="w-3 h-3" />
                                  Terbaik
                                </span>
                              )}
                              {fmt.hasAudio || canAutoMux ? (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                                  <Volume2 className="w-3 h-3" />
                                  Dengan Suara
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
                                  <VolumeX className="w-3 h-3" />
                                  Video Only (Tanpa Suara)
                                </span>
                              )}
                            </div>
                            <p className="text-[11px] text-slate-500 font-mono mt-0.5">
                              Ukuran: {fmt.sizeFormatted}
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => handleDownloadFormat(fmt)}
                          disabled={Boolean(activeDownload)}
                          className={`flex-shrink-0 inline-flex items-center gap-1.5 text-white font-bold text-xs px-4 py-2.5 rounded-xl transition-all ${
                            activeDownload?.formatId === fmt.id
                              ? 'bg-indigo-600 cursor-wait shadow-sm'
                              : activeDownload
                              ? 'bg-slate-300 text-slate-500 cursor-not-allowed shadow-none'
                              : 'bg-blue-600 hover:bg-blue-700 shadow-[0_3px_0_0_#1d4ed8] hover:translate-y-0.5 active:translate-y-1 active:shadow-none'
                          }`}
                        >
                          {activeDownload?.formatId === fmt.id ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>{activeDownload.progress}%</span>
                            </>
                          ) : (
                            <>
                              <Download className="w-3.5 h-3.5" />
                              <span>Unduh</span>
                            </>
                          )}
                        </button>
                      </div>
                    ))
                  )}
                </>
              )}

              {activeTab === 'audio' && (
                <>
                  {/* Audio Format Filter & Sort Bar */}
                  {allAudioOptions.length > 0 && (
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-3.5 mb-2 border-b border-slate-100">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-500 mr-1">
                          <Filter className="w-3.5 h-3.5 text-emerald-600" />
                          Format:
                        </span>
                        {(
                          [
                            { id: 'all', label: 'Semua' },
                            { id: 'mp3', label: 'MP3' },
                            { id: 'm4a', label: 'M4A' },
                            { id: 'webm', label: 'WEBM' },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setAudioFormatFilter(opt.id)}
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all ${
                              audioFormatFilter === opt.id
                                ? 'bg-emerald-600 text-white shadow-sm'
                                : 'bg-slate-100 hover:bg-slate-200 text-slate-600'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-500 mr-1">
                          <ArrowUpDown className="w-3.5 h-3.5 text-emerald-600" />
                          Urutkan:
                        </span>
                        <select
                          value={audioSort}
                          onChange={(e) => setAudioSort(e.target.value as AudioSortOrder)}
                          className="bg-slate-100 hover:bg-slate-200/80 border border-slate-200 text-slate-700 text-[11px] font-bold rounded-xl px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 cursor-pointer"
                        >
                          <option value="best">Default MP3 &amp; Kualitas Terbaik</option>
                          <option value="by_format">Berdasarkan Format (MP3 Teratas)</option>
                          <option value="smallest">Ukuran Terkecil (Hemat Kuota)</option>
                        </select>
                      </div>
                    </div>
                  )}

                  {allAudioOptions.length === 0 ? (
                    fallbackAudioSource ? (
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-2xl border border-emerald-200 bg-emerald-50/50 shadow-sm">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-black tracking-wide flex-shrink-0">
                            WAV PCM
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-bold uppercase text-slate-800">
                                Ekstrak Suara Saja
                              </span>
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                                <Music className="w-3 h-3" />
                                Diproses di Browser
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-600 mt-0.5">
                              {extractingAudio
                                ? extractAudioStatus || 'Memproses audio...'
                                : 'Otomatis memisahkan audio murni (.wav) dari stream video.'}
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={handleBrowserAudioExtract}
                          disabled={extractingAudio}
                          className="flex-shrink-0 inline-flex items-center justify-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white font-bold text-xs px-4 py-2.5 rounded-xl shadow-[0_3px_0_0_#047857] hover:translate-y-0.5 active:translate-y-1 active:shadow-none transition-all"
                        >
                          {extractingAudio ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>Mengekstrak...</span>
                            </>
                          ) : (
                            <>
                              <Download className="w-3.5 h-3.5" />
                              <span>Unduh Audio (.wav)</span>
                            </>
                          )}
                        </button>
                      </div>
                    ) : (
                      <p className="text-xs text-slate-500 text-center py-6">
                        Tidak ada format audio terpisah yang tersedia.
                      </p>
                    )
                  ) : displayedAudios.length === 0 ? (
                    <p className="text-xs text-slate-500 text-center py-6">
                      Tidak ada stream audio untuk filter format yang dipilih. Coba pilih &quot;Semua&quot;.
                    </p>
                  ) : (
                    displayedAudios.map((fmt, idx) => (
                      <div
                        key={fmt.id}
                        className={`flex items-center justify-between gap-3 p-3.5 rounded-2xl border transition-all hover:shadow-md hover:border-emerald-400 ${
                          idx % 2 === 0
                            ? 'bg-white border-slate-200/90'
                            : 'bg-emerald-50/75 border-emerald-200/70'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-black tracking-wide flex-shrink-0">
                            {fmt.qualityLabel}
                          </div>

                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-bold uppercase text-slate-700">
                                {fmt.container}
                              </span>
                              {idx === 0 && audioSort !== 'smallest' && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-extrabold bg-amber-100 text-amber-800 border border-amber-300">
                                  <Sparkles className="w-3 h-3" />
                                  {fmt.container === 'mp3'
                                    ? 'Default · Kualitas Terbaik'
                                    : 'Kualitas Terbaik'}
                                </span>
                              )}
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                                <Music className="w-3 h-3" />
                                {fmt.container === 'mp3' ? 'Musik MP3 · Siap Putar' : 'Audio Murni'}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-500 font-mono mt-0.5">
                              Ukuran: {fmt.sizeFormatted}
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => handleDownloadFormat(fmt)}
                          disabled={Boolean(activeDownload)}
                          className={`flex-shrink-0 inline-flex items-center gap-1.5 text-white font-bold text-xs px-4 py-2.5 rounded-xl transition-all ${
                            activeDownload?.formatId === fmt.id
                              ? 'bg-emerald-700 cursor-wait shadow-sm'
                              : activeDownload
                              ? 'bg-slate-300 text-slate-500 cursor-not-allowed shadow-none'
                              : 'bg-emerald-600 hover:bg-emerald-700 shadow-[0_3px_0_0_#047857] hover:translate-y-0.5 active:translate-y-1 active:shadow-none'
                          }`}
                        >
                          {activeDownload?.formatId === fmt.id ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>{activeDownload.progress}%</span>
                            </>
                          ) : (
                            <>
                              <Download className="w-3.5 h-3.5" />
                              <span>
                                {fmt.container === 'mp3' ? 'Unduh MP3' : 'Unduh Audio'}
                              </span>
                            </>
                          )}
                        </button>
                      </div>
                    ))
                  )}
                </>
              )}
            </div>
          </section>
        )}

        {/* Recent Lab History */}
        {labHistory.length > 0 && (
          <section className="w-full max-w-2xl mx-auto bg-white rounded-3xl border border-slate-200/80 shadow-sm p-5 sm:p-6">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2 text-xs sm:text-sm font-extrabold text-slate-800">
                <History className="w-4 h-4 text-blue-600" />
                <span>Riwayat Pencarian Lab ({labHistory.length})</span>
              </div>
              <button
                type="button"
                onClick={clearLabHistory}
                className="text-xs font-semibold text-slate-400 hover:text-red-600 inline-flex items-center gap-1 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Bersihkan</span>
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {labHistory.map((item) => (
                <button
                  key={item.videoId}
                  type="button"
                  onClick={() => {
                    setUrlInput(item.url);
                    handleAnalyzeUrl(item.url);
                  }}
                  className="text-left flex items-center gap-3 p-2.5 rounded-2xl border border-slate-200/70 bg-slate-50/70 hover:bg-blue-50/50 hover:border-blue-200 transition-all group"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={item.thumbnailUrl}
                    alt={item.title}
                    className="w-16 aspect-video object-cover rounded-xl flex-shrink-0 shadow-sm"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-bold text-slate-800 group-hover:text-blue-700 truncate">
                      {item.title}
                    </p>
                    <p className="text-[11px] text-slate-500 truncate">
                      {item.author}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          </section>
        )}
      </main>

      <BotBlockedModal
        isOpen={botBlockedOpen}
        onClose={() => setBotBlockedOpen(false)}
        message={botBlockedMsg}
        isRateLimit={isRateLimit}
      />

      <Footer />
    </div>
  );
}
