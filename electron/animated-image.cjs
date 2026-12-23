'use strict';

// Chromium's compositor advances animated images on its own thread, without a main frame of the page.
// Shared-memory capture (shm-frames.cjs) cannot keep such a redraw out while it reads a frame, so a
// page that shows one is captured through 'paint' events. This tells the two kinds of image apart.

const HEADER_BYTES = 64 * 1024;

const ascii = (b, at, len) => {
  let s = '';
  for (let i = at; i < at + len && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};

/** Whether the first bytes of an image file (Uint8Array) announce an animation. Any GIF counts. */
function isAnimatedImage(b) {
  if (ascii(b, 0, 4) === 'GIF8') return true;
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 8) === 'WEBPVP8X') return b.length <= 20 || (b[20] & 2) !== 0;
  if (ascii(b, 1, 3) === 'PNG') {
    // APNG: an acTL chunk before the first IDAT.
    for (let at = 8; at + 8 <= b.length;) {
      const type = ascii(b, at + 4, 4);
      if (type === 'acTL') return true;
      if (type === 'IDAT') return false;
      at += 12 + (b[at] * 0x1000000 + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3]);
    }
    return false;
  }
  if (ascii(b, 4, 4) === 'ftyp') return ascii(b, 8, Math.min(b[2] * 256 + b[3], 256) - 8).includes('avis');
  return false;
}

const DATA_IMAGE = /data:image\/[a-z.+-]+(?:;[a-z0-9=-]+)*;base64,([A-Za-z0-9+/]+)/gi;

/** Whether `text` (a URL, or CSS) holds a base64 data: URL of an animated image. */
function hasAnimatedDataUrl(text) {
  if (!text.includes('data:image/')) return false;
  for (const m of text.matchAll(DATA_IMAGE)) {
    const bin = atob(m[1].slice(0, Math.min(m[1].length, HEADER_BYTES) & ~3));
    if (isAnimatedImage(Uint8Array.from(bin, (c) => c.charCodeAt(0)))) return true;
  }
  return false;
}

module.exports = { HEADER_BYTES, isAnimatedImage, hasAnimatedDataUrl };
