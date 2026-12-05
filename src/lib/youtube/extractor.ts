import { Ytdl, Client, DEFAULT_CLIENTS } from '@distube/ytdl-core';
import { formatBytes } from '@/lib/validation/file-validator';

export interface YouTubeFormatOption {
  id: string;
  itag?: number;
  type: 'video' | 'audio';
  qualityLabel: string;
  container: string;
  hasAudio: boolean;
  hasVideo: boolean;
  bitrate?: number;
  contentLength?: number;
  sizeFormatted: string;
  codec?: string;
  directUrl: string;
  source: 'ytdl' | 'invidious' | 'piped';
}

export interface YouTubeVideoInfo {
  videoId: string;
  title: string;
  author: string;
  durationSeconds: number;
  durationFormatted: string;
  thumbnailUrl: string;
  videoFormats: YouTubeFormatOption[];
  audioFormats: YouTubeFormatOption[];
  engineUsed: 'ytdl' | 'invidious-fallback' | 'piped-fallback';
}

const STATIC_INVIDIOUS_INSTANCES = [
  'https://yt.chocolatemoo53.com',
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
];

const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://api.piped.private.coffee',
];

export function formatDuration(seconds: number): string {
  if (!seconds || seconds <= 0 || !Number.isFinite(seconds)) return '0:00';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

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

function parseResolutionNumber(label: string): number {
  const match = label.match(/(\d+)p/);
  return match ? parseInt(match[1], 10) : 0;
}

function deduplicateVideoFormats(
  formats: YouTubeFormatOption[]
): YouTubeFormatOption[] {
  const map = new Map<string, YouTubeFormatOption>();

  for (const fmt of formats) {
    const key = `${fmt.qualityLabel}_${fmt.hasAudio ? 'av' : 'v'}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, fmt);
    } else if (fmt.container === 'mp4' && existing.container !== 'mp4') {
      map.set(key, fmt);
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    const resDiff =
      parseResolutionNumber(b.qualityLabel) - parseResolutionNumber(a.qualityLabel);
    if (resDiff !== 0) return resDiff;
    if (a.hasAudio !== b.hasAudio) return a.hasAudio ? -1 : 1;
    return 0;
  });
}

function deduplicateAudioFormats(
  formats: YouTubeFormatOption[]
): YouTubeFormatOption[] {
  const map = new Map<string, YouTubeFormatOption>();

  for (const fmt of formats) {
    const bitrateKey = fmt.bitrate ? `${Math.round(fmt.bitrate)}kbps` : fmt.qualityLabel;
    const key = `${bitrateKey}_${fmt.container}`;
    if (!map.has(key)) {
      map.set(key, fmt);
    }
  }

  return Array.from(map.values()).sort(
    (a, b) => (b.bitrate || 0) - (a.bitrate || 0)
  );
}

async function extractViaYtdl(videoId: string): Promise<YouTubeVideoInfo> {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const ytdlClient = new Ytdl({
    clients: [Client.VisionOS, Client.WebEmbedded, Client.Tv, ...DEFAULT_CLIENTS],
  });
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
    if (!f.url) continue;
    const sizeNum = f.contentLength ? Number(f.contentLength) : undefined;
    const sizeFormatted = sizeNum ? formatBytes(sizeNum) : 'Estimasi dinamis';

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
      });
    } else if (f.hasAudio && !f.hasVideo) {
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

async function getDynamicInvidiousInstances(): Promise<string[]> {
  const candidates = [...STATIC_INVIDIOUS_INSTANCES];
  try {
    const res = await fetch(
      'https://api.invidious.io/instances.json?sort_by=health',
      { signal: AbortSignal.timeout(3000) }
    );
    if (res.ok) {
      const list = await res.json();
      if (Array.isArray(list)) {
        for (const entry of list) {
          if (Array.isArray(entry) && entry[1]?.type === 'https' && entry[1]?.api === true) {
            const url = `https://${entry[0]}`;
            if (!candidates.includes(url)) {
              candidates.push(url);
            }
          }
          if (candidates.length >= 8) break;
        }
      }
    }
  } catch {
    // Ignore directory fetch error, use static list
  }
  return candidates;
}

