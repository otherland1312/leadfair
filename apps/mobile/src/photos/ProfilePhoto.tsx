// @relation(US-125-AC1, scope=file)
// Settings -> profile photo: take a photo (front camera) or pick one from the gallery, crop it to
// a square (the system crop UI), preview, then save; change or remove it later. Optional: without one the initials
// stay. The phone sends a 512 px PNG (expo-image-manipulator re-renders the pixels: no EXIF/GPS); the server stores a
// 256 px JPEG and hands colleagues of the same workspace a short-lived signed URL. When an admin set or imported the
// photo, it says who did; the person can replace or remove it. Needs a connection to change; offline it shows the
// cached photo.
import { useCallback, useEffect, useState } from "react";
import { Image, Text, View } from "react-native";
import * as SecureStore from "expo-secure-store";
import * as ImagePicker from "expo-image-picker";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { kvGet, kvSet } from "@leadfair/capture-core";
import { readPhoto, type AvatarPhoto } from "@leadfair/design-tokens/avatar";
import { Button } from "../components/Button";
import { MemberAvatar } from "../components/MemberAvatar";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import { typeRole, useTheme } from "../theme";
import { isOnline } from "../conversation/service";
import { setOwnPhoto } from "./store";

/** the side the phone uploads (the server scales down to 256 px) */
const UPLOAD_SIDE = 512;

interface OwnPhoto {
  userId: string | null;
  photo: (AvatarPhoto & { source: string; setBy: { name: string } | null }) | null;
}

const token = () => SecureStore.getItemAsync("leadfair.token");
const cacheKey = (label: string) => `profile.photo:${label}`;

