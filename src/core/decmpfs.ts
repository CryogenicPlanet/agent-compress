// The layout macOS uses for transparently compressed files: the contents are cut into 64 KB blocks that are
// compressed one by one and kept in the resource fork, behind a table of offsets.

export const BLOCK_BYTES = 65_536;

/** The kernel's number for "LZFSE blocks in the resource fork". */
const LZFSE_IN_RESOURCE_FORK = 12;

export const blockCount = (size: number): number => Math.ceil(size / BLOCK_BYTES);

/** How much room the offset table takes in front of the blocks: one entry per block, and one for the end. */
export const tableBytes = (size: number): number => 4 * (blockCount(size) + 1);

export const offsetTable = (offsets: ReadonlyArray<number>): Buffer => {
  const table = Buffer.alloc(offsets.length * 4);
  offsets.forEach((offset, i) => table.writeUInt32LE(offset, i * 4));
  return table;
};

/** The com.apple.decmpfs attribute, which holds the real size and says how the contents are stored. */
export const attribute = (size: number): Buffer => {
  const bytes = Buffer.alloc(16);
  bytes.write("fpmc");
  bytes.writeUInt32LE(LZFSE_IN_RESOURCE_FORK, 4);
  bytes.writeBigUInt64LE(BigInt(size), 8);
  return bytes;
};
