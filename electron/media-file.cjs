'use strict';
// The bytes of a media file for the demuxers (media-seek.cjs, webm-demux.cjs), read where they are
// needed. A film cut from one long recording names the same file in dozens of <video> elements, and a
// recording can be larger than the memory: so the index of a file is read once, and the data of a
// frame when it is decoded.

const PAGE = 4096; // enough for the headers of a WebM block; its data is skipped

const open = new Set();
let closesWithPage = false;

// { length, byte(o), bytes(o, size) }. What bytes() returns is only valid until the next call.
function fromBuffer(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return { length: u8.length, byte: (o) => u8[o], bytes: (o, size) => u8.subarray(o, o + size) };
}

function fromFile(file) {
  const fs = require('node:fs');
  if (!fs.statSync(file).isFile()) throw new Error(`${file} is not a file`);
  const fd = fs.openSync(file, 'r');
  open.add(fd);
  if (!closesWithPage && typeof window !== 'undefined') {
    closesWithPage = true;
    window.addEventListener('pagehide', () => {
      for (const f of open) { try { fs.closeSync(f); } catch {} }
      open.clear();
    });
  }
  const { size: length } = fs.fstatSync(fd);
  const read = (into, o, size) => {
    let n = 0;
    while (n < size) {
      const got = fs.readSync(fd, into, n, size - n, o + n);
      if (got === 0) throw new Error(`${file} ends before byte ${o + size}: it was changed or cut off during the render`);
      n += got;
    }
  };
  const page = Buffer.alloc(PAGE);
  let from = 0;
  let to = 0;
  let scratch = Buffer.alloc(0);
  return {
    length,
    byte: (o) => {
      if (o < from || o >= to) {
        if (!(o >= 0 && o < length)) return undefined; // as an array answers
        to = from = o;
        read(page, o, Math.min(PAGE, length - o));
        to = Math.min(length, o + PAGE);
      }
      return page[o - from];
    },
    bytes: (o, size) => {
      const n = Math.max(0, Math.min(size, length - o));
      if (scratch.length < n) scratch = Buffer.alloc(Math.max(n, scratch.length * 2));
      read(scratch, o, n);
      return scratch.subarray(0, n);
    }
  };
}

// The boxes of an MP4 without its pictures and sound: { u8, fileAt(o) }, with fileAt() the place in the
// file of byte o of u8. source.bytes() copies here, so that the result can be kept.
function mp4Index(source) {
  const parts = []; // { box, at }
  const head = (o) => { const b = Buffer.from(source.bytes(o, 16)); return { size: b.readUInt32BE(0), type: b.toString('latin1', 4, 8), b }; };
  for (let at = 0; at + 8 <= source.length;) {
    let { size, type, b } = head(at);
    if (size === 1) { if (b.length < 16) break; size = Number(b.readBigUInt64BE(8)); }
    else if (size === 0) size = source.length - at;
    if (size < 8 || at + size > source.length) break; // cut off
    if (type === 'moov' || type === 'moof') parts.push({ at, box: Buffer.from(source.bytes(at, size)) });
    at += size;
  }
  const all = Buffer.concat(parts.map((p) => p.box));
  const u8 = new Uint8Array(all.buffer, all.byteOffset, all.length);
  const starts = [];
  let sum = 0;
  for (const p of parts) { starts.push(sum); sum += p.box.length; }
  const fileAt = (o) => {
    let lo = 0;
    for (let hi = starts.length - 1; lo < hi;) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= o) lo = mid; else hi = mid - 1; }
    return parts[lo].at + (o - starts[lo]);
  };
  return { u8, fileAt };
}

module.exports = { fromBuffer, fromFile, mp4Index };