async function extractViaInvidiousFallback(
  videoId: string
): Promise<YouTubeVideoInfo> {
  const instances = await getDynamicInvidiousInstances();
  let lastError: Error | null = null;

  for (const instance of instances) {
    try {
      const res = await fetch(`${instance}/api/v1/videos/${videoId}`, {
        signal: AbortSignal.timeout(5000),
        headers: { Accept: 'application/json' },
      });

      if (!res.ok) continue;
      const data = await res.json();
      if (data.error || (!data.formatStreams && !data.adaptiveFormats)) continue;

      const rawVideos: YouTubeFormatOption[] = [];
      const rawAudios: YouTubeFormatOption[] = [];

      // 1. Progressive formatStreams (Video + Audio merged)
      for (const s of data.formatStreams || []) {
        if (!s.url) continue;
        const sizeNum = s.clen ? Number(s.clen) : undefined;
        const container = (s.container || 'mp4').toLowerCase();
        rawVideos.push({
          id: `inv_p_${s.itag || rawVideos.length}`,
          itag: s.itag ? Number(s.itag) : undefined,
          type: 'video',
          qualityLabel: s.qualityLabel || s.quality || '360p',
          container: container.includes('webm') ? 'webm' : 'mp4',
          hasAudio: true,
          hasVideo: true,
          contentLength: sizeNum,
          sizeFormatted: sizeNum ? formatBytes(sizeNum) : 'Estimasi dinamis',
          directUrl: s.url,
          source: 'invidious',
        });
      }

      // 2. Adaptive formats (High-res Video-Only + Audio-Only)
      for (const s of data.adaptiveFormats || []) {
        if (!s.url) continue;
        const mimeType = String(s.type || '').toLowerCase();
        const sizeNum = s.clen ? Number(s.clen) : undefined;
        const container = (
          s.container ||
          (mimeType.includes('webm') ? 'webm' : mimeType.includes('audio') ? 'm4a' : 'mp4')
        ).toLowerCase();

        if (mimeType.startsWith('video/')) {
          rawVideos.push({
            id: `inv_a_${s.itag || rawVideos.length}`,
            itag: s.itag ? Number(s.itag) : undefined,
            type: 'video',
            qualityLabel: s.qualityLabel || s.resolution || '720p',
            container: container.includes('webm') ? 'webm' : 'mp4',
            hasAudio: false,
            hasVideo: true,
            contentLength: sizeNum,
            sizeFormatted: sizeNum ? formatBytes(sizeNum) : 'Estimasi dinamis',
            directUrl: s.url,
            source: 'invidious',
          });
        } else if (mimeType.startsWith('audio/')) {
          const bitrate = s.bitrate ? Math.round(Number(s.bitrate) / 1000) : 128;
          rawAudios.push({
            id: `inv_aud_${s.itag || rawAudios.length}`,
            itag: s.itag ? Number(s.itag) : undefined,
            type: 'audio',
            qualityLabel: `${bitrate} kbps`,
            container: container.includes('webm') ? 'webm' : 'm4a',
            hasAudio: true,
            hasVideo: false,
            bitrate,
            contentLength: sizeNum,
            sizeFormatted: sizeNum ? formatBytes(sizeNum) : 'Estimasi dinamis',
            directUrl: s.url,
            source: 'invidious',
          });
        }
      }

      const videoFormats = deduplicateVideoFormats(rawVideos);
      const audioFormats = deduplicateAudioFormats(rawAudios);

      if (videoFormats.length === 0 && audioFormats.length === 0) continue;

      const durationSeconds = Number(data.lengthSeconds || 0);
      const thumbnails = data.videoThumbnails || [];
      const bestThumb =
        thumbnails.find((t: any) => t.quality === 'maxresdefault')?.url ||
        thumbnails.find((t: any) => t.quality === 'high')?.url ||
        thumbnails[0]?.url ||
        `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

      return {
        videoId,
        title: data.title || 'Video YouTube',
        author: data.author || 'YouTube Channel',
        durationSeconds,
        durationFormatted: formatDuration(durationSeconds),
        thumbnailUrl: bestThumb,
        videoFormats,
        audioFormats,
        engineUsed: 'invidious-fallback',
      };
    } catch (err: any) {
      lastError = err;
    }
  }

  throw lastError || new Error('Instance Invidious fallback tidak merespons.');
}

async function extractViaPipedFallback(
  videoId: string
): Promise<YouTubeVideoInfo> {
  let lastError: Error | null = null;

  for (const instance of PIPED_INSTANCES) {
    try {
      const res = await fetch(`${instance}/streams/${videoId}`, {
        signal: AbortSignal.timeout(4000),
        headers: {
          Accept: 'application/json',
        },
      });

      if (!res.ok) continue;
      const data = await res.json();
      if (data.error || (!data.videoStreams && !data.audioStreams)) continue;

      const rawVideos: YouTubeFormatOption[] = (data.videoStreams || [])
        .filter((s: any) => Boolean(s.url))
        .map((s: any, idx: number) => {
          const sizeNum = s.contentLength ? Number(s.contentLength) : undefined;
          const container = (s.format || 'MPEG_4').toLowerCase().includes('webm')
            ? 'webm'
            : 'mp4';
          return {
            id: `piped_v_${idx}`,
            type: 'video' as const,
            qualityLabel: s.quality || `${s.height || 360}p`,
            container,
            hasAudio: !Boolean(s.videoOnly),
            hasVideo: true,
            contentLength: sizeNum,
            sizeFormatted: sizeNum ? formatBytes(sizeNum) : 'Ukuran dinamis',
            codec: s.codec,
            directUrl: s.url,
            source: 'piped' as const,
          };
        });

      const rawAudios: YouTubeFormatOption[] = (data.audioStreams || [])
        .filter((s: any) => Boolean(s.url))
        .map((s: any, idx: number) => {
          const sizeNum = s.contentLength ? Number(s.contentLength) : undefined;
          const bitrate = s.bitrate ? Math.round(Number(s.bitrate) / 1000) : 128;
          const container = (s.format || 'M4A').toLowerCase().includes('webm')
            ? 'webm'
            : 'm4a';
          return {
            id: `piped_a_${idx}`,
            type: 'audio' as const,
            qualityLabel: `${bitrate} kbps`,
            container,
            hasAudio: true,
            hasVideo: false,
            bitrate,
            contentLength: sizeNum,
            sizeFormatted: sizeNum ? formatBytes(sizeNum) : 'Ukuran dinamis',
            codec: s.codec,
            directUrl: s.url,
            source: 'piped' as const,
          };
        });

      const videoFormats = deduplicateVideoFormats(rawVideos);
      const audioFormats = deduplicateAudioFormats(rawAudios);

      if (videoFormats.length === 0 && audioFormats.length === 0) continue;

      const durationSeconds = Number(data.duration || 0);
      return {
        videoId,
        title: data.title || 'Video YouTube',
        author: data.uploader || 'YouTube Channel',
        durationSeconds,
        durationFormatted: formatDuration(durationSeconds),
        thumbnailUrl:
          data.thumbnailUrl ||
          `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        videoFormats,
        audioFormats,
        engineUsed: 'piped-fallback',
      };
    } catch (err: any) {
      lastError = err;
    }
  }

  throw lastError || new Error('Semua engine ekstraksi fallback sedang sibuk.');
}

