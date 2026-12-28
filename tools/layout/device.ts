// adb side of the layout check: trigger the EN-1 layout probe, read its JSON, take a screenshot.
// Emulators only: a physical phone is for a manual device session, never an automated target.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { signature, type Probe } from "./invariants.ts";

const run = promisify(execFile);
export const APP = "app.leadfair.capture";
export const ACTION = "app.leadfair.LAYOUT_PROBE";

/** Refuse anything but an emulator, and the shared development emulator. */
export function guardSerial(
  serial: string,
  refused = (process.env.LAYOUT_REFUSE_SERIALS ?? "emulator-5554").split(","),
): void {
  if (!/^emulator-\d+$/.test(serial)) throw new Error(`refusing ${serial}: the layout check runs on emulators only`);
  if (refused.includes(serial)) throw new Error(`refusing ${serial}: reserved (LAYOUT_REFUSE_SERIALS)`);
}

const adb = async (serial: string, args: string[], encoding: "utf8" | "buffer" = "utf8") =>
  (
    await run(process.env.ADB ?? "adb", ["-s", serial, ...args], {
      encoding: encoding as BufferEncoding,
      maxBuffer: 64 * 1024 * 1024,
    })
  ).stdout as unknown as string & Buffer;

export async function probe(serial: string): Promise<Probe> {
  const out = String(await adb(serial, ["shell", "am", "broadcast", "-a", ACTION, "-p", APP]));
  const m = /result=(\d+), data="([^"]*)"/.exec(out);
  if (!m || m[1] !== "1")
    throw new Error(
      `layout probe did not answer (EN-1 build with the probe installed and the app in front?): ${out.trim().split("\n").pop()}`,
    );
  return JSON.parse(String(await adb(serial, ["exec-out", "cat", m[2]!]))) as Probe;
}

/** Probe until two probes in a row have the same geometry (animations, late data); at most `tries`. */
export async function settledProbe(
  serial: string,
  tries = 8,
  gapMs = 350,
): Promise<{ probe: Probe; settled: boolean }> {
  let last = await probe(serial);
  for (let i = 1; i < tries; i++) {
    await new Promise((r) => setTimeout(r, gapMs));
    const next = await probe(serial);
    if (signature(next) === signature(last)) return { probe: next, settled: true };
    last = next;
  }
  return { probe: last, settled: false };
}

export async function screenshot(serial: string): Promise<Buffer> {
  return Buffer.from(await adb(serial, ["exec-out", "screencap", "-p"], "buffer"));
}

export async function deviceUp(serial: string): Promise<boolean> {
  try {
    return String(await adb(serial, ["get-state"])).trim() === "device";
  } catch {
    return false;
  }
}
