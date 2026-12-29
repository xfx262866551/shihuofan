import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';

export interface ZipSink {
  write(chunk: Buffer): Promise<void> | void;
}
export interface ZipEntryMeta {
  path: string;
  bytes: number;
  sha256: string | null;
}

const UTF8_FLAG = 0x0800;
const DOS_DATE_1980_01_01 = 0x0021;
const ZIP32_MAX = 0xffffffff;
const ZIP32_MAX_ENTRIES = 0xffff;
const ZIP32_MAX_NAME = 0xffff;

function checkZip32Projection(offset: number, count: number, nameLength: number, dataLength: number, centralBytes: number) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(centralBytes)
    || count >= ZIP32_MAX_ENTRIES || nameLength > ZIP32_MAX_NAME
    || dataLength > ZIP32_MAX || offset > ZIP32_MAX || centralBytes > ZIP32_MAX) {
    throw new Error('ZIP archive exceeds ZIP32 limits');
  }
  const nextOffset = offset + 30 + nameLength + dataLength;
  const nextCentral = centralBytes + 46 + nameLength;
  if (nextOffset > ZIP32_MAX || nextCentral > ZIP32_MAX) throw new Error('ZIP archive exceeds ZIP32 limits');
  return { nextOffset, nextCentral };
}

function localHeader(nameLength: number, checksum: number, size: number) {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(UTF8_FLAG, 6);
  header.writeUInt16LE(0, 8); // stored
  header.writeUInt16LE(DOS_DATE_1980_01_01, 12); // 1980-01-01 for reproducible archives
  header.writeUInt32LE(checksum, 14);
  header.writeUInt32LE(size, 18);
  header.writeUInt32LE(size, 22);
  header.writeUInt16LE(nameLength, 26);
  return header;
}

export function buildStoredZip(files: Iterable<[string, Buffer]>) {
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0, count = 0, centralBytes = 0;
  for (const [path, data] of files) {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const name = Buffer.from(path);
    const projected = checkZip32Projection(offset, count, name.length, bytes.length, centralBytes);
    const header = localHeader(name.length, crc32(bytes), bytes.length);
    local.push(header, name, bytes);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    central.push(record, name);
    offset = projected.nextOffset;
    centralBytes = projected.nextCentral;
    count++;
  }
  if (offset > ZIP32_MAX || centralBytes > ZIP32_MAX || count > ZIP32_MAX_ENTRIES) {
    throw new Error('ZIP archive exceeds ZIP32 limits');
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

// Backwards-compatible stored ZIP helper used by ExportPack.zip().
export function storedZip(files: Map<string, Buffer>) {
  return buildStoredZip(files.entries());
}

// Streams stored ZIP entries to a sink without holding the whole archive in memory.
export class StreamingZipWriter {
  private offset = 0;
  private count = 0;
  private centralBytes = 0;
  private finished = false;
  private readonly central: Buffer[] = [];
  readonly entries: ZipEntryMeta[] = [];

  constructor(private readonly sink: ZipSink, private readonly options: { hashEntries?: boolean } = {}) {}

  private async emit(chunk: Buffer) {
    if (!chunk.length) return;
    await this.sink.write(chunk);
    this.offset += chunk.length;
  }

  async addFile(path: string, bytes: Buffer | Uint8Array) {
    if (this.finished) throw new Error('ZIP archive already finished');
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const name = Buffer.from(path);
    const projected = checkZip32Projection(this.offset, this.count, name.length, data.length, this.centralBytes);
    const header = localHeader(name.length, crc32(data), data.length);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(this.offset, 42);
    await this.emit(header);
    await this.emit(name);
    await this.emit(data);
    this.central.push(record, name);
    this.centralBytes = projected.nextCentral;
    this.count++;
    if (this.options.hashEntries) {
      this.entries.push({ path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
    }
  }

  async finish() {
    if (this.finished) return;
    const directory = Buffer.concat(this.central);
    if (this.offset > ZIP32_MAX || this.centralBytes > ZIP32_MAX || this.count > ZIP32_MAX_ENTRIES
      || directory.length !== this.centralBytes) {
      throw new Error('ZIP archive exceeds ZIP32 limits');
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.count, 8);
    end.writeUInt16LE(this.count, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(this.offset, 16);
    await this.emit(directory);
    await this.emit(end);
    this.finished = true;
  }
}
