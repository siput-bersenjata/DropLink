import { describe, it, expect } from 'vitest';
import {
  extractClipboardFiles,
  normalizePastedFile,
  mergeIntoSelection,
  extensionFromMimeType,
  fileKey,
} from '@/lib/paste/clipboard';

// --- helpers to build minimal DataTransfer mocks (node env has no DOM) ---

function makeFileList(files: File[]): FileList {
  const list: any = {
    length: files.length,
    item: (i: number) => files[i] ?? null,
  };
  files.forEach((f, i) => {
    list[i] = f;
  });
  return list as FileList;
}

interface MockItem {
  kind: string;
  type?: string;
  getAsFile: () => File | null;
}

function makeDataTransfer(opts: { files?: File[]; items?: MockItem[] }): DataTransfer {
  return {
    files: makeFileList(opts.files ?? []),
    items: (opts.items ?? []) as unknown as DataTransferItemList,
  } as unknown as DataTransfer;
}

function pngFile(name = 'image.png', size = 8): File {
  return new File([new Uint8Array(size)], name, { type: 'image/png' });
}

// ---------------------------------------------------------------------------

describe('extractClipboardFiles', () => {
  it('returns [] for null clipboardData', () => {
    expect(extractClipboardFiles(null)).toEqual([]);
  });

  it('returns [] when nothing file-like is pasted (plain text)', () => {
    const dt = makeDataTransfer({
      files: [],
      items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
    });
    expect(extractClipboardFiles(dt)).toEqual([]);
  });

  it('reads files from DataTransfer.files', () => {
    const a = new File([new Uint8Array(3)], 'a.pdf', { type: 'application/pdf' });
    const b = pngFile('shot.png', 5);
    const dt = makeDataTransfer({ files: [a, b] });
    const out = extractClipboardFiles(dt);
    expect(out).toHaveLength(2);
    expect(out[0].name).toBe('a.pdf');
    expect(out[1].name).toBe('shot.png');
  });

  it('falls back to DataTransfer.items kind=file (screenshots / image paste)', () => {
    const img = pngFile('', 12);
    const dt = makeDataTransfer({
      files: [],
      items: [
        { kind: 'string', type: 'text/html', getAsFile: () => null },
        { kind: 'file', type: 'image/png', getAsFile: () => img },
      ],
    });
    const out = extractClipboardFiles(dt);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(img);
  });

  it('ignores null results from getAsFile', () => {
    const dt = makeDataTransfer({
      files: [],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => null }],
    });
    expect(extractClipboardFiles(dt)).toEqual([]);
  });

  it('prefers DataTransfer.files and does not double-count items', () => {
    const img = pngFile('image.png', 10);
    const dt = makeDataTransfer({
      files: [img],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => img }],
    });
    expect(extractClipboardFiles(dt)).toHaveLength(1);
  });

  it('de-duplicates identical entries within a single paste', () => {
    const a = new File([new Uint8Array(4)], 'x.png', { type: 'image/png', lastModified: 123 });
    const aDup = new File([new Uint8Array(4)], 'x.png', { type: 'image/png', lastModified: 123 });
    const dt = makeDataTransfer({ files: [a, aDup] });
    expect(extractClipboardFiles(dt)).toHaveLength(1);
  });
});

describe('extensionFromMimeType', () => {
  it('maps common image types', () => {
    expect(extensionFromMimeType('image/png')).toBe('png');
    expect(extensionFromMimeType('image/jpeg')).toBe('jpg');
    expect(extensionFromMimeType('image/webp')).toBe('webp');
    expect(extensionFromMimeType('image/gif')).toBe('gif');
    expect(extensionFromMimeType('image/svg+xml')).toBe('svg');
  });

  it('is case-insensitive and strips parameters', () => {
    expect(extensionFromMimeType('IMAGE/PNG')).toBe('png');
    expect(extensionFromMimeType('text/plain; charset=utf-8')).toBe('txt');
  });

  it('derives extension for unknown image subtypes', () => {
    expect(extensionFromMimeType('image/heic')).toBe('heic');
    expect(extensionFromMimeType('image/foo+xml')).toBe('fooxml');
  });

  it('maps document/archive types', () => {
    expect(extensionFromMimeType('application/pdf')).toBe('pdf');
    expect(extensionFromMimeType('application/zip')).toBe('zip');
  });

  it('falls back to bin', () => {
    expect(extensionFromMimeType(undefined)).toBe('bin');
    expect(extensionFromMimeType('')).toBe('bin');
    expect(extensionFromMimeType('application/x-unknown')).toBe('bin');
  });
});

