// When may background work (the capture flow's OCR text and photo upload) try the server? Whenever the phone is on a
// network. NetInfo's isInternetReachable is Android's NET_CAPABILITY_VALIDATED: whether Google's connectivity check
// answered. A hall Wi-Fi that blocks that check, or the seconds after a reconnect before the probe ran, still reach
// our API; a call that fails is retried with backoff, so trying costs nothing (US-203/AC2; seen in a nightly CI run).
// Status shown to people (offline banners) keeps using both flags.
export interface NetState {
  isConnected: boolean | null;
  isInternetReachable?: boolean | null;
}
export const canTryNetwork = (s: NetState): boolean => s.isConnected !== false;
