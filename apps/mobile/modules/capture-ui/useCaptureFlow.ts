// One CaptureFlow per session (camera screen and import share it). Network: POST /api/extract with
// the session token (read from the keystore).
// Images are encrypted natively; JS only moves opaque refs, and decrypted bytes only on the upload path.
import { useEffect, useMemo } from "react";
import { useQuery } from "@powersync/react-native";
import * as SecureStore from "expo-secure-store";
import NetInfo from "@react-native-community/netinfo";
import { getLocales } from "expo-localization";
import { CaptureFlow, type ExtractApi, type LeadRepo } from "@leadfair/capture-core";
import { CardCapture } from "../card-capture";
import { useSession } from "../../src/session";
import { canTryNetwork } from "../../src/net";
import { ins } from "./ins";

// any connected network counts (src/net.ts): Google's reachability check is not our API
let online = true;
NetInfo.addEventListener((s) => {
  const was = online;
  online = canTryNetwork(s);
  ins("net.state", { connected: s.isConnected, reachable: s.isInternetReachable, type: s.type, online });
  if (!was && online) for (const f of flows.values()) void f.step().catch(() => {});
});

const flows = new Map<LeadRepo, CaptureFlow>();

/** Sign-out / remote wipe: drop the flows (no pending send goes out with another login's token) and every stored card. */
export function wipeCaptures() {
  flows.clear();
  try {
    CardCapture.wipeAll();
  } catch {
    /* nothing stored */
  }
}

class ExtractHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

function extractApi(base: string): ExtractApi {
  return {
    async extract(body) {
      const token = await SecureStore.getItemAsync("leadfair.token");
      if (!token) throw new ExtractHttpError(401); // signed out meanwhile: never sent without auth
      const ctl = new AbortController();
      const h = setTimeout(() => ctl.abort(), 9_000);
      try {
        const res = await fetch(`${base}/api/extract`, {
          method: "POST",
          signal: ctl.signal,
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });
        if (res.status === 202) return { status: "queued" };
        if (!res.ok) throw new ExtractHttpError(res.status);
        const j = (await res.json()) as { fields?: Record<string, string> };
        return { status: "done", fields: j.fields ?? {} };
      } finally {
        clearTimeout(h);
      }
    },
  };
}

export function useCaptureFlow(): CaptureFlow | null {
  const s = useSession();
  const flow = useMemo(() => {
    if (!s.repo || s.status !== "ready") return null;
    let f = flows.get(s.repo);
    if (!f) {
      f = new CaptureFlow({
        repo: s.repo,
        api: extractApi(s.apiBase),
        online: () => online,
        locale: getLocales()[0]?.languageTag,
        readImage: async (ref) => {
          const b64 = await CardCapture.readCardBase64(ref);
          return b64 ? `data:image/jpeg;base64,${b64}` : null;
        },
        releaseImage: (ref) => void CardCapture.releaseFull(ref),
        deleteImage: (ref) => void CardCapture.deleteImage(ref),
        sweepFiles: (keep) => void CardCapture.sweep(keep),
        wipeFiles: () => void CardCapture.wipeAll(),
        schedule: (fn, ms) => void setTimeout(fn, ms),
        trace: (name, attrs) => ins(name, attrs),
      });
      flows.set(s.repo, f);
    }
    return f;
  }, [s.repo, s.apiBase, s.status]);
  useEffect(() => {
    void flow?.step().catch(() => {});
  }, [flow]);
  // a lead that leaves the phone by sync (DSAR erasure, retention, server delete) takes its encrypted card
  // files with it at once, not only at the next capture
  const leads = useQuery<{ n: number }>("SELECT count(*) AS n FROM leads", []).data[0]?.n ?? -1;
  useEffect(() => {
    if (leads >= 0) void flow?.sweep().catch(() => {});
  }, [flow, leads]);
  return flow;
}

export const isOnline = () => online;
