import { Ytdl } from '@distube/ytdl-core';
import { isAllowedStreamHost } from './validator';
import {
  YouTubeFormatOption,
  YouTubeVideoInfo,
  safeFormatSize,
  formatDuration,
  deduplicateVideoFormats,
  deduplicateAudioFormats,
  parseInvidiousVideoData,
  parsePipedVideoData,
} from './parser';

export type { YouTubeFormatOption, YouTubeVideoInfo };
export { formatDuration, isAllowedStreamHost };

export interface EngineAttemptLog {
  engine: string;
  target?: string;
  status: 'ok' | 'failed';
  message: string;
  durationMs: number;
}

export class YouTubeExtractionError extends Error {
  public readonly logs: EngineAttemptLog[];
  public readonly videoId: string;

  constructor(message: string, videoId: string, logs: EngineAttemptLog[]) {
    super(message);
    this.name = 'YouTubeExtractionError';
    this.videoId = videoId;
    this.logs = logs;
  }
}

const STATIC_INVIDIOUS_INSTANCES = [
  'https://yt.chocolatemoo53.com',
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://invidious.privacyredirect.com',
];

const PIPED_INSTANCES = [
  'https://api.piped.private.coffee',
  'https://pipedapi.ducks.party',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
];

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export async function fetchOEmbedMetadata(videoId: string): Promise<{
  title: string;
  author: string;
  thumbnailUrl: string;
} | null> {
  try {
    const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const data = await res.json();
    return {
      title: data.title || 'Video YouTube',
      author: data.author_name || 'YouTube Channel',
      thumbnailUrl:
        data.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    };
  } catch {
    return null;
  }
}

async function extractViaYtdl(videoId: string): Promise<YouTubeVideoInfo> {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const ytdlClient = new Ytdl();
  const info = await ytdlClient.getInfo(url);

  const details = info.videoDetails;
  const durationSeconds = Number(details.lengthSeconds || 0);
  const thumbnails = details.thumbnails || [];
  const bestThumb =
    thumbnails[thumbnails.length - 1]?.url ||
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  const rawVideos: YouTubeFormatOption[] = [];
  const rawAudios: YouTubeFormatOption[] = [];

  for (const f of info.formats) {
    if (!f.url || f.isDrm || f.isOtf) continue;
    const { sizeNum, sizeFormatted } = safeFormatSize(f.contentLength);

    if (f.hasVideo) {
      const quality = f.qualityLabel || `${f.height || 360}p`;
      rawVideos.push({
        id: `ytdl_${f.itag}`,
        itag: f.itag,
        type: 'video',
        qualityLabel: quality,
        container: f.container || 'mp4',
        hasAudio: Boolean(f.hasAudio),
        hasVideo: true,
        contentLength: sizeNum,
        sizeFormatted,
        codec: f.videoCodec || undefined,
        directUrl: f.url,
        source: 'ytdl',
        deliveryMode: 'server-proxy',
      });
    } else if (f.hasAudio && !f.hasVideo) {
      if (f.audioTrack && !f.audioTrack.audioIsDefault) continue;
      if (f.isDrc) continue;
      const bitrate = f.audioBitrate || 128;
      const ext = f.container === 'mp4' ? 'm4a' : f.container || 'webm';
      rawAudios.push({
        id: `ytdl_${f.itag}`,
        itag: f.itag,
        type: 'audio',
        qualityLabel: `${bitrate} kbps`,
        container: ext,
        hasAudio: true,
        hasVideo: false,
        bitrate,
        contentLength: sizeNum,
        sizeFormatted,
        codec: f.audioCodec || undefined,
        directUrl: f.url,
        source: 'ytdl',
        deliveryMode: 'server-proxy',
      });
    }
  }

  const videoFormats = deduplicateVideoFormats(rawVideos);
  const audioFormats = deduplicateAudioFormats(rawAudios);

  if (videoFormats.length === 0 && audioFormats.length === 0) {
    throw new Error('Tidak ada stream yang dapat diekstrak dari ytdl.');
  }

  return {
    videoId,
    title: details.title || 'Video YouTube',
    author: details.author?.name || 'YouTube Channel',
    durationSeconds,
    durationFormatted: formatDuration(durationSeconds),
    thumbnailUrl: bestThumb,
    videoFormats,
    audioFormats,
    engineUsed: 'ytdl',
  };
}

