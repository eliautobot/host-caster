// Saves a file the person asked for (backup, playlist, recovery key). Browsers and the desktop app download it. An
// Android WebView silently ignores a blob: download, so the app writes it through Android's save screen
// (SaveFilePlugin.java) and only calls it saved when every byte is there.
import { registerPlugin } from '@capacitor/core';
import { hasPlugin, isNative } from './platform';

interface SaveFileBridge {
  create(opts: { name: string; mime: string }): Promise<{ id?: string; cancelled?: boolean }>;
  write(opts: { id: string; data: string }): Promise<void>;
  finish(opts: { id: string }): Promise<{ bytes: number }>;
  abort(opts: { id: string }): Promise<void>;
}

const bridge = registerPlugin<SaveFileBridge>('HostCasterSaveFile');

/** Bytes per piece over the bridge. A multiple of 3, so pieces are whole base64 groups. */
const PIECE = 3 * 256 * 1024;

function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function browserDownload(file: Blob, name: string): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** 'saved' or 'cancelled' (they closed the save screen). Throws when the file could not be saved completely. */
export async function saveFile(file: Blob, name: string): Promise<'saved' | 'cancelled'> {
  if (!isNative) {
    browserDownload(file, name);
    return 'saved';
  }
  if (!hasPlugin('HostCasterSaveFile')) throw new Error('This version of the app cannot save files. Update Host-Caster, or use it in a browser.');
  const mime = file.type.split(';')[0] || 'application/octet-stream';
  const { id } = await bridge.create({ name, mime });
  if (!id) return 'cancelled';
  let done = false;
  try {
    for (let at = 0; at < file.size; at += PIECE) {
      await bridge.write({ id, data: base64(new Uint8Array(await file.slice(at, at + PIECE).arrayBuffer())) });
    }
    const { bytes } = await bridge.finish({ id });
    if (bytes !== file.size) throw new Error('incomplete');
    done = true;
    return 'saved';
  } catch {
    throw new Error('The file was not saved. Check the free space on your device and try again.');
  } finally {
    if (!done) await bridge.abort({ id }).catch(() => undefined);
  }
}
