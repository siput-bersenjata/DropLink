'use client';

import {
  YouTubeVideoInfo,
  parseInvidiousVideoData,
  parsePipedVideoData,
} from './parser';

const CORS_INVIDIOUS_INSTANCES = [
  'https://yt.chocolatemoo53.com',
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
];

const CORS_PIPED_INSTANCES = [
  'https://api.piped.private.coffee',
  'https://pipedapi.ducks.party',
];

async function tryInvidiousFromBrowser(
  instance: string,
  videoId: string
): Promise<YouTubeVideoInfo> {
  const res = await fetch(`${instance}/api/v1/videos/${videoId}`, {
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${instance})`);
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return parseInvidiousVideoData(data, videoId, 'direct-browser');
}

async function tryPipedFromBrowser(
  instance: string,
  videoId: string
): Promise<YouTubeVideoInfo> {
  const res = await fetch(`${instance}/streams/${videoId}`, {
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${instance})`);
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return parsePipedVideoData(data, videoId, 'direct-browser');
}

async function getDynamicCorsInvidiousInstances(): Promise<string[]> {
  try {
    const res = await fetch(
      'https://api.invidious.io/instances.json?sort_by=health',
      { signal: AbortSignal.timeout(3500) }
    );
    if (!res.ok) return [];
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    return list
      .filter(
        (entry: any) =>
          Array.isArray(entry) &&
          entry[1]?.type === 'https' &&
          entry[1]?.api === true &&
          entry[1]?.cors === true
      )
      .map((entry: any) => `https://${entry[0]}`)
      .filter((u: string) => !CORS_INVIDIOUS_INSTANCES.includes(u))
      .slice(0, 4);
  } catch {
    return [];
  }
}

export async function fetchYouTubeInfoFromBrowser(
  videoId: string,
  onProgress?: (percent: number, message: string) => void
): Promise<{ info: YouTubeVideoInfo } | { error: string }> {
  const errors: string[] = [];
  const maxAttempts = 3;

  // Retry up to 3 times on Invidious CORS nodes (handles transient HTTP 500 cold-cache misses)
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    onProgress?.(
      62 + attempt * 8,
      attempt === 1
        ? 'Menghubungkan Browser Direct Bypass (Invidious CORS)...'
        : `Server cloud sibuk — mencoba ulang koneksi Invidious (${attempt}/${maxAttempts})...`
    );

    try {
      const info = await Promise.any(
        CORS_INVIDIOUS_INSTANCES.map((inst) =>
          tryInvidiousFromBrowser(inst, videoId).catch((err) => {
            errors.push(`invidious#${attempt}(${inst}): ${err?.message || String(err)}`);
            throw err;
          })
        )
      );
      onProgress?.(96, 'Menyusun daftar resolusi & audio...');
      return { info };
    } catch {
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 900));
      }
    }
  }

  // Try dynamic Invidious CORS instances + Piped CORS instances
  onProgress?.(88, 'Mencari node Invidious dinamis & Piped CORS...');
  const dynamicInstances = await getDynamicCorsInvidiousInstances();
  if (dynamicInstances.length > 0) {
    try {
      const info = await Promise.any(
        dynamicInstances.map((inst) =>
          tryInvidiousFromBrowser(inst, videoId).catch((err) => {
            errors.push(`invidious-dyn(${inst}): ${err?.message || String(err)}`);
            throw err;
          })
        )
      );
      onProgress?.(96, 'Menyusun daftar resolusi & audio...');
      return { info };
    } catch {
      // Fall through to Piped
    }
  }

  onProgress?.(92, 'Mencoba node cadangan Piped CORS...');
  try {
    const info = await Promise.any(
      CORS_PIPED_INSTANCES.map((inst) =>
        tryPipedFromBrowser(inst, videoId).catch((err) => {
          errors.push(`piped(${inst}): ${err?.message || String(err)}`);
          throw err;
        })
      )
    );
    onProgress?.(96, 'Menyusun daftar resolusi & audio...');
    return { info };
  } catch {
    // Failed all
  }

  return {
    error: errors.join(' | ') || 'Browser CORS fallback gagal.',
  };
}
