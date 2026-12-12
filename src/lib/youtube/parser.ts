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
  source: 'ytdl' | 'invidious' | 'piped' | 'railway-worker';
  deliveryMode?: 'server-proxy' | 'direct-browser';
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
  engineUsed:
    | 'ytdl'
    | 'invidious-fallback'
    | 'piped-fallback'
    | 'hybrid-cloud'
    | 'browser-direct'
    | 'railway-worker';
}

export function safeFormatSize(rawLength: unknown): {
  sizeNum?: number;
  sizeFormatted: string;
} {
  const n = Number(rawLength);
  if (Number.isFinite(n) && n > 0) {
    return { sizeNum: n, sizeFormatted: formatBytes(n) };
  }
  return { sizeNum: undefined, sizeFormatted: 'Ukuran dinamis' };
}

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

export type VideoSortOrder = 'best' | 'smallest';
export type AudioSortOrder = 'best' | 'by_format' | 'smallest';
export type AudioFormatFilter = 'all' | 'mp3' | 'm4a' | 'webm';

/**
 * Generates virtual MP3 (320 kbps & 192 kbps) options backed by the highest-bitrate
 * extracted audio stream so users get MP3 at the top alongside original M4A/WEBM formats.
 */
export function buildAudioOptionsWithMp3(
  audioFormats: YouTubeFormatOption[],
  durationSeconds = 0,
  fallbackVideoFormats?: YouTubeFormatOption[]
): YouTubeFormatOption[] {
  const hasExistingMp3 = audioFormats.some(
    (f) => f.container.toLowerCase() === 'mp3'
  );
  if (hasExistingMp3) return [...audioFormats];

  const nativeAudios = audioFormats
    .filter((f) => f.container.toLowerCase() !== 'mp3' && Boolean(f.directUrl))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

  const bestSource =
    nativeAudios[0] ||
    fallbackVideoFormats?.find((v) => v.hasAudio && Boolean(v.directUrl));

  if (!bestSource) return [...audioFormats];

  const mp3Presets = [320, 192].map((bitrate): YouTubeFormatOption => {
    const estBytes =
      durationSeconds > 0
        ? Math.round(((bitrate * 1000) / 8) * durationSeconds)
        : undefined;
    return {
      id: `mp3_${bitrate}_${bestSource.id}`,
      type: 'audio',
      qualityLabel: `${bitrate} kbps`,
      container: 'mp3',
      hasAudio: true,
      hasVideo: false,
      bitrate,
      contentLength: estBytes,
      sizeFormatted: estBytes ? `~${formatBytes(estBytes)}` : 'Konversi MP3',
      codec: 'MP3 (LAME)',
      directUrl: bestSource.directUrl,
      source: bestSource.source,
      deliveryMode: bestSource.deliveryMode,
    };
  });

  return [...mp3Presets, ...audioFormats];
}

function parseResolutionNumber(label: string): number {
  const match = label.match(/(\d+)p/);
  return match ? parseInt(match[1], 10) : 0;
}

export function getFilteredAndSortedVideos(
  formats: YouTubeFormatOption[],
  sortOrder: VideoSortOrder = 'best'
): YouTubeFormatOption[] {
  const copy = [...formats];
  copy.sort((a, b) => {
    const resA = parseResolutionNumber(a.qualityLabel);
    const resB = parseResolutionNumber(b.qualityLabel);
    if (sortOrder === 'smallest') {
      if (resA !== resB) return resA - resB;
      return (a.contentLength || 0) - (b.contentLength || 0);
    }
    // 'best'
    if (resB !== resA) return resB - resA;
    if (a.hasAudio !== b.hasAudio) return a.hasAudio ? -1 : 1;
    return (b.contentLength || 0) - (a.contentLength || 0);
  });
  return copy;
}