async function call(
  base: string,
  method: "GET" | "PUT" | "DELETE",
  body?: unknown,
): Promise<{ ok: boolean; status: number; json: any }> {
  const tk = await token();
  if (!tk) return { ok: false, status: 401, json: null };
  const ctl = new AbortController();
  const h = setTimeout(() => ctl.abort(), 15_000);
  try {
    const res = await fetch(`${base.replace(/\/+$/, "")}/api/me/photo`, {
      method,
      headers: { authorization: `Bearer ${tk}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: ctl.signal,
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { ok: res.ok, status: res.status, json };
  } finally {
    clearTimeout(h);
  }
}

function parseOwn(j: any): OwnPhoto {
  const p = readPhoto(j?.photo);
  return {
    userId: typeof j?.userId === "string" ? j.userId : null,
    photo: p
      ? {
          ...p,
          source: String(j.photo.source ?? "self"),
          setBy: j.photo.setBy?.name ? { name: String(j.photo.setBy.name) } : null,
        }
      : null,
  };
}

/** Picked image -> centre square, 512 px PNG (base64) + a preview uri. */
async function squarePng(asset: ImagePicker.ImagePickerAsset): Promise<{ base64: string; uri: string }> {
  const side = Math.min(asset.width, asset.height);
  const ctx = ImageManipulator.manipulate(asset.uri);
  if (asset.width !== asset.height)
    ctx.crop({
      originX: Math.floor((asset.width - side) / 2),
      originY: Math.floor((asset.height - side) / 2),
      width: side,
      height: side,
    });
  if (side > UPLOAD_SIDE) ctx.resize({ width: UPLOAD_SIDE, height: UPLOAD_SIDE });
  const ref = await ctx.renderAsync();
  const out = await ref.saveAsync({ format: SaveFormat.PNG, base64: true });
  if (!out.base64) throw new Error("no image data");
  return { base64: out.base64, uri: out.uri };
}

export function ProfilePhoto() {
  const s = useSession();
  const t = useTheme();
  const c = t.color;
  const { t: tr } = useI18n();
  const [own, setOwn] = useState<OwnPhoto>({ userId: null, photo: null });
  const [picked, setPicked] = useState<{ base64: string; uri: string } | null>(null);
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [msg, setMsg] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const online = isOnline();

  const apply = useCallback(
    async (v: OwnPhoto, persist: boolean) => {
      setOwn(v);
      setOwnPhoto(v.userId, v.photo ? { url: v.photo.url, sha: v.photo.sha } : null, s.apiBase);
      if (persist && s.local)
        await kvSet(s.local, cacheKey(s.label), JSON.stringify({ userId: v.userId, photo: v.photo })).catch(() => {});
    },
    [s.apiBase, s.local, s.label],
  );

  // cached first (offline), then the server's answer
  useEffect(() => {
    if (!s.local) return;
    let live = true;
    void (async () => {
      try {
        const raw = await kvGet(s.local!, cacheKey(s.label));
        if (raw && live) await apply(parseOwn(JSON.parse(raw)), false);
      } catch {
        /* no cache */
      }
      if (!isOnline()) return;
      const r = await call(s.apiBase, "GET").catch(() => null);
      if (live && r?.ok) await apply(parseOwn(r.json), true);
    })();
    return () => {
      live = false;
    };
  }, [s.local, s.label, s.apiBase, apply]);

  const choose = async (from: "camera" | "gallery") => {
    setMsg(null);
    const opts: ImagePicker.ImagePickerOptions = {
      mediaTypes: ["images"],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 1,
      exif: false,
    };
    let res: ImagePicker.ImagePickerResult;
    if (from === "camera") {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) return setMsg({ text: tr("photo.camera.denied"), tone: "error" });
      res = await ImagePicker.launchCameraAsync({ ...opts, cameraType: ImagePicker.CameraType.front });
    } else res = await ImagePicker.launchImageLibraryAsync(opts);
    const a = res.canceled ? null : res.assets?.[0];
    if (!a) return;
    try {
      setPicked(await squarePng(a));
    } catch {
      setMsg({ text: tr("photo.failed"), tone: "error" });
    }
  };

  const save = async () => {
    if (!picked) return;
    setBusy("save");
    setMsg(null);
    const r = await call(s.apiBase, "PUT", { contentType: "image/png", dataBase64: picked.base64 }).catch(() => null);
    setBusy(null);
    if (!r?.ok) return setMsg({ text: tr("photo.failed"), tone: "error" });
    setPicked(null);
    await apply(parseOwn(r.json), true);
    setMsg({ text: tr("photo.saved"), tone: "ok" });
  };

  const remove = async () => {
    setBusy("remove");
    setMsg(null);
    const r = await call(s.apiBase, "DELETE").catch(() => null);
    setBusy(null);
    if (!r?.ok && r?.status !== 404) return setMsg({ text: tr("photo.failed"), tone: "error" });
    await apply({ userId: own.userId, photo: null }, true);
    setMsg({ text: tr("photo.removed"), tone: "ok" });
  };

  const line = (text: string, testID?: string) => (
    <Text testID={testID} style={{ ...typeRole(t, "support"), color: c.muted }}>
      {text}
    </Text>
  );
  const p = own.photo;
  return (
    <View testID="settings-photo" style={{ gap: t.space[2] }}>
      <Text accessibilityRole="header" style={{ ...typeRole(t, "label", "semibold"), color: c.muted }}>
        {tr("photo.section")}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[3] }}>
        <View accessible accessibilityLabel={p ? tr("photo.a11y.current") : tr("photo.a11y.none")}>
          <MemberAvatar
            testID="settings-photo-avatar"
            name={s.label}
            me
            photo={p ? { url: p.url, sha: p.sha } : null}
            size="lg"
          />
        </View>
        <View style={{ flex: 1, gap: t.space[1] }}>
          {line(tr("photo.sub"))}
          {p?.setBy
            ? line(
                p.source === "import"
                  ? tr("photo.imported", { name: p.setBy.name })
                  : tr("photo.setBy", { name: p.setBy.name }),
                "settings-photo-setby",
              )
            : null}
        </View>
      </View>
      {picked ? (
        <View testID="settings-photo-preview" style={{ gap: t.space[2], alignItems: "flex-start" }}>
          {line(tr("photo.preview"))}
          <Image
            source={{ uri: picked.uri }}
            accessibilityLabel={tr("photo.preview")}
            style={{ width: t.space[16] * 2, height: t.space[16] * 2, borderRadius: t.space[16] }}
          />
          <View style={{ flexDirection: "row", gap: t.touch.gap, alignSelf: "stretch" }}>
            <Button
              testID="settings-photo-use"
              label={tr("photo.use")}
              onPress={save}
              loading={busy === "save"}
              disabled={!online}
              flex={1}
            />
            <Button
              testID="settings-photo-cancel"
              variant="secondary"
              label={tr("photo.cancel")}
              onPress={() => setPicked(null)}
              flex={1}
            />
          </View>
        </View>
      ) : (
        <View style={{ gap: t.space[2] }}>
          <View style={{ flexDirection: "row", gap: t.touch.gap }}>
            <Button
              testID="settings-photo-take"
              variant="secondary"
              icon="camera-outline"
              label={tr("photo.take")}
              onPress={() => void choose("camera")}
              disabled={!online}
              flex={1}
              size="min"
            />
            <Button
              testID="settings-photo-pick"
              variant="secondary"
              icon="images-outline"
              label={tr("photo.pick")}
              onPress={() => void choose("gallery")}
              disabled={!online}
              flex={1}
              size="min"
            />
          </View>
          {p ? (
            <Button
              testID="settings-photo-remove"
              variant="danger-secondary"
              label={tr("photo.remove")}
              onPress={remove}
              loading={busy === "remove"}
              disabled={!online}
              size="min"
            />
          ) : null}
        </View>
      )}
      {!online ? line(tr("photo.offline"), "settings-photo-offline") : line(tr("photo.visibility"))}
      {msg ? (
        <Text
          testID={`settings-photo-msg-${msg.tone}`}
          accessibilityLiveRegion="polite"
          style={{ ...typeRole(t, "support", "semibold"), color: msg.tone === "ok" ? c.text : c.danger }}
        >
          {msg.text}
        </Text>
      ) : null}
    </View>
  );
}
