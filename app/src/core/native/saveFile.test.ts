import { beforeEach, describe, expect, it, vi } from 'vitest';

const p = vi.hoisted(() => ({ native: true, hasPlugin: vi.fn(), create: vi.fn(), write: vi.fn(), finish: vi.fn(), abort: vi.fn() }));
vi.mock('./platform', () => ({ get isNative() { return p.native; }, hasPlugin: p.hasPlugin }));
vi.mock('@capacitor/core', () => ({ registerPlugin: () => p }));
import { saveFile } from './saveFile';

let disk: Uint8Array[];
const written = () => Buffer.concat(disk);

beforeEach(() => {
  vi.resetAllMocks();
  disk = [];
  p.native = true;
  p.hasPlugin.mockReturnValue(true);
  p.create.mockResolvedValue({ id: 'doc' });
  p.write.mockImplementation(async ({ data }: { data: string }) => void disk.push(Buffer.from(data, 'base64')));
  p.finish.mockImplementation(async () => ({ bytes: written().length }));
  p.abort.mockResolvedValue(undefined);
});

describe('saveFile in the Android app', () => {
  it('writes a file of several pieces byte for byte, in order, before it says saved', async () => {
    const bytes = new Uint8Array(2_000_003).map((_, i) => (i * 31) % 256);
    expect(await saveFile(new Blob([bytes], { type: 'application/json;charset=utf-8' }), 'backup.json')).toBe('saved');
    expect(p.create).toHaveBeenCalledWith({ name: 'backup.json', mime: 'application/json' });
    expect(p.write.mock.calls.length).toBe(3);
    expect(written().equals(Buffer.from(bytes))).toBe(true);
    expect(p.abort).not.toHaveBeenCalled();
  });
  it('closing the save screen writes nothing and is not an error', async () => {
    p.create.mockResolvedValue({ cancelled: true });
    expect(await saveFile(new Blob(['x']), 'a.txt')).toBe('cancelled');
    expect(p.write).not.toHaveBeenCalled();
  });
  it('a failed or short write is never called saved, and the partial file is removed', async () => {
    p.write.mockRejectedValueOnce(new Error('ENOSPC'));
    await expect(saveFile(new Blob(['hello']), 'a.txt')).rejects.toThrow(/not saved/);
    p.finish.mockResolvedValueOnce({ bytes: 2 });
    await expect(saveFile(new Blob(['hello']), 'a.txt')).rejects.toThrow(/not saved/);
    expect(p.abort).toHaveBeenCalledTimes(2);
  });
  it('an app without the plugin says so instead of pretending', async () => {
    p.hasPlugin.mockReturnValue(false);
    await expect(saveFile(new Blob(['x']), 'a.txt')).rejects.toThrow(/cannot save files/);
    expect(p.create).not.toHaveBeenCalled();
  });
});

describe('saveFile on the web', () => {
  it('downloads with the browser and never touches the plugin', async () => {
    p.native = false;
    const a = { click: vi.fn(), remove: vi.fn(), href: '', download: '' };
    vi.stubGlobal('document', { createElement: () => a, body: { append: vi.fn() } });
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: vi.fn() });
    expect(await saveFile(new Blob(['x']), 'list.m3u')).toBe('saved');
    expect(a).toMatchObject({ download: 'list.m3u', href: 'blob:x' });
    expect(a.click).toHaveBeenCalledOnce();
    expect(p.create).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
