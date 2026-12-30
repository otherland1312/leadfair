// Fixture build only (EXPO_PUBLIC_EN1=1): the device tests feed fixture JPEGs through the real native pipeline
// instead of camera frames, and read status lines (counters, crop check, analysis speed) from the camera screen.
// Route params: `fx` (fixture files), `fxms` (frame interval), `fxloop`, `fxmode` (forced capture mode) and `labels`
// (the labelled card corners). `fxhud=0` hides the status lines (clean screenshots and recordings); the device
// flows keep them, they assert on them. In any other build this hook does nothing, and the native side refuses a
// frame source.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { quadIou, type CaptureMode } from "@leadfair/capture-core";
import { CardCapture, type CaptureEvent, type FrameSourceSpec } from "../card-capture";
import { ins, latency } from "./ins";

export const FIXTURE_BUILD = process.env.EXPO_PUBLIC_EN1 === "1";

export type FixtureParams = {
  fx?: string;
  fxms?: string;
  fxloop?: string;
  labels?: string;
  fxmode?: string;
  fxhud?: string;
};

/** The status lines show in the fixture build unless the route asks for a clean screen (`fxhud=0`). */
export function showFixtureHud(build: boolean, params: Pick<FixtureParams, "fxhud">): boolean {
  return build && params.fxhud !== "0";
}

export interface FixtureLines {
  stats: string;
  perf: string;
  crop: string;
}

export function useFixtureSource(params: FixtureParams, counts: { stored: number; handled: number }) {
  const frameSource = useMemo<FrameSourceSpec | null>(() => {
    if (!FIXTURE_BUILD || !params.fx) return null;
    return { files: String(params.fx).split(","), intervalMs: Number(params.fxms ?? 900), loop: params.fxloop === "1" };
  }, [params.fx, params.fxms, params.fxloop]);

  const labels = useRef<Record<string, number[]>>({});
  useEffect(() => {
    if (!FIXTURE_BUILD || !params.labels) return;
    const dir = CardCapture.en1Dir();
    if (!dir) return;
    void fetch(`${dir}/${params.labels}`)
      .then((r) => r.json())
      .then((j: { cards: { file: string; corners: number[][] }[] }) => {
        for (const cd of j.cards) labels.current[cd.file] = cd.corners.flat();
      })
      .catch(() => {});
  }, [params.labels]);

  // counters for Maestro and the run script, including the stored-file counters of the wipe and encryption checks
  const [stats, setStats] = useState("");
  useEffect(() => {
    if (!FIXTURE_BUILD) return;
    const st = setInterval(() => {
      const l = latency("capture.shutter", "toast.shown");
      const fs = CardCapture.en1Stats();
      setStats(
        `stored=${counts.stored} handled=${counts.handled} toast_p95=${l.p95} n=${l.n} files=${fs?.files ?? "-"} full=${fs?.full ?? "-"} plaintext=${fs?.plaintext ? 1 : 0}`,
      );
    }, 500);
    return () => clearInterval(st);
  }, [counts.stored, counts.handled]);

  const [perf, setPerf] = useState("");
  const onAnalysis = useCallback((fps?: number, analysisMs?: number) => {
    if (FIXTURE_BUILD && fps) setPerf(`fps=${fps.toFixed(1)} ms=${(analysisMs ?? 0).toFixed(1)}`);
  }, []);

  // @relation(US-202-AC3, scope=range_start)
  // crop quality against the labelled corners of the fixture on screen (on the device)
  const [crop, setCrop] = useState("");
  // @relation(US-202-AC3, scope=range_end)
  const checkCrop = useCallback(
    (ev: CaptureEvent) => {
      if (!frameSource) return;
      const file = ev.fixture || "";
      const truth = labels.current[file];
      const iou = truth && ev.corners.length === 8 ? quadIou(ev.corners, truth) : null;
      const aspect = Math.max(ev.width, ev.height) / Math.min(ev.width, ev.height);
      const ok = ev.cropped && ev.bytes <= 300 * 1024 && Math.abs(aspect - 1.6) < 0.05 && (iou === null || iou >= 0.9);
      setCrop(
        `${file.split("/").pop()} iou=${iou === null ? "-" : iou.toFixed(3)} ${Math.round(ev.bytes / 1024)}KB aspect=${aspect.toFixed(2)} rot=${ev.rotation} crop=${ok ? "ok" : "bad"}`,
      );
      ins("en1.crop", {
        file,
        iou: iou === null ? null : Math.round(iou * 1000) / 1000,
        bytes: ev.bytes,
        w: ev.width,
        h: ev.height,
        cropped: ev.cropped,
      });
    },
    [frameSource],
  );

  const forcedMode: CaptureMode | null =
    FIXTURE_BUILD && params.fxmode
      ? ((params.fxmode === "badge" || params.fxmode === "qr" ? "code" : params.fxmode) as CaptureMode)
      : null;

  return {
    /** fixture frames replace the camera: no camera permission needed */
    feeding: FIXTURE_BUILD && !!params.fx,
    frameSource,
    forcedMode,
    onAnalysis,
    checkCrop,
    lines: showFixtureHud(FIXTURE_BUILD, params)
      ? ({ stats, perf, crop: frameSource ? crop : "" } satisfies FixtureLines)
      : null,
  };
}
