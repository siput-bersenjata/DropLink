import { Ytdl } from '@distube/ytdl-core';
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
  source: 'ytdl' | 'piped';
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
  engineUsed: 'ytdl' | 'piped-fallback';
}

const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://api.piped.private.coffee',
  'https://pipedapi.in.projectsegfau.lt',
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
    // Prefer formats with audio first when resolutions match, otherwise sort by resolution desc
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

async function extractViaPipedFallback(
  videoId: string
): Promise<YouTubeVideoInfo> {
  let lastError: Error | null = null;

  for (const instance of PIPED_INSTANCES) {
    try {
      const res = await fetch(`${instance}/streams/${videoId}`, {
        signal: AbortSignal.timeout(5000),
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
    console.warn('Primary ytdl extraction failed, trying Piped fallback:', ytdlErr);
    try {
      return await extractViaPipedFallback(videoId);
    } catch (fallbackErr) {
      console.error('All YouTube extraction engines failed:', fallbackErr);
      // Try oEmbed at least to give clear context if video exists
      const oembed = await fetchOEmbedMetadata(videoId);
      if (oembed) {
        throw new Error(
          `Video "${oembed.title}" ditemukan, namun YouTube membatasi ekstraksi stream dari server cloud saat ini. Coba lagi beberapa saat.`
        );
      }
      throw new Error(
        'Gagal mengambil informasi video YouTube. Pastikan link valid, video tidak bersifat privat, dan tidak dibatasi usia.'
      );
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