export function getFilteredAndSortedAudios(
  formats: YouTubeFormatOption[],
  formatFilter: AudioFormatFilter = 'all',
  sortOrder: AudioSortOrder = 'best'
): YouTubeFormatOption[] {
  const filtered =
    formatFilter === 'all'
      ? [...formats]
      : formats.filter((f) => f.container.toLowerCase() === formatFilter);

  filtered.sort((a, b) => {
    const brA = a.bitrate || 0;
    const brB = b.bitrate || 0;

    const isMp3A = a.container.toLowerCase() === 'mp3';
    const isMp3B = b.container.toLowerCase() === 'mp3';

    if (sortOrder === 'smallest') {
      if (brA !== brB) return brA - brB;
      return (a.contentLength || 0) - (b.contentLength || 0);
    }

    // Keep MP3 at the very top by default and when grouping by format
    if (isMp3A !== isMp3B) return isMp3A ? -1 : 1;

    if (sortOrder === 'by_format') {
      const fmtCompare = a.container.localeCompare(b.container);
      if (fmtCompare !== 0) return fmtCompare;
      if (brB !== brA) return brB - brA;
      return (b.contentLength || 0) - (a.contentLength || 0);
    }

    // 'best': highest bitrate at the very top (with MP3 first)
    if (brB !== brA) return brB - brA;
    if (a.container !== b.container) {
      return a.container === 'm4a' ? -1 : 1;
    }
    return (b.contentLength || 0) - (a.contentLength || 0);
  });

  return filtered;
}

export function deduplicateVideoFormats(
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

export function deduplicateAudioFormats(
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

export function parseInvidiousVideoData(
  data: any,
  videoId: string,
  deliveryMode: 'server-proxy' | 'direct-browser' = 'server-proxy'
): YouTubeVideoInfo {
  const rawVideos: YouTubeFormatOption[] = [];
  const rawAudios: YouTubeFormatOption[] = [];

  for (const s of data.formatStreams || []) {
    if (!s.url) continue;
    const { sizeNum, sizeFormatted } = safeFormatSize(s.clen);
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
      sizeFormatted,
      directUrl: s.url,
      source: 'invidious',
      deliveryMode,
    });
  }

  for (const s of data.adaptiveFormats || []) {
    if (!s.url) continue;
    const mimeType = String(s.type || '').toLowerCase();
    const { sizeNum, sizeFormatted } = safeFormatSize(s.clen);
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
        sizeFormatted,
        directUrl: s.url,
        source: 'invidious',
        deliveryMode,
      });
    } else if (mimeType.startsWith('audio/')) {
      // Skip non-default multi-language dubs if audioTrack metadata exists
      if (s.audioTrack && s.audioTrack.audioIsDefault === false) continue;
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
        sizeFormatted,
        directUrl: s.url,
        source: 'invidious',
        deliveryMode,
      });
    }
  }

  const videoFormats = deduplicateVideoFormats(rawVideos);
  const audioFormats = deduplicateAudioFormats(rawAudios);

  if (videoFormats.length === 0 && audioFormats.length === 0) {
    throw new Error('Empty formats');
  }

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
    engineUsed: deliveryMode === 'direct-browser' ? 'browser-direct' : 'invidious-fallback',
  };
}

export function parsePipedVideoData(
  data: any,
  videoId: string,
  deliveryMode: 'server-proxy' | 'direct-browser' = 'server-proxy'
): YouTubeVideoInfo {
  const rawVideos: YouTubeFormatOption[] = (data.videoStreams || [])
    .filter((s: any) => {
      if (!s.url) return false;
      const fmt = String(s.format || '').toUpperCase();
      const q = String(s.quality || '').toUpperCase();
      if (fmt === 'HLS' || q.includes('LBRY') || String(s.url).includes('.m3u8')) {
        return false;
      }
      return true;
    })
    .map((s: any, idx: number) => {
      const { sizeNum, sizeFormatted } = safeFormatSize(s.contentLength);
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
        sizeFormatted,
        codec: s.codec,
        directUrl: s.url,
        source: 'piped' as const,
        deliveryMode,
      };
    });

  const rawAudios: YouTubeFormatOption[] = (data.audioStreams || [])
    .filter((s: any) => Boolean(s.url))
    .map((s: any, idx: number) => {
      const { sizeNum, sizeFormatted } = safeFormatSize(s.contentLength);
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
        sizeFormatted,
        codec: s.codec,
        directUrl: s.url,
        source: 'piped' as const,
        deliveryMode,
      };
    });

  const videoFormats = deduplicateVideoFormats(rawVideos);
  const audioFormats = deduplicateAudioFormats(rawAudios);

  if (videoFormats.length === 0 && audioFormats.length === 0) {
    throw new Error('Empty Piped formats');
  }

  const durationSeconds = Number(data.duration || 0);
  return {
    videoId,
    title: data.title || 'Video YouTube',
    author: data.uploader || 'YouTube Channel',
    durationSeconds,
    durationFormatted: formatDuration(durationSeconds),
    thumbnailUrl:
      data.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    videoFormats,
    audioFormats,
    engineUsed: deliveryMode === 'direct-browser' ? 'browser-direct' : 'piped-fallback',
  };
}
