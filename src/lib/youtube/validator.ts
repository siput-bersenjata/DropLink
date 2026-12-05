/**
 * Strict YouTube URL Validator & Video ID Extractor
 * Prevents SSRF by validating hostnames and extracting exact 11-char video IDs.
 */

const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;

export interface ParsedYouTubeUrl {
  valid: boolean;
  videoId?: string;
  normalizedUrl?: string;
  error?: string;
}

export function extractYouTubeVideoId(rawUrl: string): ParsedYouTubeUrl {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, error: 'Tautan YouTube tidak boleh kosong.' };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'Tautan YouTube tidak boleh kosong.' };
  }

  // Allow direct 11-char video ID if pasted directly
  if (VIDEO_ID_REGEX.test(trimmed)) {
    return {
      valid: true,
      videoId: trimmed,
      normalizedUrl: `https://www.youtube.com/watch?v=${trimmed}`,
    };
  }

  let parsed: URL;
  try {
    const withProtocol =
      trimmed.startsWith('http://') || trimmed.startsWith('https://')
        ? trimmed
        : `https://${trimmed}`;
    parsed = new URL(withProtocol);
  } catch {
    return { valid: false, error: 'Format tautan YouTube tidak valid.' };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(hostname)) {
    return {
      valid: false,
      error: 'Hanya tautan resmi YouTube (youtube.com / youtu.be) yang didukung.',
    };
  }

  let videoId: string | null = null;

  if (hostname === 'youtu.be' || hostname === 'www.youtu.be') {
    const segments = parsed.pathname.split('/').filter(Boolean);
    videoId = segments[0] || null;
  } else {
    // Standard /watch?v=ID
    videoId = parsed.searchParams.get('v');

    // Support /shorts/ID, /embed/ID, /live/ID
    if (!videoId) {
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (
        segments.length >= 2 &&
        (segments[0] === 'shorts' ||
          segments[0] === 'embed' ||
          segments[0] === 'live' ||
          segments[0] === 'v')
      ) {
        videoId = segments[1];
      }
    }
  }

  if (!videoId || !VIDEO_ID_REGEX.test(videoId)) {
    return {
      valid: false,
      error: 'ID video YouTube tidak ditemukan pada tautan tersebut.',
    };
  }

  return {
    valid: true,
    videoId,
    normalizedUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

export function sanitizeDownloadFilename(title: string, ext: string): string {
  const cleaned = (title || 'youtube_media')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  const safeBase = cleaned || 'youtube_media';
  const safeExt = ext.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'mp4';
  return `${safeBase}.${safeExt}`;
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
