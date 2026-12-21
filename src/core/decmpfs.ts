// The layout macOS uses for transparently compressed files:
// - Small outputs fit inline inside the `com.apple.decmpfs` attribute (type 3 raw / type 11 LZFSE),
//   which uses zero data blocks on APFS when the attribute is <= 128 bytes.
// - Larger outputs are cut into 64 KB LZFSE blocks kept in the resource fork behind a table of offsets (type 12).

export const BLOCK_BYTES = 65_536;

/** Maximum com.apple.decmpfs attribute size accepted by XNU (MAX_DECMPFS_XATTR_SIZE). */
export const INLINE_MAX_BYTES = 3_802;
/** Above 128 bytes, APFS spills an xattr to a 4 KB extent; at or below 128 bytes it uses 0 data blocks. */
export const INLINE_ZERO_BLOCK_BYTES = 128;
/** Largest raw payload whose Type 3 inline attribute (16-byte header + 0xff + data) fits in 128 bytes. */
export const INLINE_RAW_MAX_BYTES = INLINE_ZERO_BLOCK_BYTES - 17;

/** The kernel's numbers for inline raw/zlib, inline LZFSE, and resource-fork LZFSE. */
const ZLIB_INLINE = 3;
const LZFSE_INLINE = 11;
const LZFSE_IN_RESOURCE_FORK = 12;
const UNCOMPRESSED_PREFIX = 0xff;

export const blockCount = (size: number): number => Math.ceil(size / BLOCK_BYTES);

/** How much room the offset table takes in front of the blocks: one entry per block, and one for the end. */
export const tableBytes = (size: number): number => 4 * (blockCount(size) + 1);

export const offsetTable = (offsets: ReadonlyArray<number>): Buffer => {
  const table = Buffer.alloc(offsets.length * 4);
  offsets.forEach((offset, i) => table.writeUInt32LE(offset, i * 4));
  return table;
};

const writeHeader = (out: Buffer, type: number, size: number): Buffer => {
  out.write("fpmc");
  out.writeUInt32LE(type, 4);
  out.writeBigUInt64LE(BigInt(size), 8);
  return out;
};

/** The com.apple.decmpfs attribute for resource-fork LZFSE (type 12). */
export const attribute = (size: number): Buffer =>
  writeHeader(Buffer.alloc(16), LZFSE_IN_RESOURCE_FORK, size);

/** Inline com.apple.decmpfs attribute holding raw bytes (type 3 with 0xff prefix, 0 blocks when <= 128 B). */
export const inlineRawAttribute = (bytes: Buffer): Buffer => {
  const out = Buffer.alloc(17 + bytes.length);
  writeHeader(out, ZLIB_INLINE, bytes.length);
  out[16] = UNCOMPRESSED_PREFIX;
  bytes.copy(out, 17);
  return out;
};

/** Inline com.apple.decmpfs attribute holding one ZLIB stream (type 3, RFC 1950). */
export const inlineZlibAttribute = (size: number, encoded: Buffer): Buffer => {
  const out = Buffer.alloc(16 + encoded.length);
  writeHeader(out, ZLIB_INLINE, size);
  encoded.copy(out, 16);
  return out;
};

/** Inline com.apple.decmpfs attribute holding one LZFSE-encoded block (type 11, <= 64 KB uncompressed). */
export const inlineLzfseAttribute = (size: number, encoded: Buffer): Buffer => {
  const out = Buffer.alloc(16 + encoded.length);
  writeHeader(out, LZFSE_INLINE, size);
  encoded.copy(out, 16);
  return out;
};
