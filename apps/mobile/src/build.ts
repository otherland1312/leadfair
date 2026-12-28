// What kind of build this is, as plain data, so the decisions below are unit-tested without React Native.
// src/build-env.ts fills it from the bundler's compile-time values (__DEV__, EXPO_PUBLIC_*).
export interface BuildKind {
  /** a development build (Metro, __DEV__) */
  dev: boolean;
  /** the fixture build for device tests (EXPO_PUBLIC_EN1=1): fixture frames instead of the camera, status lines */
  fixture: boolean;
  /** EXPO_PUBLIC_API_URL as set at build time */
  apiUrl: string | undefined;
  android: boolean;
}

/** Port of the local development API (`pnpm dev:api`, PORT in .env.example). */
export const DEV_API_PORT = 8787;

/**
 * The API the app talks to before anyone signed in. A release build uses only EXPO_PUBLIC_API_URL; without it
 * there is no server (null) and the sign-in screen says that the build is not configured. A dev build falls back to
 * the local dev API (the Android emulator reaches the host as 10.0.2.2).
 */
export function apiBaseFor(b: BuildKind): string | null {
  const url = b.apiUrl?.trim().replace(/\/+$/, "");
  if (url) return url;
  if (!b.dev) return null;
  return `http://${b.android ? "10.0.2.2" : "localhost"}:${DEV_API_PORT}`;
}

/** Capture timing events go to the device log (for the device-test reports) in dev and fixture builds only. */
export function captureLogEnabled(b: BuildKind): boolean {
  return b.dev || b.fixture;
}
