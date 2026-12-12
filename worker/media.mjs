import { check } from './contract.mjs';

const valid = ok => check(ok, 422, 'invalid_preview', '预览图必须是长边不超过 1920 的静态 PNG 或 JPEG。');
const dimensions = (w,h) => valid(w > 0 && h > 0 && w <= 1920 && h <= 1920);
const crcTable = Uint32Array.from({length:256}, (_,value) => {
  for (let bit=0; bit<8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});

function png(bytes, view) {
  valid(view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a);
  let data = 0;
  for (let pos=8; pos+12<=bytes.length;) {
    const length = view.getUint32(pos);
    const end = pos + 8 + length;
    valid(end + 4 <= bytes.length);
    const type = String.fromCharCode(...bytes.subarray(pos+4,pos+8));
    let crc = 0xffffffff;
    for (let i=pos+4; i<end; i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    valid((~crc >>> 0) === view.getUint32(end));
    if (pos === 8) {
      valid(type === 'IHDR' && length === 13);
      dimensions(view.getUint32(pos+8), view.getUint32(pos+12));
      valid([0,2,3,4,6].includes(bytes[pos+17]) && bytes[pos+18] === 0 &&
        bytes[pos+19] === 0 && bytes[pos+20] <= 1);
    } else if (type === 'IDAT') data += length;
    else if (type === 'IEND') {
      valid(!length && data > 0 && end + 4 === bytes.length);
      return;
    } else valid(!['IHDR','acTL','fcTL','fdAT'].includes(type));
    pos = end + 4;
  }
  valid(false);
}

function jpeg(bytes, view) {
  valid(view.getUint16(0) === 0xffd8);
  let frame = false, scan = false, data = 0;
  for (let i=2; i<bytes.length;) {
    if (bytes[i++] !== 255) { valid(scan); data++; continue; }
    while (bytes[i] === 255) i++;
    const marker = bytes[i++];
    if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    if (marker === 0xd9) { valid(frame && data && i === bytes.length); return; }
    valid(marker >= 0xc0 && marker !== 0xd8 && i + 2 <= bytes.length);
    const length = view.getUint16(i);
    valid(length >= 2 && i + length <= bytes.length);
    scan = marker === 0xda;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4,0xc8,0xcc].includes(marker)) {
      valid(!frame && length >= 11 && [0xc0,0xc1,0xc2].includes(marker));
      dimensions(view.getUint16(i+3), view.getUint16(i+5));
      frame = true;
    }
    if (scan) valid(frame && length >= 8);
    i += length;
  }
  valid(false);
}

// Structural guard only. The independent reviewer must still decode before publishing.
export function validateImage(name, bytes) {
  valid(bytes.length >= 12);
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if (/\.png$/i.test(name)) png(bytes,view);
  else jpeg(bytes,view);
}
