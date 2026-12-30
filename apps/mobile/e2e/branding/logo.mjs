// @relation(US-124, scope=file)
// Device fixture: put a test logo on the demo workspace (owner@demo.test) through the API.
//   node apps/mobile/e2e/branding/logo.mjs wide|tall|square|none     (API=http://localhost:8891)
// wide = 6:1 (a long wordmark), tall = 1:2 (a stacked emblem), square; each a navy shape with a transparent margin the
// server trims; `none` removes the logo (the leadfair logo shows again).
import { encodePng } from "../../../api/src/branding/png.ts";

const API = process.env.API ?? "http://localhost:8891";
const kind = process.argv[2] ?? "wide";
const call = async (method, path, o = {}) => {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      ...(o.body ? { "content-type": "application/json" } : {}),
    },
    ...(o.body ? { body: JSON.stringify(o.body) } : {}),
  });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null, text };
};
const owner = (await call("POST", "/api/dev/login", { body: { email: "owner@demo.test", mfa: true } })).json.token;
if (kind === "none") {
  const r = await call("DELETE", "/api/branding/logo", { token: owner });
  console.log(`logo removed (${r.status})`);
  process.exit(0);
}
const [w, h] = kind === "tall" ? [240, 480] : kind === "square" ? [300, 300] : [1200, 200];
const m = 16;
const rgba = new Uint8Array(w * h * 4);
for (let y = 0; y < h; y++)
  for (let x = 0; x < w; x++) {
    const inside = x >= m && x < w - m && y >= m && y < h - m;
    // a navy block with a saffron stripe: visible as a logo, legible on light themes
    const stripe = inside && (kind === "tall" ? y > h * 0.7 : x > w * 0.8);
    rgba.set(inside ? (stripe ? [227, 178, 60, 255] : [26, 37, 71, 255]) : [0, 0, 0, 0], (y * w + x) * 4);
  }
const r = await call("POST", "/api/branding/logo", {
  token: owner,
  body: {
    light: { contentType: "image/png", dataBase64: encodePng({ width: w, height: h, rgba }).toString("base64") },
  },
});
if (r.status !== 201) {
  console.error(`upload failed: ${r.status} ${r.text}`);
  process.exit(1);
}
console.log(`LOGO=${kind} ${r.json.logo.light.width}x${r.json.logo.light.height} ${r.json.logo.light.png.url}`);
