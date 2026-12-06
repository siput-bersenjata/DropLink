import { describe, it, expect } from 'vitest';
import {
  extractYouTubeVideoId,
  sanitizeDownloadFilename,
} from '@/lib/youtube/validator';
import {
  formatDuration,
  isAllowedStreamHost,
} from '@/lib/youtube/extractor';
import {
  parseInvidiousVideoData,
  buildAudioOptionsWithMp3,
  getFilteredAndSortedVideos,
  getFilteredAndSortedAudios,
} from '@/lib/youtube/parser';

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

  it('should parse Invidious adaptive video and audio formats cleanly', () => {
    const mockData = {
      title: 'Test Video Lab',
      author: 'Lab Channel',
      lengthSeconds: 120,
      adaptiveFormats: [
        {
          itag: '137',
          type: 'video/mp4; codecs="avc1.640028"',
          qualityLabel: '1080p',
          container: 'mp4',
          clen: '10485760',
          url: 'https://rr1.googlevideo.com/videoplayback?itag=137',
        },
        {
          itag: '140',
          type: 'audio/mp4; codecs="mp4a.40.2"',
          container: 'm4a',
          bitrate: '129000',
          clen: '2097152',
          url: 'https://rr1.googlevideo.com/videoplayback?itag=140',
        },
      ],
    };

    const parsed = parseInvidiousVideoData(mockData, 'pc_19bqfRsg', 'direct-browser');
    expect(parsed.engineUsed).toBe('browser-direct');
    expect(parsed.videoFormats.length).toBe(1);
    expect(parsed.videoFormats[0].qualityLabel).toBe('1080p');
    expect(parsed.videoFormats[0].deliveryMode).toBe('direct-browser');
    expect(parsed.audioFormats.length).toBe(1);
    expect(parsed.audioFormats[0].qualityLabel).toBe('129 kbps');
  });

  it('should filter and sort video and audio formats with best quality on top', () => {
    const sampleVideos: any[] = [
      { id: 'v1', type: 'video', qualityLabel: '360p', container: 'mp4', hasAudio: true, hasVideo: true, contentLength: 100 },
      { id: 'v2', type: 'video', qualityLabel: '1080p', container: 'mp4', hasAudio: false, hasVideo: true, contentLength: 500 },
      { id: 'v3', type: 'video', qualityLabel: '720p', container: 'mp4', hasAudio: false, hasVideo: true, contentLength: 300 },
    ];
    expect(getFilteredAndSortedVideos(sampleVideos, 'best').map((v) => v.qualityLabel)).toEqual([
      '1080p',
      '720p',
      '360p',
    ]);
    expect(getFilteredAndSortedVideos(sampleVideos, 'smallest').map((v) => v.qualityLabel)).toEqual([
      '360p',
      '720p',
      '1080p',
    ]);

    const sampleAudios: any[] = [
      { id: 'a1', type: 'audio', qualityLabel: '50 kbps', container: 'webm', bitrate: 50, directUrl: 'https://rr1.googlevideo.com/a1', source: 'invidious' },
      { id: 'a2', type: 'audio', qualityLabel: '129 kbps', container: 'm4a', bitrate: 129, directUrl: 'https://rr1.googlevideo.com/a2', source: 'invidious' },
      { id: 'a3', type: 'audio', qualityLabel: '153 kbps', container: 'webm', bitrate: 153, directUrl: 'https://rr1.googlevideo.com/a3', source: 'invidious' },
    ];
    const withMp3 = buildAudioOptionsWithMp3(sampleAudios, 180);
    expect(withMp3.slice(0, 2).map((a) => `${a.container}:${a.bitrate}`)).toEqual([
      'mp3:320',
      'mp3:192',
    ]);
    expect(getFilteredAndSortedAudios(withMp3, 'all', 'best').map((a) => `${a.container}:${a.bitrate}`)).toEqual([
      'mp3:320',
      'mp3:192',
      'webm:153',
      'm4a:129',
      'webm:50',
    ]);
    expect(getFilteredAndSortedAudios(withMp3, 'mp3', 'best').map((a) => `${a.container}:${a.bitrate}`)).toEqual([
      'mp3:320',
      'mp3:192',
    ]);
    expect(getFilteredAndSortedAudios(sampleAudios, 'm4a', 'best').map((a) => a.container)).toEqual([
      'm4a',
    ]);
    expect(
      getFilteredAndSortedAudios(withMp3, 'all', 'by_format').map((a) => `${a.container}:${a.bitrate}`)
    ).toEqual(['mp3:320', 'mp3:192', 'm4a:129', 'webm:153', 'webm:50']);
  });
});
