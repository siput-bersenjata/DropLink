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

export async function fetchYouTubeInfoFromBrowser(
  videoId: string
): Promise<{ info: YouTubeVideoInfo } | { error: string }> {
  const errors: string[] = [];

  // 1. Try CORS-enabled Invidious instances from the user's browser IP
  try {
    const info = await Promise.any(
      CORS_INVIDIOUS_INSTANCES.map((inst) =>
        tryInvidiousFromBrowser(inst, videoId).catch((err) => {
          errors.push(`invidious(${inst}): ${err?.message || String(err)}`);
          throw err;
        })
      )
    );
    return { info };
  } catch {
    // Continue to dynamic Invidious directory or Piped
  }

  // 2. Try Piped CORS instances from the user's browser IP
  try {
    const info = await Promise.any(
      CORS_PIPED_INSTANCES.map((inst) =>
        tryPipedFromBrowser(inst, videoId).catch((err) => {
          errors.push(`piped(${inst}): ${err?.message || String(err)}`);
          throw err;
        })
      )
    );
    return { info };
  } catch {
    // Both failed
  }

  return {
    error: errors.join(' | ') || 'Browser CORS fallback gagal.',
  };
}
