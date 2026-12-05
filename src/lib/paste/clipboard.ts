/**
 * Clipboard paste helpers (Ctrl+V / copy-paste support on the homepage).
 *
 * The browser exposes pasted payloads through `ClipboardEvent.clipboardData`
 * (a `DataTransfer`). Pasted *files* can show up in two places depending on
 * browser & payload kind:
 *   - `DataTransfer.files`  (FileList) — classic file paste
 *   - `DataTransfer.items`  (DataTransferItemList, kind === 'file') —
 *     screenshots, images copied from web pages, Safari image pastes, ...
 *
 * These helpers normalize that into a plain `File[]`, repair empty / generic
 * clipboard names, and merge pasted files into the current selection using the
 * app's existing validation rules. Everything here is pure & framework-free so
 * it can be unit tested.
 */

import { validateBatch, getFileExtension } from '@/lib/validation/file-validator';

/** MIME type -> filename extension, used to name pasted files that arrive
 *  without a usable filename (e.g. raw screenshots). */
const MIME_EXTENSION_MAP: Record<string, string> = {
  // Images
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
  'image/x-bmp': 'bmp',
  'image/ico': 'ico',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/tiff': 'tiff',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  // Video
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-msvideo': 'avi',
  'video/x-matroska': 'mkv',
  // Documents & archives
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/gzip': 'gz',
  'application/x-tar': 'tar',
};

/**
 * Names browsers/OSes auto-assign to pasted clipboard images (e.g. "image.png",
 * "image.jpeg", "screenshot.png", "Untitled.png"). These carry no real user
 * intent, so we replace them with a unique generated name. Real file names are
 * left untouched.
 */
const GENERIC_CLIPBOARD_NAME =
  /^(image|screenshot|screen\s?shot|untitled)([\s-]*\d+)?\.(png|jpe?g|gif|webp|bmp|svg|tiff?)$/i;

/** Best-effort filename extension for a MIME type. Never returns an empty
 *  string; falls back to `bin`. */
export function extensionFromMimeType(mimeType: string | undefined): string {
  if (!mimeType) return 'bin';
  const normalized = mimeType.toLowerCase().split(';')[0].trim();
  if (MIME_EXTENSION_MAP[normalized]) return MIME_EXTENSION_MAP[normalized];

  // image/xyz -> xyz (sanitized); other types -> bin
  if (normalized.startsWith('image/')) {
    const subtype = normalized.slice('image/'.length).replace(/[^a-z0-9]/g, '');
    return subtype || 'png';
  }
  return 'bin';
}

/** Stable identity key for de-duplication. */
export function fileKey(file: File): string {
  return `${file.name}|${file.size}|${file.type}|${file.lastModified}`;
}

/**
 * Extract pasted files from a `DataTransfer`, covering both `files` and
 * `items`, and de-duplicating across both sources. Returns `[]` when nothing
 * file-like was pasted (e.g. plain text) so callers can ignore the event.
 */
export function extractClipboardFiles(dataTransfer: DataTransfer | null): File[] {
  if (!dataTransfer) return [];

  const collected: File[] = [];
  const seen = new Set<string>();

  const pushUnique = (file: File | null | undefined) => {
    if (!file) return;
    const key = fileKey(file);
    if (seen.has(key)) return;
    seen.add(key);
    collected.push(file);
  };

  // 1) DataTransfer.files
  const dtFiles = dataTransfer.files;
  if (dtFiles && dtFiles.length > 0) {
    for (let i = 0; i < dtFiles.length; i++) {
      pushUnique(dtFiles.item ? dtFiles.item(i) : dtFiles[i]);
    }
  }

  // 2) DataTransfer.items (kind === 'file') — screenshots & image-only pastes
  if (collected.length === 0 && dataTransfer.items) {
    const items = dataTransfer.items;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item && item.kind === 'file') {
        pushUnique(item.getAsFile());
      }
    }
  }

  return collected;
}

/**
 * Repair a pasted file's name. Clipboard screenshots frequently arrive with an
 * empty name or a generic placeholder ("image.png"); those get a unique
 * generated name. Real names are returned unchanged.
 *
 * A *new* `File` is produced (same bytes, same type, same lastModified) when a
 * rename is needed.
 */
export function normalizePastedFile(file: File, index: number, timestamp: number): File {
  const rawName = (file.name || '').trim();
  const hasUsableName = rawName.length > 0;
  const isGenericClipboardName = !hasUsableName || GENERIC_CLIPBOARD_NAME.test(rawName);

  if (!isGenericClipboardName) return file;

  const isImage = (file.type || '').toLowerCase().startsWith('image/');
  const kind = isImage ? 'image' : 'file';

  // Preserve an existing extension when renaming; otherwise derive from MIME.
  const ext =
    (hasUsableName ? getFileExtension(rawName) : '') ||
    extensionFromMimeType(file.type);

  const generatedName = `pasted-${kind}-${timestamp}-${index}.${ext}`;

  return new File([file], generatedName, {
    type: file.type || 'application/octet-stream',
    lastModified: file.lastModified || timestamp,
  });
}

export interface MergeSelectionResult {
  /** Selection to use. Equals `prev` (unchanged) when `error` is set. */
  combined: File[];
  /** Validation error, if the merged selection would be invalid. */
  error?: string;
}

/**
 * Merge pasted/added files into the current selection:
 *  - de-duplicate against already-staged files and within `incoming`
 *  - validate the *whole* merged batch with the app's existing `validateBatch`
 *  - on invalid, return `prev` unchanged plus a human-readable `error`
 */
export function mergeIntoSelection(prev: File[], incoming: File[]): MergeSelectionResult {
  const seen = new Set(prev.map(fileKey));
  const filteredIncoming: File[] = [];

  for (const file of incoming) {
    const key = fileKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    filteredIncoming.push(file);
  }

  const combined = [...prev, ...filteredIncoming];

  const validation = validateBatch(
    combined.map((f) => ({
      filename: f.name,
      size: f.size,
      mimeType: f.type || 'application/octet-stream',
    }))
  );

  if (!validation.valid) {
    return {
      combined: prev,
      error: validation.error || 'Beberapa file tidak valid.',
    };
  }

  return { combined };
}
