// @relation(US-117, scope=file)
// Live reads for the consent screens: the synced published texts and the network state for a
// truthful completion toast.
import { useEffect, useMemo, useState } from "react";
import { usePowerSync, useQuery } from "@powersync/react-native";
import { useNetInfo } from "@react-native-community/netinfo";
import type { ConsentTextRow } from "./texts.ts";

/**
 * Every published version of the workspace (the device table holds the whole history with valid_from).
 * `loaded` = the first local query result is in: before it the screens offer no consent control, so
 * nothing is ever asked on the draft wording only because the read had not returned yet.
 * `SELECT *` so a future `privacy_url` column arrives without a code change.
 */
export function useConsentTexts(): { rows: readonly ConsentTextRow[]; loaded: boolean } {
  const q = useQuery<ConsentTextRow>("SELECT * FROM consent_texts");
  const db = usePowerSync();
  // the live query once stayed "loading" and the visitor screen had no box at all; a direct
  // read after 800 ms is the fallback, so the box always becomes usable (with the published wording)
  const [direct, setDirect] = useState<readonly ConsentTextRow[] | null>(null);
  useEffect(() => {
    if (!q.isLoading) return;
    const h = setTimeout(
      () =>
        void db
          .getAll<ConsentTextRow>("SELECT * FROM consent_texts")
          .then(setDirect)
          .catch(() => {}),
      800,
    );
    return () => clearTimeout(h);
  }, [q.isLoading, db]);
  const loaded = !q.isLoading || direct !== null;
  const rows = !q.isLoading ? q.data : (direct ?? q.data);
  return useMemo(() => ({ rows, loaded }), [rows, loaded]);
}

export function useOnline(): boolean {
  const n = useNetInfo();
  return n.isConnected !== false && n.isInternetReachable !== false;
}
