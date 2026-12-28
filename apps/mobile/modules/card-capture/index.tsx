// LeadFair card capture: native camera view with card quad detection, auto-capture,
// perspective crop, on-device OCR and barcode reading; gallery/share import; fixture frames.
// Android: CameraX + ML Kit (android/). iOS: same interface (ios/), verified in the device lab only.
import { requireNativeModule, requireNativeView } from "expo";
import { forwardRef, useImperativeHandle, useRef, type ComponentType } from "react";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

export type CameraMode = "card" | "code" | "batch";

export interface OcrLine {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  confidence: number;
}
export interface OcrPayload {
  text: string;
  lines: OcrLine[];
  ms: number;
  /** degrees the stored card was turned into reading orientation (0, 90, 180, 270) */
  rotation?: number;
  error?: string;
}
export interface CapturedImage {
  id: string;
  /** opaque `leadfaircard://<id>` ref of the encrypted card (<= 300 KB JPEG inside); never a path, never base64 on the capture path */
  uri: string;
  width: number;
  height: number;
  bytes: number;
  /** false: no card edges were found, the whole frame was kept ("Adjust crop" is offered) */
  cropped: boolean;
  /** card corners in the upright source frame: x0,y0,..,x3,y3 (tl, tr, br, bl) */
  corners: number[];
  sourceWidth: number;
  sourceHeight: number;
  warpMs: number;
  encodeMs: number;
}
export interface CaptureEvent extends CapturedImage {
  auto: boolean;
  t: number;
  shutterT: number;
  /** when the analyser first saw this card's quad (detection + hold are part of the capture time) */
  firstSeenT: number;
  convertMs: number;
  /** camera frame rotation (90 on a portrait phone, also for fixtures) */
  rotation: number;
  /** fixture builds only: the fixture file the frame came from */
  fixture?: string | null;
}
export interface ImportResult extends CapturedImage {
  ocr: OcrPayload | null;
}
export interface FrameSourceSpec {
  /** paths relative to the fixture dir on the device */
  files: string[];
  intervalMs?: number;
  loop?: boolean;
}

type Ev<T> = (e: NativeSyntheticEvent<T>) => void;
export interface CardCameraProps extends ViewProps {
  mode: CameraMode;
  autoCapture?: boolean;
  /** false pauses the camera (idle, screen hidden): resumes in <= 1 s */
  active?: boolean;
  idleMs?: number;
  frameSource?: FrameSourceSpec | null;
  quadColor?: string;
  quadReadyColor?: string;
  /** OS reduce-motion: outline changes are immediate (no fade, settle or colour cross-fade) */
  reducedMotion?: boolean;
  /** lock settle animation and opacity/colour fade, ms (tokens motion.duration.base / .fast) */
  settleMs?: number;
  fadeMs?: number;
  /** timing.autocapture-hold: still + sharp + locked this long before auto-capture (default 400) */
  holdMs?: number;
  /** light haptic tick when the card locks (default true) */
  lockHaptic?: boolean;
  /** soft tick on capture (tokens.feedback.sound-capture; default false) */
  captureSound?: boolean;
  onReady?: Ev<{ t: number; startMs: number }>;
  /** "ready" = locked (card gate passed, held still); fps / analysisMs = analysis rate and cost per frame (last 5 s) */
  onQuad?: Ev<{
    state: "none" | "seen" | "ready" | "not_card";
    holdMs: number;
    sharpness: number;
    fps?: number;
    analysisMs?: number;
  }>;
  /** fromCard: a code found while Card mode held a quad (a badge is read as a code, not stored as a card) */
  onCode?: Ev<{ payload: string; format: number; t: number; fromCard: boolean }>;
  onShutter?: Ev<{ t: number; auto: boolean }>;
  onCaptured?: Ev<CaptureEvent>;
  onOcr?: Ev<OcrPayload & { id: string }>;
  onNoEdges?: Ev<{ t: number }>;
  onIdle?: Ev<{ t: number; idleMs: number }>;
  onError?: Ev<{ code: string }>;
}

export interface RecorderStatus {
  recording: boolean;
  remaining: number;
  clips: number;
  frames: number;
  lastClip: string | null;
  path: string;
}

export interface CardCameraHandle {
  /** manual shutter: crops when edges are known, else keeps the whole frame (cropped=false) */
  shutter(): Promise<void>;
}

interface NativeModuleShape {
  en1Enabled(): boolean;
  en1Dir(): string | null;
  /** fixture builds only: refs of fixture files that stand in for shared photos */
  en1ImportRefs(names: string[]): string[];
  /** fixture builds only: stored-file counters (wipe and encryption checks) */
  en1Stats(): { files: number; full: number; plaintext: boolean } | null;
  hasPendingShare(): boolean;
  /** staged copies of shared images (copied natively while the grant was valid) + failed reasons. Consumed. */
  takeSharedImages(): { uris: string[]; failed: string[]; staging: number };
  /** system picker; resolves with staged copies */
  pickImages(): Promise<string[]>;
  processImage(ref: string): Promise<ImportResult>;
  readCardBase64(ref: string): Promise<string | null>;
  thumbnail(ref: string): Promise<string | null>;
  releaseFull(ref: string): boolean;
  deleteImage(ref: string): boolean;
  sweep(keep: string[]): number;
  wipeAll(): boolean;
  /** dev menu: record the next n analysed card-mode frames (replay clips, e2e/capture/tools/pull-frames.sh) */
  recordFrames(n: number): RecorderStatus;
  recorderStatus(): RecorderStatus;
  stopRecordingFrames(): RecorderStatus;
  deleteRecordedFrames(): boolean;
  addListener(name: "onShare", cb: (e: { count: number }) => void): { remove(): void };
}

export const CardCapture = requireNativeModule<NativeModuleShape>("CardCapture");

const Native = requireNativeView("CardCapture") as ComponentType<CardCameraProps & { ref?: unknown }>;

export const CardCameraView = forwardRef<CardCameraHandle, CardCameraProps>(function CardCameraView(props, ref) {
  const inner = useRef<{ shutter(): Promise<void> } | null>(null);
  useImperativeHandle(ref, () => ({ shutter: () => inner.current?.shutter() ?? Promise.resolve() }), []);
  return <Native {...props} ref={inner} />;
});