describe('normalizePastedFile', () => {
  const TS = 1_700_000_000_000;

  it('returns a real file name unchanged (same reference)', () => {
    const f = new File([new Uint8Array(2)], 'report.pdf', { type: 'application/pdf' });
    expect(normalizePastedFile(f, 0, TS)).toBe(f);
  });

  it('generates a name for empty-named pasted screenshots', () => {
    const f = new File([new Uint8Array(2)], '', { type: 'image/png' });
    const out = normalizePastedFile(f, 3, TS);
    expect(out).not.toBe(f);
    expect(out.name).toBe(`pasted-image-${TS}-3.png`);
    expect(out.type).toBe('image/png');
  });

  it('renames generic clipboard image names but keeps extension', () => {
    const f = pngFile('image.png', 2);
    const out = normalizePastedFile(f, 0, TS);
    expect(out.name).toBe(`pasted-image-${TS}-0.png`);

    const jpeg = new File([new Uint8Array(2)], 'image.jpeg', { type: 'image/jpeg' });
    expect(normalizePastedFile(jpeg, 1, TS).name).toBe(`pasted-image-${TS}-1.jpeg`);
  });

  it('derives extension from MIME when there is no usable name/ext', () => {
    const f = new File([new Uint8Array(2)], '', { type: 'image/webp' });
    expect(normalizePastedFile(f, 0, TS).name).toBe(`pasted-image-${TS}-0.webp`);
  });

  it('uses "file" kind for non-image pasted data with no name', () => {
    const f = new File([new Uint8Array(2)], '', { type: 'application/pdf' });
    expect(normalizePastedFile(f, 0, TS).name).toBe(`pasted-file-${TS}-0.pdf`);
  });

  it('preserves file bytes and lastModified when renaming', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const f = new File([bytes], '', { type: 'image/png', lastModified: 999 });
    const out = normalizePastedFile(f, 0, TS);
    expect(out.lastModified).toBe(999);
    const buf = new Uint8Array(await out.arrayBuffer());
    expect(Array.from(buf)).toEqual([1, 2, 3, 4]);
  });
});

describe('mergeIntoSelection', () => {
  it('appends new files to existing selection', () => {
    const a = new File([new Uint8Array(1)], 'a.txt', { type: 'text/plain' });
    const b = new File([new Uint8Array(1)], 'b.txt', { type: 'text/plain' });
    const { combined, error } = mergeIntoSelection([a], [b]);
    expect(error).toBeUndefined();
    expect(combined.map((f) => f.name)).toEqual(['a.txt', 'b.txt']);
  });

  it('de-duplicates against already-staged files and within incoming', () => {
    const a = new File([new Uint8Array(1)], 'a.txt', { type: 'text/plain', lastModified: 1 });
    const aDup = new File([new Uint8Array(1)], 'a.txt', { type: 'text/plain', lastModified: 1 });
    const { combined } = mergeIntoSelection([a], [aDup, aDup]);
    expect(combined).toHaveLength(1);
  });

  it('rejects dangerous executables and leaves selection unchanged', () => {
    const a = new File([new Uint8Array(1)], 'a.txt', { type: 'text/plain' });
    const evil = new File([new Uint8Array(1)], 'virus.exe', { type: 'application/octet-stream' });
    const { combined, error } = mergeIntoSelection([a], [evil]);
    expect(error).toBeTruthy();
    expect(combined).toEqual([a]);
  });

  it('rejects when merged total exceeds 50MB', () => {
    const big = new File([new Uint8Array(1)], 'big.bin', { type: 'application/octet-stream' });
    Object.defineProperty(big, 'size', { value: 51 * 1024 * 1024 });
    const { combined, error } = mergeIntoSelection([], [big]);
    expect(error).toBeTruthy();
    expect(combined).toEqual([]);
  });

  it('keeps existing selection when invalid file is added', () => {
    const a = new File([new Uint8Array(1)], 'a.txt', { type: 'text/plain' });
    const empty = new File([new Uint8Array(0)], 'empty.txt', { type: 'text/plain' });
    const { combined, error } = mergeIntoSelection([a], [empty]);
    expect(error).toBeTruthy();
    expect(combined).toEqual([a]);
  });
});

describe('fileKey', () => {
  it('is stable for identical files and differs for different content metadata', () => {
    const a = new File([new Uint8Array(1)], 'a', { type: 'text/plain', lastModified: 1 });
    const aSame = new File([new Uint8Array(1)], 'a', { type: 'text/plain', lastModified: 1 });
    const b = new File([new Uint8Array(2)], 'a', { type: 'text/plain', lastModified: 1 });
    expect(fileKey(a)).toBe(fileKey(aSame));
    expect(fileKey(a)).not.toBe(fileKey(b));
  });
});

