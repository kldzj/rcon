/**
 * CRC-32 as zlib, PNG and Ethernet compute it (CRC-32/ISO-HDLC: polynomial 0x04C11DB7, reflected, initial value and
 * final XOR 0xFFFFFFFF). BattlEye's packets carry it. Table-driven, because `zlib.crc32` needs Node 22.2 and the
 * package supports Node 22.0.
 */

/** The reflected polynomial. */
const POLYNOMIAL = 0xedb88320;

/** The CRC of each byte value, computed once. */
const TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let bit = 0; bit < 8; bit++) c = c & 1 ? POLYNOMIAL ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

/** The CRC-32 of `data`, as an unsigned 32-bit number. */
export function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
