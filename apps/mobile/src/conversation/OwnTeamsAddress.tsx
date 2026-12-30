// @relation(US-248-AC4, scope=file)
// D36: booth staff set their own Teams address on the phone
// (the console refuses booth roles). Same three modes as the console profile; GET|PUT /api/teams/address/me. The server
// accepts the sign-in e-mail or an address in a sign-in domain of the workspace, unique among members; anything else
// answers "teams_address_needs_admin" (an admin sets it in the console) and is shown in words. Mounted in Settings.
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { Button } from "../components/Button";
import { Chip } from "../components/Chip";
import { TextField } from "../components/TextField";
import { useI18n } from "../i18n";
import { useSession } from "../session";
import { typeRole, useTheme } from "../theme";
import { teamsAddressPayload } from "./contact";

interface Own {
  mode: "default" | "custom" | "off";
  teamsAddress: string | null;
  signInEmail: string | null;
}
type Msg = "saved" | "invalid" | "needsAdmin" | "taken" | "failed" | null;

export function OwnTeamsAddress() {
  const s = useSession();
  const { t: tr } = useI18n();
  const t = useTheme();
  const c = t.color;
  const [own, setOwn] = useState<Own | null>(null);
  const [mode, setMode] = useState<Own["mode"]>("default");
  const [value, setValue] = useState("");
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void s.api?.get<Own>("/api/teams/address/me").then(
      (r) => {
        setOwn(r);
        setMode(r.mode);
        setValue(r.mode === "custom" ? (r.teamsAddress ?? "") : "");
      },
      () => {},
    );
  }, [s.api]);
  if (!own) return null;
  const line = (text: string, testID?: string, error = false) => (
    <Text testID={testID} style={{ ...typeRole(t, "support"), color: error ? c.danger : c.muted }}>
      {text}
    </Text>
  );
  const save = async () => {
    const body = teamsAddressPayload(mode, value);
    if (!body) return setMsg("invalid");
    setBusy(true);
    try {
      const r = await s.api!.put!<Own>("/api/teams/address/me", body);
      setOwn(r);
      setMsg("saved");
    } catch (e) {
      const code = (e as { body?: { error?: string } }).body?.error;
      setMsg(code === "teams_address_needs_admin" ? "needsAdmin" : code === "teams_address_taken" ? "taken" : "failed");
    } finally {
      setBusy(false);
    }
  };
  return (
    <View testID="settings-teams" style={{ gap: t.space[2] }}>
      <Text accessibilityRole="header" style={{ ...typeRole(t, "label", "semibold"), color: c.muted }}>
        {tr("teams.own.title")}
      </Text>
      {line(tr("teams.own.sub"))}
      <Text testID="settings-teams-current" style={{ ...typeRole(t, "body"), color: c.text }}>
        {own.mode === "off" || !own.teamsAddress ? tr("teams.own.off") : own.teamsAddress}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: t.touch.gap }}>
        <Chip
          testID="settings-teams-default"
          label={tr("teams.own.default", { email: own.signInEmail ?? "" })}
          selected={mode === "default"}
          onPress={() => (setMode("default"), setMsg(null))}
        />
        <Chip
          testID="settings-teams-custom"
          label={tr("teams.own.custom")}
          selected={mode === "custom"}
          onPress={() => (setMode("custom"), setMsg(null))}
        />
        <Chip
          testID="settings-teams-off"
          label={tr("teams.own.off")}
          selected={mode === "off"}
          onPress={() => (setMode("off"), setMsg(null))}
        />
      </View>
      {mode === "custom" ? (
        <TextField
          testID="settings-teams-input"
          label={tr("teams.own.input")}
          value={value}
          onChange={(v) => (setValue(v), setMsg(null))}
          keyboard="email-address"
          autoCapitalize="none"
          error={msg === "invalid" ? tr("teams.own.invalid") : undefined}
        />
      ) : null}
      <Button
        testID="settings-teams-save"
        variant="secondary"
        label={tr("teams.own.save")}
        loading={busy}
        onPress={() => void save()}
      />
      {msg === "saved" ? line(tr("teams.own.saved"), "settings-teams-saved") : null}
      {msg === "needsAdmin" || msg === "taken" || msg === "failed"
        ? line(tr(`teams.own.${msg}`), "settings-teams-error", true)
        : null}
    </View>
  );
}
