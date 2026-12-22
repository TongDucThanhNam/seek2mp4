'use strict';
// Reads the fragmented MP4 that ffmpeg writes to a pipe (one finished segment, in memory) into the
// record src/stream-mux.ts appends to the output file. MP4 rather than raw H.264, because the
// fragments carry each frame's display time: libx264 reorders frames (B-frames), and an Annex-B
// stream does not say when to show them.

const boxesIn = (buf, start, end) => {
  const out = [];
  for (let o = start; o + 8 <= end;) {
    const size = buf.readUInt32BE(o);
    const type = buf.toString('latin1', o + 4, o + 8);
    if (size < 8 || o + size > end) throw new Error(`invalid '${type}' box in the encoder output`);
    out.push({ type, start: o, body: o + 8, end: o + size });
    o += size;
  }
  return out;
};
const child = (buf, parent, type, skip = 0) => boxesIn(buf, parent.body + skip, parent.end).find((b) => b.type === type);
const descend = (buf, from, types) => types.reduce((b, type) => {
  const next = child(buf, b, type);
  if (!next) throw new Error(`no '${type}' box in the encoder output`);
  return next;
}, from);

const u32le = (values) => {
  const b = Buffer.allocUnsafe(values.length * 4);
  for (let i = 0; i < values.length; i++) b.writeUInt32LE(values[i] >>> 0, i * 4);
  return b;
};

/** { sps, pps, mdat, sampleSizes, syncSamples (1-based), displayOrder }; the lists are uint32 LE Buffers. */
function parseFragmentedMp4(buf) {
  const top = boxesIn(buf, 0, buf.length);
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) throw new Error('no moov box in the encoder output');

  const stsd = descend(buf, moov, ['trak', 'mdia', 'minf', 'stbl', 'stsd']);
  const avc1 = boxesIn(buf, stsd.body + 8, stsd.end)[0];
  const avcC = avc1 && avc1.type === 'avc1' ? child(buf, avc1, 'avcC', 78) : null;
  if (!avcC) throw new Error('the encoder output is not H.264');
  let o = avcC.body;
  if ((buf[o + 4] & 3) !== 3 || (buf[o + 5] & 31) !== 1) throw new Error('unexpected avcC layout in the encoder output');
  const spsLen = buf.readUInt16BE(o + 6);
  const sps = Buffer.from(buf.subarray(o + 8, o + 8 + spsLen));
  o += 8 + spsLen;
  if (buf[o] !== 1) throw new Error('unexpected avcC layout in the encoder output');
  const pps = Buffer.from(buf.subarray(o + 3, o + 3 + buf.readUInt16BE(o + 1)));

  const trex = descend(buf, moov, ['mvex', 'trex']);
  const trexDefaults = { duration: buf.readUInt32BE(trex.body + 12), size: buf.readUInt32BE(trex.body + 16), flags: buf.readUInt32BE(trex.body + 20) };

  const sizes = [];
  const sync = [];
  const shownAt = []; // display position in frames, before the encoder's reorder delay is removed
  const parts = [];
  for (const moof of top.filter((b) => b.type === 'moof')) {
    for (const traf of boxesIn(buf, moof.body, moof.end).filter((b) => b.type === 'traf')) {
      const def = { ...trexDefaults };
      const tfhd = descend(buf, traf, ['tfhd']);
      const tf = buf.readUInt32BE(tfhd.body) & 0xffffff;
      if (tf & 0x1) throw new Error('unexpected fragment base offset in the encoder output');
      let p = tfhd.body + 8;
      if (tf & 0x2) p += 4;
      if (tf & 0x8) { def.duration = buf.readUInt32BE(p); p += 4; }
      if (tf & 0x10) { def.size = buf.readUInt32BE(p); p += 4; }
      if (tf & 0x20) def.flags = buf.readUInt32BE(p);
      for (const trun of boxesIn(buf, traf.body, traf.end).filter((b) => b.type === 'trun')) {
        const fl = buf.readUInt32BE(trun.body) & 0xffffff;
        const count = buf.readUInt32BE(trun.body + 4);
        let q = trun.body + 8;
        if (!(fl & 0x1)) throw new Error('no data offset in the encoder output');
        const dataStart = moof.start + buf.readInt32BE(q); q += 4;
        let firstFlags = -1;
        if (fl & 0x4) { firstFlags = buf.readUInt32BE(q); q += 4; }
        let dataEnd = dataStart;
        for (let i = 0; i < count; i++) {
          let { duration, size, flags } = def;
          if (i === 0 && firstFlags >= 0) flags = firstFlags;
          if (fl & 0x100) { duration = buf.readUInt32BE(q); q += 4; }
          if (fl & 0x200) { size = buf.readUInt32BE(q); q += 4; }
          if (fl & 0x400) { flags = buf.readUInt32BE(q); q += 4; }
          let offset = 0;
          if (fl & 0x800) { offset = buf.readInt32BE(q); q += 4; }
          // Constant frame rate: the offset is a whole number of frames, except that ffmpeg may round
          // the last frame's duration.
          shownAt.push(shownAt.length + (duration > 0 ? Math.round(offset / (def.duration || duration)) : 0));
          sizes.push(size);
          if (!(flags & 0x10000)) sync.push(sizes.length);
          dataEnd += size;
        }
        if (dataEnd > buf.length) throw new Error('the encoder output ends inside a frame');
        parts.push(buf.subarray(dataStart, dataEnd));
      }
    }
  }
  const first = shownAt.reduce((a, b) => Math.min(a, b), Infinity);
  const seen = new Uint8Array(shownAt.length);
  for (let i = 0; i < shownAt.length; i++) {
    shownAt[i] -= first;
    if (shownAt[i] >= seen.length || seen[shownAt[i]]) throw new Error('unexpected frame times in the encoder output');
    seen[shownAt[i]] = 1;
  }
  return {
    sps, pps,
    mdat: parts.length === 1 ? parts[0] : Buffer.concat(parts),
    sampleSizes: u32le(sizes), syncSamples: u32le(sync), displayOrder: u32le(shownAt)
  };
}

module.exports = { parseFragmentedMp4 };
