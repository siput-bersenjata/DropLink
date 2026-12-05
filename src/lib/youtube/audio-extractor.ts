/**
 * Client-side Audio Extractor Fallback
 * Decodes an MP4/WebM video stream in the browser using Web Audio API
 * and exports a clean PCM WAV audio file when direct audio-only streams
 * are restricted by YouTube on cloud datacenter IPs.
 */

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function encodeAudioBufferToWav(audioBuffer: AudioBuffer): Blob {
  const numChannels = Math.min(2, audioBuffer.numberOfChannels);
  const sampleRate = audioBuffer.sampleRate;
  const length = audioBuffer.length;
  const bytesPerSample = 2; // 16-bit PCM
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = length * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // RIFF header
  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, 'WAVE');

  // fmt chunk
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample

  // data chunk
  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(audioBuffer.getChannelData(ch));
  }

  let offset = 44;
  for (let i = 0; i < length; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, channels[ch][i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export async function extractAudioFromVideoProxy(
  downloadProxyUrl: string,
  filenameBase: string,
  onProgress?: (status: string) => void
): Promise<void> {
  onProgress?.('Mengunduh stream media dari server...');
  const res = await fetch(downloadProxyUrl);
  if (!res.ok) {
    throw new Error(`Gagal mengunduh stream media (Status: ${res.status}).`);
  }

  const arrayBuffer = await res.arrayBuffer();
  onProgress?.('Mengekstrak trek audio di browser...');

  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();

  try {
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    onProgress?.('Mengonversi ke file audio (.wav)...');
    const wavBlob = encodeAudioBufferToWav(audioBuffer);

    const safeName = (filenameBase || 'youtube_audio')
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
      .trim()
      .slice(0, 100);

    const blobUrl = URL.createObjectURL(wavBlob);
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = `${safeName || 'youtube_audio'}.wav`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
  } finally {
    await ctx.close().catch(() => {});
  }
}
