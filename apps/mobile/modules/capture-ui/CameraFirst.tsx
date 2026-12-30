// @relation(US-214, US-212, scope=file)
// Mounted once in the root layout:
// - D26: back from the pocket the app shows the screen that was active (no jump to the camera; a cold start
//   with an active event opens the camera, app/index.tsx); choosing an event opens the camera.
// -: a share that arrives (also after > 30 s in the background, also while the
//   camera is not mounted) goes to the import screen; camera-first never overrides it.
// - Sign-out and remote wipe delete every stored card and its key.
import { useEffect, useRef } from "react";
import { AppState } from "react-native";
import { router, usePathname } from "expo-router";
import { foregroundRoute, shouldOpenCameraOnEvent } from "@leadfair/capture-core";
import { CardCapture } from "../card-capture";
import { useSession } from "../../src/session";
import { wipeCaptures } from "./useCaptureFlow";

export function CameraFirst() {
  const s = useSession();
  const path = usePathname();
  const pathRef = useRef(path);
  pathRef.current = path;
  const leftAt = useRef<number | null>(null);
  const prevEvent = useRef<string | null | undefined>(undefined);
  const prevStatus = useRef(s.status);

  const goImport = () => {
    if (s.status === "ready" && s.eventId && !pathRef.current.startsWith("/import")) router.push("/import");
  };

  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background") leftAt.current = Date.now();
      if (state === "active" && leftAt.current !== null) {
        leftAt.current = null;
        // D26: the screen stays as it was left; only a share in flight moves to the import screen
        if (foregroundRoute(CardCapture.hasPendingShare()) === "/import") goImport();
      }
    });
    const share = CardCapture.addListener("onShare", goImport);
    if (CardCapture.hasPendingShare()) goImport();
    return () => {
      sub.remove();
      share.remove();
    };
  }, [s.status, s.eventId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // an event chosen while signed in (not the app start) opens the camera
    if (
      prevEvent.current !== undefined &&
      shouldOpenCameraOnEvent(prevEvent.current, s.eventId, s.status === "ready" && prevStatus.current === "ready")
    )
      setTimeout(() => router.replace("/scan"), 60);
    prevEvent.current = s.eventId;
  }, [s.eventId, s.status]);

  useEffect(() => {
    if ((prevStatus.current === "ready" && s.status === "signedOut") || s.wiped) wipeCaptures();
    prevStatus.current = s.status;
  }, [s.status, s.wiped]);

  return null;
}