async function fetchSingleInvidious(
  instance: string,
  videoId: string
): Promise<YouTubeVideoInfo> {
  const res = await fetch(`${instance}/api/v1/videos/${videoId}`, {
    signal: AbortSignal.timeout(7000),
    headers: {
      Accept: 'application/json',
      'User-Agent': BROWSER_UA,
    },
  });

  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (data.error || (!data.formatStreams && !data.adaptiveFormats)) {
    throw new Error(data.error || 'No streams');
  }

  return parseInvidiousVideoData(data, videoId, 'server-proxy');
}

async function extractViaInvidiousFallback(
  videoId: string
): Promise<YouTubeVideoInfo> {
  const instances = [...STATIC_INVIDIOUS_INSTANCES];

  try {
    return await Promise.any(
      instances.map((inst) => fetchSingleInvidious(inst, videoId))
    );
  } catch {
    const res = await fetch(
      'https://api.invidious.io/instances.json?sort_by=health',
      { signal: AbortSignal.timeout(3000) }
    );
    if (!res.ok) throw new Error('Invidious directory unavailable');
    const list = await res.json();
    const dynamicUrls: string[] = [];
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (Array.isArray(entry) && entry[1]?.type === 'https' && entry[1]?.api === true) {
          const url = `https://${entry[0]}`;
          if (!instances.includes(url)) dynamicUrls.push(url);
        }
        if (dynamicUrls.length >= 4) break;
      }
    }
    if (dynamicUrls.length === 0) throw new Error('No dynamic Invidious instances');
    return await Promise.any(
      dynamicUrls.map((inst) => fetchSingleInvidious(inst, videoId))
    );
  }
}

async function fetchSinglePiped(
  instance: string,
  videoId: string
): Promise<YouTubeVideoInfo> {
  const res = await fetch(`${instance}/streams/${videoId}`, {
    signal: AbortSignal.timeout(6000),
    headers: {
      Accept: 'application/json',
      'User-Agent': BROWSER_UA,
    },
  });

  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (data.error || (!data.videoStreams && !data.audioStreams)) {
    throw new Error(data.error || 'No streams');
  }

  return parsePipedVideoData(data, videoId, 'server-proxy');
}

async function extractViaPipedFallback(
  videoId: string
): Promise<YouTubeVideoInfo> {
  return await Promise.any(
    PIPED_INSTANCES.map((inst) => fetchSinglePiped(inst, videoId))
  );
}

const YT_WORKER_URL =
  process.env.NEXT_PUBLIC_YT_WORKER_URL ||
  'https://yt-worker-production-9bfefed0.up.railway.app';

