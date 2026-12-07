#!/usr/bin/env node
/**
 * Cuts the icon tile out of the supplied brand lockup and keys the off-white
 * ground to transparency, so the mark can sit on the dark UI without a plate.
 * The wordmark is NOT extracted: it is black ink and unusable on the dark
 * ground, so the app sets the product name in its own display face instead.
 * The gradient itself is never recoloured (brand/README.md).
 *
 * Regenerate with:  sips -s format png brand/squareup-logo-primary.webp --out /tmp/su_full.png
 *                   node scripts/extract-mark.mjs /tmp/su_full.png
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';

const src = PNG.sync.read(readFileSync(process.argv[2] ?? '/tmp/su_full.png'));
const { width: W, height: H, data } = src;

// Find the tile: the only strongly blue region in the lockup.
let minx = W, miny = H, maxx = 0, maxy = 0;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    if (data[i + 2] > 110 && data[i + 2] - data[i] > 45) {
      if (x < minx) minx = x; if (x > maxx) maxx = x;
      if (y < miny) miny = y; if (y > maxy) maxy = y;
    }
  }
}
const cx = Math.round((minx + maxx) / 2);
const cy = Math.round((miny + maxy) / 2);
const S = Math.max(maxx - minx, maxy - miny) + 24;
const X0 = cx - Math.round(S / 2);
const Y0 = cy - Math.round(S / 2);

const cropped = new PNG({ width: S, height: S });
for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const si = ((Y0 + y) * W + (X0 + x)) * 4;
    const di = (y * S + x) * 4;
    cropped.data[di] = data[si];
    cropped.data[di + 1] = data[si + 1];
    cropped.data[di + 2] = data[si + 2];
    cropped.data[di + 3] = 255;
  }
}

/**
 * Build the tile mask from the BLUE pixels, filling each row and column between
 * their outermost blue pixel and intersecting the two.
 *
 * Two simpler things were tried and both fail on this mark:
 *  - a global colour test (any near-white unsaturated pixel is background) eats
 *    the white circuit traces and the arrow, which are near-white by definition;
 *  - a flood fill from the border leaks INTO the tile, because several traces
 *    run right to its edge and hand the fill a way in.
 * The tile is a convex rounded square, so a row-span and column-span fill of its
 * own colour describes it exactly, traces and arrow included, and the one cut
 * corner survives because the intersection is what makes the fill concave-safe.
 */
const isBlue = (i) => {
  const r = cropped.data[i], g = cropped.data[i + 1], b = cropped.data[i + 2];
  return b > 90 && b - r > 30;
};

const rowSpan = new Uint8Array(S * S);
for (let y = 0; y < S; y++) {
  let lo = -1, hi = -1;
  for (let x = 0; x < S; x++) {
    if (isBlue((y * S + x) * 4)) { if (lo < 0) lo = x; hi = x; }
  }
  if (lo >= 0) for (let x = lo; x <= hi; x++) rowSpan[y * S + x] = 1;
}

const colSpan = new Uint8Array(S * S);
for (let x = 0; x < S; x++) {
  let lo = -1, hi = -1;
  for (let y = 0; y < S; y++) {
    if (isBlue((y * S + x) * 4)) { if (lo < 0) lo = y; hi = y; }
  }
  if (lo >= 0) for (let y = lo; y <= hi; y++) colSpan[y * S + x] = 1;
}

const inside = new Uint8Array(S * S);
for (let p = 0; p < S * S; p++) inside[p] = rowSpan[p] && colSpan[p] ? 1 : 0;

// Erode by one pixel before feathering. The outermost ring of the mask still
// carries the lockup's off-white ground blended into the tile edge, and feathering
// it directly leaves a pale halo around the mark on a dark page.
const eroded = new Uint8Array(S * S);
for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const p = y * S + x;
    if (!inside[p]) continue;
    const edge =
      (x > 0 && !inside[p - 1]) || (x < S - 1 && !inside[p + 1]) ||
      (y > 0 && !inside[p - S]) || (y < S - 1 && !inside[p + S]);
    eroded[p] = edge ? 0 : 1;
  }
}
inside.set(eroded);

// Feather the cut edge by one pass so it is not aliased against the page.
for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const p = y * S + x;
    const di = p * 4;
    if (!inside[p]) { cropped.data[di + 3] = 0; continue; }
    let open = 0;
    if (x > 0 && !inside[p - 1]) open++;
    if (x < S - 1 && !inside[p + 1]) open++;
    if (y > 0 && !inside[p - S]) open++;
    if (y < S - 1 && !inside[p + S]) open++;
    cropped.data[di + 3] = open ? Math.round(255 * (1 - open / 5)) : 255;
  }
}

/**
 * Box-downsample in premultiplied alpha.
 *
 * It is downsample-only on purpose. An earlier version was also used to enlarge,
 * and when the target is bigger than the source the sample range for a pixel can
 * be empty: n stayed 0, the average divided by nothing, and every such pixel came
 * out black. On a dark page that read as a fine grid across the whole mark. The
 * tile is only ~388px in the supplied lockup, so there is no more detail to have;
 * asking for more than the source is a bug, and it says so.
 */
function box(img, out) {
  if (out > img.width) {
    throw new Error(`refusing to upscale ${img.width}px to ${out}px: the source has no more detail`);
  }
  const o = new PNG({ width: out, height: out });
  const f = img.width / out;
  for (let y = 0; y < out; y++) {
    for (let x = 0; x < out; x++) {
      const sy0 = Math.floor(y * f);
      const sx0 = Math.floor(x * f);
      const sy1 = Math.max(sy0 + 1, Math.floor((y + 1) * f));
      const sx1 = Math.max(sx0 + 1, Math.floor((x + 1) * f));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let sy = sy0; sy < Math.min(sy1, img.height); sy++) {
        for (let sx = sx0; sx < Math.min(sx1, img.width); sx++) {
          const i = (sy * img.width + sx) * 4;
          const al = img.data[i + 3] / 255;
          r += img.data[i] * al; g += img.data[i + 1] * al; b += img.data[i + 2] * al;
          a += img.data[i + 3];
          n++;
        }
      }
      const di = (y * out + x) * 4;
      if (!n) { o.data[di + 3] = 0; continue; }
      const aa = a / n;
      const w = (aa / 255) * n;
      if (w <= 0) { o.data[di + 3] = 0; continue; }
      o.data[di] = Math.round(r / w);
      o.data[di + 1] = Math.round(g / w);
      o.data[di + 2] = Math.round(b / w);
      o.data[di + 3] = Math.round(aa);
    }
  }
  return o;
}

// Native size first: whatever the tile actually measures in the lockup.
writeFileSync('public/mark.png', PNG.sync.write(cropped));
console.log(`wrote public/mark.png (${S}px, native)`);

for (const [path, size] of [
  ['public/mark-128.png', 128],
  ['src/app/icon.png', 256],
  ['src/app/apple-icon.png', 180],
]) {
  writeFileSync(path, PNG.sync.write(box(cropped, size)));
  console.log(`wrote ${path} (${size}px)`);
}
