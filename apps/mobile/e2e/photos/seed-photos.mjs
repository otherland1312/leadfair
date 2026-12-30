// @relation(US-125, scope=file)
// device-test fixture, on top of the conversation seed (apps/mobile/e2e/conversation/seed.mjs: event, the
// phone's login booth@demo.test, the colleague jonas.weber@demo.test with his conversations). Jonas sets his own
// profile photo through the API (his phone, simulated); the phone's own photo is picked on the device. Also writes
// the gallery image the flow picks (a PNG with a clear centre square) to OUT.
//   API=… OUT=/tmp/x.png node --env-file=.env apps/mobile/e2e/photos/seed-photos.mjs   -> KEY=VALUE lines
import { writeFileSync } from "node:fs";
import { encodePng } from "../../../api/src/branding/png.ts";

const API = process.env.API;
async function call(method, path, o = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
const login = async (email) => (await call("POST", "/api/dev/login", { body: { email, mfa: false } })).token;
/** a w x h "portrait": a light face disc on a coloured ground */
function portrait(w, h, bg, face) {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const dx = x - w / 2,
        dy = y - h * 0.45,
        r = Math.min(w, h) * 0.22;
      rgba.set(
        dx * dx + dy * dy < r * r || (y > h * 0.7 && Math.abs(dx) < Math.min(w, h) * 0.35) ? face : bg,
        (y * w + x) * 4,
      );
    }
  return encodePng({ width: w, height: h, rgba });
}
const jonas = await login("jonas.weber@demo.test");
const r = await call("PUT", "/api/me/photo", {
  token: jonas,
  body: {
    contentType: "image/png",
    dataBase64: portrait(320, 320, [30, 110, 170, 255], [250, 220, 190, 255]).toString("base64"),
  },
});
// the booth login starts without a photo (a previous run may have left one)
const booth = await login("booth@demo.test");
await fetch(`${API}/api/me/photo`, { method: "DELETE", headers: { authorization: `Bearer ${booth}` } });
if (process.env.OUT) writeFileSync(process.env.OUT, portrait(900, 600, [190, 60, 70, 255], [255, 235, 205, 255]));
console.log(`JONAS_ID=${r.userId}`);
console.log(`JONAS_SHA=${r.photo.sha}`);
