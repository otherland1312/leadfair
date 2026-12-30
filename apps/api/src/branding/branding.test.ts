// @relation(US-124, scope=file)
// unit: the SVG sanitiser against XSS / external-reference payloads, the PNG decode -> trim -> encode
// round trip, and the logo legibility measure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeSvg, SvgError } from "./svg.ts";
import { contentBox, decodePng, encodePng, legibleShare, PngError, trim, type Image } from "./png.ts";

const LOGO =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 50"><rect x="10" y="10" width="100" height="30" fill="#123456"/></svg>';
const clean = (body: string, root = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 50"') =>
  sanitizeSvg(`<svg ${root}>${body}<rect width="10" height="10"/></svg>`).svg;

// @relation(US-124, scope=range_start)
test("a plain SVG logo survives the sanitiser with its viewBox and size", () => {
  const r = sanitizeSvg(LOGO);
  assert.match(r.svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 200 50" width="200" height="50">/);
  assert.match(r.svg, /<rect x="10" y="10" width="100" height="30" fill="#123456"><\/rect>/);
  assert.deepEqual([r.width, r.height], [200, 50]);
});
// @relation(US-124, scope=range_end)

// @relation(US-124, scope=range_start)
test("XSS payloads are removed (scripts, handlers, foreignObject, javascript: links, animation, CSS)", () => {
  const payloads = [
    "<script>alert(1)</script>",
    "<script><![CDATA[alert(1)]]></script>",
    '<g onload="alert(1)"><rect onclick="alert(1)" width="1" height="1"/></g>',
    '<foreignObject><iframe src="javascript:alert(1)"></iframe><body onload="alert(1)"/></foreignObject>',
    '<a href="javascript:alert(1)"><rect width="1" height="1"/></a>',
    '<a xlink:href="javascript:alert(1)"><text>x</text></a>',
    '<use href="https://evil.example/sprite.svg#x"/>',
    '<use xlink:href="data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+#x"/>',
    '<image href="https://evil.example/track.png" width="1" height="1"/>',
    '<image xlink:href="data:image/png;base64,AAAA"/>',
    '<animate attributeName="href" to="javascript:alert(1)"/><set attributeName="onmouseover" to="alert(1)"/>',
    '<rect style="fill:url(https://evil.example/x.svg#a);background:url(//evil.example/p.png)" width="1" height="1"/>',
    '<rect fill="url(https://evil.example/x#g)" width="1" height="1"/>',
    "<style>@import url(https://evil.example/x.css); .a{fill:red;background-image:url(https://evil.example/t.png)} @font-face{font-family:x;src:url(https://evil.example/f.woff)}</style>",
    "<style>.a{fill:red}</style><style>.b{behavior:url(x.htc);-moz-binding:url(x.xml#y)}</style>",
    '<rect style="width:expression(alert(1))" width="1" height="1"/>',
    "<style>.c{fill:\\75 rl(https://evil.example)}</style>",
    '<filter><feImage href="https://evil.example/x.png"/></filter>',
    "<text>&lt;script&gt;alert(1)&lt;/script&gt;</text>",
    '<rect width="1" height="1" fill="j&#x61;vascript:alert(1)"/>',
  ];
  for (const p of payloads) {
    const out = clean(p);
    assert.doesNotMatch(
      out,
      /<script|onload|onclick|onmouseover|foreignObject|iframe|<image|<animate|<set |feImage|@import|@font-face|expression\(|behavior|moz-binding/i,
      p,
    );
    assert.doesNotMatch(out, /javascript:|https?:\/\/evil|\/\/evil|data:/i, p);
    assert.doesNotMatch(out, /<(?!\/?(svg|g|rect|text|style|filter|use)\b)[a-z]/i, `${p} -> ${out}`);
  }
  // escaped text stays text
  assert.match(clean("<text>&lt;b&gt;</text>"), /<text>&lt;b&gt;<\/text>/);
  // a same-file reference stays
  assert.match(
    clean(
      '<defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/></linearGradient></defs><rect fill="url(#g)" width="1" height="1"/><use href="#g"/>',
    ),
    /fill="url\(#g\)".*href="#g"/,
  );
});
// @relation(US-124, scope=range_end)

// @relation(US-124, scope=range_start)
test("DOCTYPE / entities, non-SVG and empty files are refused", () => {
  assert.throws(
    () =>
      sanitizeSvg(
        '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg viewBox="0 0 1 1">&x;</svg>',
      ),
    SvgError,
  );
  assert.throws(() => sanitizeSvg("<html><body>hi</body></html>"), SvgError);
  assert.throws(() => sanitizeSvg('<svg viewBox="0 0 10 10"><image href="x.png"/></svg>'), /no drawable content/);
  assert.throws(() => sanitizeSvg('<svg viewBox="0 0 10 10"><rect></svg>'), SvgError);
  assert.throws(() => sanitizeSvg("<svg><rect width='1' height='1'/></svg>"), /viewBox/);
  assert.throws(
    () => sanitizeSvg(`<svg viewBox="0 0 1 1">${"<g>".repeat(100)}<rect/>${"</g>".repeat(100)}</svg>`),
    /nested too deeply/,
  );
  assert.throws(
    () => sanitizeSvg(`<svg viewBox="0 0 1 1"><desc>${"x".repeat(600 * 1024)}</desc><rect/></svg>`),
    /512 KB/,
  );
});
// @relation(US-124, scope=range_end)

// @relation(US-124, scope=range_start)
test("the trim box replaces the viewBox (automatic bounding box) and must lie inside it", () => {
  const r = sanitizeSvg(LOGO, { x: 10, y: 10, w: 100, h: 30 });
  assert.match(r.svg, /viewBox="10 10 100 30" width="100" height="30"/);
  assert.deepEqual([r.width, r.height], [100, 30]);
  assert.throws(() => sanitizeSvg(LOGO, { x: -50, y: 0, w: 100, h: 30 }), /outside/);
});
// @relation(US-124, scope=range_end)

function img(w: number, h: number, paint: (x: number, y: number) => [number, number, number, number]): Image {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgba.set(paint(x, y), (y * w + x) * 4);
  return { width: w, height: h, rgba };
}

// @relation(US-124, scope=range_start)
test("PNG round trip, trim to the visible pixels, and refusal of broken files", () => {
  // transparent 60x40 with a navy block at (10..29, 5..14)
  const src = img(60, 40, (x, y) => (x >= 10 && x < 30 && y >= 5 && y < 15 ? [26, 37, 71, 255] : [0, 0, 0, 0]));
  const png = encodePng(src);
  const back = decodePng(png);
  assert.deepEqual([back.width, back.height], [60, 40]);
  assert.deepEqual(Buffer.from(back.rgba), Buffer.from(src.rgba));
  assert.deepEqual(contentBox(back), { x: 10, y: 5, w: 20, h: 10 });
  const t = trim(back)!;
  assert.deepEqual([t.width, t.height], [20, 10]);
  // opaque logo on its own white background: trimmed to the content plus a small plate margin
  const opaque = img(100, 100, (x, y) =>
    x >= 40 && x < 60 && y >= 40 && y < 60 ? [0, 0, 0, 255] : [255, 255, 255, 255],
  );
  const ot = trim(opaque)!;
  assert.ok(ot.width < 30 && ot.width >= 20);
  // nothing visible
  assert.equal(trim(img(4, 4, () => [0, 0, 0, 0])), null);
  // broken files
  assert.throws(() => decodePng(Buffer.from("not a png")), PngError);
  const bad = Buffer.from(png);
  bad[bad.length - 20] ^= 0xff;
  assert.throws(() => decodePng(bad), PngError);
  // a decompression bomb claims a small size but inflates further: the output is capped at the declared size
  const huge = encodePng(img(4096, 1024, () => [0, 0, 0, 0]));
  assert.ok(huge.length < 200_000);
  assert.equal(decodePng(huge).width, 4096);
  assert.throws(() => decodePng(encodePng(img(4096, 2048, () => [0, 0, 0, 0]))), /too large/);
});
// @relation(US-124, scope=range_end)

// @relation(US-124, scope=range_start)
test("legibility: navy on light passes, white on light fails, an opaque plate carries its own background", () => {
  const navy = img(10, 10, (x) => (x < 5 ? [26, 37, 71, 255] : [0, 0, 0, 0]));
  const white = img(10, 10, (x) => (x < 5 ? [255, 255, 255, 255] : [0, 0, 0, 0]));
  assert.equal(legibleShare(navy, "#FFFFFF"), 1);
  assert.equal(legibleShare(white, "#FFFFFF"), 0);
  assert.equal(legibleShare(white, "#0A0F14"), 1);
  const plate = img(10, 10, (x, y) => (x > 3 && x < 7 && y > 3 && y < 7 ? [26, 37, 71, 255] : [255, 255, 255, 255]));
  assert.equal(legibleShare(plate, "#0A0F14"), 1);
});
// @relation(US-124, scope=range_end)
