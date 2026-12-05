import { NextResponse } from 'next/server';
import { isAllowedStreamHost } from '@/lib/youtube/extractor';
import { sanitizeDownloadFilename } from '@/lib/youtube/validator';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const streamUrl = searchParams.get('streamUrl');
    const title = searchParams.get('title') || 'youtube_media';
    const ext = searchParams.get('ext') || 'mp4';

    if (!streamUrl || !isAllowedStreamHost(streamUrl)) {
      return NextResponse.json(
        { error: 'Sumber stream tidak valid atau tidak diizinkan.' },
        { status: 400 }
      );
    }

    const upstreamHeaders: HeadersInit = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    };

    const rangeHeader = request.headers.get('range');
    if (rangeHeader) {
      upstreamHeaders['Range'] = rangeHeader;
    }

    const upstreamRes = await fetch(streamUrl, {
      headers: upstreamHeaders,
    });

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      return NextResponse.json(
        {
          error: `Gagal mengunduh stream media (Status: ${upstreamRes.status}). Link stream mungkin sudah kedaluwarsa, silakan klik Proses ulang.`,
        },
        { status: 502 }
      );
    }

    const safeFilename = sanitizeDownloadFilename(title, ext);
    const responseHeaders = new Headers();

    const contentType =
      upstreamRes.headers.get('content-type') ||
      (ext === 'm4a'
        ? 'audio/mp4'
        : ext === 'webm'
        ? 'video/webm'
        : 'video/mp4');

    responseHeaders.set('Content-Type', contentType);
    responseHeaders.set(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(safeFilename)}"; filename*=UTF-8''${encodeURIComponent(safeFilename)}`
    );

    const contentLength = upstreamRes.headers.get('content-length');
    if (contentLength) {
      responseHeaders.set('Content-Length', contentLength);
    }

    const contentRange = upstreamRes.headers.get('content-range');
    if (contentRange) {
      responseHeaders.set('Content-Range', contentRange);
    }

    responseHeaders.set('Accept-Ranges', 'bytes');
    responseHeaders.set('Cache-Control', 'no-store');

    return new NextResponse(upstreamRes.body, {
      status: upstreamRes.status === 206 ? 206 : 200,
      headers: responseHeaders,
    });
  } catch (error: any) {
    console.error('Error in /api/yt/download:', error);
    return NextResponse.json(
      { error: 'Terjadi kesalahan saat mengalirkan unduhan media.' },
      { status: 500 }
    );
  }
}
