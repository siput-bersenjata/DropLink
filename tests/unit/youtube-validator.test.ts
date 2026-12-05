import { describe, it, expect } from 'vitest';
import {
  extractYouTubeVideoId,
  sanitizeDownloadFilename,
} from '@/lib/youtube/validator';
import {
  formatDuration,
  isAllowedStreamHost,
} from '@/lib/youtube/extractor';

describe('YouTube Validator & Helpers', () => {
  it('should extract video ID from standard watch URL', () => {
    const res = extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(res.valid).toBe(true);
    expect(res.videoId).toBe('dQw4w9WgXcQ');
  });

  it('should extract video ID from youtu.be short URL with params', () => {
    const res = extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?si=abc123');
    expect(res.valid).toBe(true);
    expect(res.videoId).toBe('dQw4w9WgXcQ');
  });

  it('should extract video ID from YouTube Shorts URL', () => {
    const res = extractYouTubeVideoId('https://www.youtube.com/shorts/abcdefghijk');
    expect(res.valid).toBe(true);
    expect(res.videoId).toBe('abcdefghijk');
  });

  it('should reject non-YouTube URLs (SSRF prevention)', () => {
    const res = extractYouTubeVideoId('https://evil.com/watch?v=dQw4w9WgXcQ');
    expect(res.valid).toBe(false);
    expect(res.error).toContain('tautan resmi YouTube');
  });

  it('should reject empty or malformed URLs', () => {
    expect(extractYouTubeVideoId('').valid).toBe(false);
    expect(extractYouTubeVideoId('not a url').valid).toBe(false);
  });

  it('should sanitize download filenames safely', () => {
    expect(sanitizeDownloadFilename('Video: Test / Lab? *2026*', 'mp4')).toBe(
      'Video Test Lab 2026.mp4'
    );
    expect(sanitizeDownloadFilename('', 'm4a')).toBe('youtube_media.m4a');
  });

  it('should format duration correctly', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(65)).toBe('1:05');
    expect(formatDuration(3661)).toBe('1:01:01');
  });

  it('should allow only trusted stream hosts for proxy', () => {
    expect(
      isAllowedStreamHost('https://rr3---sn-4g5e6nsz.googlevideo.com/videoplayback?id=1')
    ).toBe(true);
    expect(isAllowedStreamHost('https://pipedproxy-fra.kavin.rocks/videoplayback')).toBe(
      true
    );
    expect(isAllowedStreamHost('http://127.0.0.1:8080/secret')).toBe(false);
    expect(isAllowedStreamHost('https://169.254.169.254/latest/meta-data')).toBe(false);
  });
});