async function extractViaRailwayWorker(videoId: string): Promise<YouTubeVideoInfo> {
  if (!YT_WORKER_URL) {
    throw new Error('Railway worker URL not configured');
  }
  const ytUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (process.env.YT_WORKER_SECRET) {
    headers['x-worker-secret'] = process.env.YT_WORKER_SECRET;
  }
  const res = await fetch(
    `${YT_WORKER_URL}/info?url=${encodeURIComponent(ytUrl)}`,
    {
      headers,
      signal: AbortSignal.timeout(12000),
    }
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${body ? `: ${body.slice(0, 140)}` : ''}`);
  }
  const data = await res.json();
  if (!data?.videoId || (!data.videoFormats?.length && !data.audioFormats?.length)) {
    throw new Error('Empty Railway worker formats');
  }
  return {
    ...data,
    engineUsed: 'railway-worker',
  };
}

export type ExtractionProgressCallback = (percent: number, message: string) => void;

export async function getYouTubeVideoInfo(
  videoId: string,
  onProgress?: ExtractionProgressCallback
): Promise<YouTubeVideoInfo> {
  const logs: EngineAttemptLog[] = [];

  if (YT_WORKER_URL) {
    onProgress?.(22, 'Mengekstrak via Server Anti-Blokir (PO-Token Engine)...');
    const tRw = Date.now();
    try {
      const rwInfo = await extractViaRailwayWorker(videoId);
      onProgress?.(95, 'Menyusun daftar resolusi video & audio...');
      return rwInfo;
    } catch (rwErr: any) {
      logs.push({
        engine: 'railway-worker',
        target: `${YT_WORKER_URL}/info`,
        status: 'failed',
        message: rwErr?.message || String(rwErr),
        durationMs: Date.now() - tRw,
      });
    }
  }

  onProgress?.(38, 'Menguji mesin ekstraksi cadangan (YouTube InnerTube)...');
  const t0 = Date.now();
  try {
    const info = await extractViaYtdl(videoId);
    onProgress?.(95, 'Menyusun daftar resolusi video & audio...');
    return info;
  } catch (ytdlErr: any) {
    const causeMsg = ytdlErr?.cause?.message
      ? ` [cause: ${ytdlErr.cause.message}]`
      : '';
    const attemptDetail = Array.isArray(ytdlErr?.attempts)
      ? ` [attempts: ${ytdlErr.attempts
          .map((a: any) => `${a.client}:${a.step}:${a.error?.message || a.code || 'err'}`)
          .join('; ')}]`
      : '';
    logs.push({
      engine: 'ytdl',
      target: 'youtube.com/youtubei',
      status: 'failed',
      message: `${ytdlErr?.message || String(ytdlErr)}${causeMsg}${attemptDetail}`,
      durationMs: Date.now() - t0,
    });
    console.warn('Primary ytdl extraction failed, trying cloud engines in parallel:', ytdlErr);

    onProgress?.(55, 'Mencoba server Invidious & Piped Cloud...');
    const tInv = Date.now();
    const tPiped = Date.now();

    const [invRes, pipedRes] = await Promise.allSettled([
      extractViaInvidiousFallback(videoId),
      extractViaPipedFallback(videoId),
    ]);

    if (invRes.status === 'rejected') {
      const reason = invRes.reason;
      const errMsg =
        reason instanceof AggregateError
          ? reason.errors.map((e: any) => e?.message || String(e)).join(' | ')
          : reason?.message || String(reason);
      logs.push({
        engine: 'invidious-fallback',
        target: STATIC_INVIDIOUS_INSTANCES.join(', '),
        status: 'failed',
        message: errMsg,
        durationMs: Date.now() - tInv,
      });
    } else {
      logs.push({
        engine: 'invidious-fallback',
        status: 'ok',
        message: `Found ${invRes.value.videoFormats.length} video, ${invRes.value.audioFormats.length} audio`,
        durationMs: Date.now() - tInv,
      });
    }

    if (pipedRes.status === 'rejected') {
      const reason = pipedRes.reason;
      const errMsg =
        reason instanceof AggregateError
          ? reason.errors.map((e: any) => e?.message || String(e)).join(' | ')
          : reason?.message || String(reason);
      logs.push({
        engine: 'piped-fallback',
        target: PIPED_INSTANCES.join(', '),
        status: 'failed',
        message: errMsg,
        durationMs: Date.now() - tPiped,
      });
    } else {
      logs.push({
        engine: 'piped-fallback',
        status: 'ok',
        message: `Found ${pipedRes.value.videoFormats.length} video, ${pipedRes.value.audioFormats.length} audio`,
        durationMs: Date.now() - tPiped,
      });
    }

    const invData = invRes.status === 'fulfilled' ? invRes.value : null;
    const pipedData = pipedRes.status === 'fulfilled' ? pipedRes.value : null;

    if (invData && pipedData) {
      const mergedVideos = deduplicateVideoFormats([
        ...pipedData.videoFormats,
        ...invData.videoFormats,
      ]);
      const mergedAudios = deduplicateAudioFormats([
        ...invData.audioFormats,
        ...pipedData.audioFormats,
      ]);

      return {
        ...invData,
        videoFormats: mergedVideos,
        audioFormats: mergedAudios,
        engineUsed: 'hybrid-cloud',
      };
    }

    if (invData) return invData;
    if (pipedData) return pipedData;

    const oembed = await fetchOEmbedMetadata(videoId);
    const msg = oembed
      ? `Video "${oembed.title}" ditemukan, namun semua server ekstraksi sedang dibatasi oleh YouTube saat ini. Coba lagi beberapa saat.`
      : 'Gagal mengambil informasi video YouTube. Pastikan link valid, video tidak bersifat privat, dan tidak dibatasi usia.';

    throw new YouTubeExtractionError(msg, videoId, logs);
  }
}