export async function getYouTubeVideoInfo(
  videoId: string
): Promise<YouTubeVideoInfo> {
  try {
    return await extractViaYtdl(videoId);
  } catch (ytdlErr) {
    console.warn('Primary ytdl extraction failed, trying Invidious fallback:', ytdlErr);
    try {
      return await extractViaInvidiousFallback(videoId);
    } catch (invErr) {
      console.warn('Invidious fallback failed, trying Piped fallback:', invErr);
      try {
        return await extractViaPipedFallback(videoId);
      } catch (fallbackErr) {
        console.error('All YouTube extraction engines failed:', fallbackErr);
        const oembed = await fetchOEmbedMetadata(videoId);
        if (oembed) {
          throw new Error(
            `Video "${oembed.title}" ditemukan, namun semua server ekstraksi sedang dibatasi oleh YouTube saat ini. Coba lagi beberapa saat.`
          );
        }
        throw new Error(
          'Gagal mengambil informasi video YouTube. Pastikan link valid, video tidak bersifat privat, dan tidak dibatasi usia.'
        );
      }
    }
  }
}

export function isAllowedStreamHost(streamUrl: string): boolean {
  try {
    const parsed = new URL(streamUrl);
    const host = parsed.hostname.toLowerCase();
    return (
      host.endsWith('.googlevideo.com') ||
      host === 'googlevideo.com' ||
      host.includes('piped') ||
      host.includes('invidious') ||
      host.endsWith('.ggpht.com')
    );
  } catch {
    return false;
  }
}
