import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maxImageBytes } from '@selection/core';
import { ProviderError } from './client.js';
import { assertMediaDiskWatermark } from './disk.js';
import { inspectRaster } from './image-safety.js';

const mime: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
};

// Third-party responses may only produce raster images, never active SVG content.
function imageExtension(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  throw new ProviderError('invalid_response');
}

export class GeneratedAssets {
  constructor(private readonly directory = process.env.ASSETS_DIR?.trim() ||
    fileURLToPath(new URL('../../../.tmp/generated-assets', import.meta.url))) {}

  private async root() {
    if (!(await lstat(this.directory)).isDirectory()) throw new Error('无效的图片目录');
    return realpath(this.directory);
  }

  async save(bytes: Buffer, slot: string) {
    if (!/^[a-z0-9_]{1,32}$/.test(slot) || bytes.length > maxImageBytes) throw new ProviderError('invalid_response');
    const filename = randomUUID() + '-' + slot + '.' + imageExtension(bytes);
    await inspectRaster(bytes).catch(() => { throw new ProviderError('invalid_response'); });
    assertMediaDiskWatermark(this.directory);
    await mkdir(this.directory, { recursive: true });
    await writeFile(join(await this.root(), filename), bytes, { flag: 'wx' });
    return '/api/assets/' + filename;
  }

  async saveNamed(filename: string, bytes: Buffer) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}\.(png|jpe?g|webp)$/.test(filename)
      || /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(filename) || bytes.length > maxImageBytes) {
      throw new ProviderError('invalid_response');
    }
    const extension = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
    const actual = imageExtension(bytes);
    if ((extension === 'png' && actual !== 'png') || (['jpg', 'jpeg'].includes(extension) && actual !== 'jpg')
      || (extension === 'webp' && actual !== 'webp')) throw new ProviderError('invalid_response');
    await inspectRaster(bytes).catch(() => { throw new ProviderError('invalid_response'); });
    assertMediaDiskWatermark(this.directory);
    await mkdir(this.directory, { recursive: true });
    await writeFile(join(await this.root(), filename), bytes);
    return '/api/assets/' + filename;
  }

  async read(filename: string) {
    const match = /^[a-zA-Z0-9._-]+\.(png|jpe?g|webp)$/.exec(filename);
    if (!match || /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(filename)) return;
    const root = await this.root();
    const path = await realpath(join(root, filename));
    if (dirname(path) !== root || path !== join(root, filename)) return;
    const file = await open(path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxImageBytes || stat.nlink !== 1) return;
      const bytes = await file.readFile();
      const info = await inspectRaster(bytes).catch(() => undefined);
      if (!info) return;
      const extension = match[1]!.toLowerCase();
      if ((extension === 'png' && info.format !== 'png') || (extension === 'jpeg' && info.format !== 'jpeg')
        || (['jpg', 'jpeg'].includes(extension) && info.format !== 'jpeg')
        || (extension === 'webp' && info.format !== 'webp')) return;
      return { bytes, type: mime[match[1]!]! };
    } finally { await file.close(); }
  }
}
