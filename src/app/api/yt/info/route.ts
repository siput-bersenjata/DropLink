import { NextResponse } from 'next/server';
import { extractYouTubeVideoId } from '@/lib/youtube/validator';
import {
  getYouTubeVideoInfo,
  YouTubeExtractionError,
} from '@/lib/youtube/extractor';
import { extractClientIp } from '@/lib/audit/device-logger';
import { checkRateLimit } from '@/lib/security/rate-limiter';
import { detectBot } from '@/lib/security/bot-detector';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { url, honeypot, timeTakenMs } = body;

    const ip = extractClientIp(request.headers);
    const userAgent = request.headers.get('user-agent') || '';

    // 1. Invisible Bot Detection
    const botCheck = detectBot({
      ip,
      userAgent,
      honeypot,
      timeTakenMs,
      headers: request.headers,
    });

    if (botCheck.isBot) {
      return NextResponse.json(
        {
          error: 'BOT_DETECTED',
          isBotBlocked: true,
          message:
            'Akses diblokir: Terdeteksi aktivitas bot atau script otomatis.',
        },
        { status: 403 }
      );
    }

    // 2. Rate limiting (30 requests/hour for Lab research)
    const rateCheck = checkRateLimit(`yt_${ip}`, 30, 60 * 60 * 1000);
    if (!rateCheck.allowed) {
      return NextResponse.json(
        {
          error: 'RATE_LIMIT_EXCEEDED',
          isBotBlocked: true,
          isRateLimit: true,
          message:
            'Batas permintaan Lab tercapai (maksimal 30 kali per jam). Silakan tunggu sebentar.',
        },
        { status: 429 }
      );
    }

    // 3. Validate YouTube URL
    const parsed = extractYouTubeVideoId(url);
    if (!parsed.valid || !parsed.videoId) {
      return NextResponse.json(
        { error: parsed.error || 'Tautan YouTube tidak valid.' },
        { status: 400 }
      );
    }

    // 4. Extract info & formats (Primary ytdl + Piped Fallback)
    const info = await getYouTubeVideoInfo(parsed.videoId);

    return NextResponse.json(info);
  } catch (error: any) {
    console.error('Error in /api/yt/info:', error);
    const debugLog = {
      timestamp: new Date().toISOString(),
      environment: process.env.VERCEL ? 'vercel-serverless' : 'local-node',
      region: process.env.VERCEL_REGION || 'local',
      videoId: error instanceof YouTubeExtractionError ? error.videoId : undefined,
      errorMessage: error?.message || String(error),
      attempts: error instanceof YouTubeExtractionError ? error.logs : [],
    };
    return NextResponse.json(
      {
        error:
          error?.message ||
          'Gagal memproses tautan YouTube. Silakan coba lagi.',
        debugLog,
      },
      { status: 500 }
    );
  }
}
