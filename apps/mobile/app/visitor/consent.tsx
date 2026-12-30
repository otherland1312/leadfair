// @relation(US-231, US-223, US-117, scope=file)
// Visitor screen "For you / Für Sie" (optional per D18/D22 (3)): staff hands the
// phone over from the consent step. Only visitor content inside the VisitorFrame: the DPO-published
// consent text in the visitor's language as one large box, the privacy notice in a sheet (opening it never
// ticks anything), how to withdraw, an optional signature, and "Give back to staff". No score, rating,
// type, step counter or staff text. A tick stores method `visitor_screen` with the version, id and language
// of the text shown at that tick; a later language switch keeps the tick and its recorded language.
// The box is ticked only by the visitor's own tick on this screen: an answer staff
// recorded is said in a sentence, with "No, I do not agree" for a spoken yes. Giving the phone back without
// any answer records "shown, no answer", never a no. Partner sharing only in a language with a
// published partner text and once the contract stores per-purpose evidence.
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { Icon } from "../../src/components/Icon";
import { consentOf } from "@leadfair/capture-core";
import { VisitorFrame, visitorText } from "../../src/components/VisitorFrame";
import { PressableBase } from "../../src/components/PressableBase";
import { Button } from "../../src/components/Button";
import { useLead } from "../../src/hooks";
import { useCore } from "../../src/session";
import { translate, useI18n, type MessageKey } from "../../src/i18n";
import { sizes, typeRole, useTheme } from "../../src/theme";
import { NoticeSheet } from "../../src/consent/NoticeSheet";
import { SignatureField } from "../../src/consent/SignatureField";
import { useConsentTexts } from "../../src/consent/hooks";
import { markShownNoAnswer } from "../../src/consent/session";
import {
  answerMethod,
  answerOf,
  marketingPatch,
  partnerPatch,
  perPurposeOnServer,
  setVisitorLanguage,
  shownNoAnswerPatch,
  signaturePatch,
  visitorTicked,
  type ConsentRecord,
} from "../../src/consent/record";
import {
  offersPartnerSharing,
  shownText,
  visitorLangOf,
  type ShownText,
  type VisitorLang,
} from "../../src/consent/texts";

type Box = "marketingEmail" | "partnerShare";

export default function VisitorConsentScreen() {
  const { id, lang } = useLocalSearchParams<{ id: string; lang?: string }>();
  const { repo } = useCore();
  const lead = useLead(id);
  const { rows: texts, loaded } = useConsentTexts();
  const { lang: staffLang } = useI18n();
  const t = useTheme();
  const c = t.color;
  // the staff step passes the language it showed; the stored conversation language is the fallback
  const [vl, setVl] = useState<VisitorLang>(() => visitorLangOf(lang ?? lead?.visitor_language, staffLang));
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  // m1: the visitor's last tap wins at once (a quick tick + untick never stores two yeses)
  const [local, setLocal] = useState<Partial<Record<Box, boolean>>>({});
  const acted = useRef(false);
  const vt = (k: MessageKey) => translate(vl, k);
  const guard = (p: Promise<unknown>) => void p.catch(() => setFailed(true));

  const consent = lead ? (consentOf(lead) as ConsentRecord | null) : null;
  const answer = answerOf(consent);
  const method = answerMethod(consent);
  const marketing = shownText(texts, "marketing_email", vl);
  const partner = shownText(texts, "partner_sharing", vl);
  const notice = shownText(texts, "capture_notice", vl);
  const withPartner = offersPartnerSharing(texts, vl, perPurposeOnServer());
  const ticked = (k: Box) => local[k] ?? visitorTicked(consent, k);
  // the signature field and the give-back read the current values (no stale closures)
  const latest = useRef({ consent, marketing });
  latest.current = { consent, marketing };

  useEffect(() => {
    setLocal((cur) => {
      const next = { ...cur };
      for (const k of Object.keys(cur) as Box[]) if (visitorTicked(consent, k) === cur[k]) delete next[k];
      return Object.keys(next).length === Object.keys(cur).length ? cur : next;
    });
  }, [consent]);

  const giveBack = () => {
    const cur = latest.current;
    if (!acted.current) {
      const p = shownNoAnswerPatch(cur.consent, cur.marketing, new Date());
      if (p) {
        markShownNoAnswer(id);
        guard(repo.patchConsent(id, p));
      }
    }
    router.back();
  };
  const switchLang = (l: VisitorLang) => {
    setVl(l);
    if (lead && lead.visitor_language !== l) guard(setVisitorLanguage(repo, lead.id, l));
  };
  const answerOn = (key: Box, on: boolean, shown: ShownText) => {
    if (!lead) return;
    acted.current = true;
    setLocal((cur) => ({ ...cur, [key]: on }));
    const now = new Date();
    guard(
      repo.patchConsent(
        lead.id,
        key === "marketingEmail"
          ? marketingPatch(on, "visitor_screen", shown, now, consent)
          : partnerPatch(on, consent, shown, now),
      ),
    );
    if (lead.visitor_language !== shown.language) guard(setVisitorLanguage(repo, lead.id, shown.language));
  };

  const box = (key: Box, shown: ShownText, sub: string) => {
    const on = ticked(key);
    return (
      <PressableBase
        testID={`visitor-box-${key}`}
        size="booth"
        feedback="select"
        accessibilityRole="checkbox"
        accessibilityState={{ checked: on }}
        accessibilityLabel={`${shown.body} ${sub}`}
        onPress={() => answerOn(key, !on, shown)}
        style={{
          flexDirection: "row",
          gap: t.space[3],
          padding: t.space[4],
          borderRadius: t.radius.md,
          borderWidth: t.borderWidth.control,
          borderColor: on ? c.brand : c.borderStrong,
          backgroundColor: on ? c.brandSubtle : c.surface,
        }}
      >
        <View
          style={{
            width: t.space[8],
            height: t.space[8],
            borderRadius: t.radius.sm,
            borderWidth: t.borderWidth.control,
            borderColor: on ? c.brand : c.borderStrong,
            backgroundColor: on ? c.brand : c.surface,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {on ? <Icon name="checkmark" size={sizes(t).icon.md} color={c.onBrand} /> : null}
        </View>
        <View style={{ flex: 1, gap: t.space[1] }}>
          <Text testID={`visitor-text-${key}`} style={visitorText(t)}>
            {shown.body}
          </Text>
          <Text style={{ ...typeRole(t, "support"), color: c.muted }}>{sub}</Text>
        </View>
      </PressableBase>
    );
  };

  const spokenLine =
    method === "spoken" && !ticked("marketingEmail")
      ? vt(answer === "yes" ? "visitor.spoken.yes" : "visitor.spoken.no")
      : null;
  const declined = method === "visitor_screen" && answer === "no" && !ticked("marketingEmail");

  return (
    <>
      <Stack.Screen options={{ gestureEnabled: false, animation: "fade" }} />
      <VisitorFrame lang={vl} onLang={switchLang} onGiveBack={giveBack}>
        <Text testID="visitor-intro" style={visitorText(t)}>
          {vt("visitor.intro")}
        </Text>
        {spokenLine ? (
          <Text testID="visitor-spoken" style={{ ...visitorText(t), fontWeight: t.font.weight.semibold }}>
            {spokenLine}
          </Text>
        ) : null}
        {/* the box is there from the first frame; until the texts are read it is a same-size, inactive placeholder */}
        {loaded ? (
          box("marketingEmail", marketing, vt(lead?.email ? "visitor.confirm" : "visitor.confirm.later"))
        ) : (
          <View
            testID="visitor-box-marketingEmail"
            accessibilityState={{ disabled: true, busy: true }}
            style={{
              minHeight: t.touch.booth * 2,
              borderRadius: t.radius.md,
              borderWidth: t.borderWidth.control,
              borderColor: c.borderStrong,
              backgroundColor: c.surfaceSunken,
            }}
          />
        )}
        {method === "spoken" && answer === "yes" && !ticked("marketingEmail") ? (
          <Button
            testID="visitor-decline"
            variant="secondary"
            label={vt("visitor.decline")}
            onPress={() => answerOn("marketingEmail", false, marketing)}
          />
        ) : null}
        {declined ? (
          <Text testID="visitor-declined" style={visitorText(t)}>
            {vt("visitor.declined")}
          </Text>
        ) : null}
        {loaded && withPartner ? box("partnerShare", partner, vt("visitor.optional")) : null}
        <Text testID="visitor-withdraw" style={{ ...visitorText(t), color: c.muted }}>
          {vt("visitor.withdraw")}
        </Text>
        <PressableBase
          testID="visitor-notice"
          size="booth"
          accessibilityRole="button"
          accessibilityLabel={vt("visitor.notice")}
          onPress={() => setNoticeOpen(true)}
          style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}
        >
          <Icon
            name="document-text-outline"
            size={sizes(t).icon.md}
            color={c.brandText}
            alignTo={{ size: t.font.size.visitor }}
          />
          <Text style={{ ...visitorText(t), color: c.brandText, textDecorationLine: "underline" }}>
            {vt("visitor.notice")}
          </Text>
        </PressableBase>
        <SignatureField
          value={consent?.signature ?? ""}
          label={vt("visitor.signature")}
          clearLabel={vt("sig.clear")}
          onChange={(path) =>
            guard(
              repo.patchConsent(id, signaturePatch(path, latest.current.consent, latest.current.marketing, new Date())),
            )
          }
        />
        {failed ? (
          <Text
            testID="visitor-savefailed"
            accessibilityLiveRegion="assertive"
            style={{ ...visitorText(t), color: c.danger }}
          >
            {vt("visitor.savefailed")}
          </Text>
        ) : null}
      </VisitorFrame>
      <NoticeSheet open={noticeOpen} onClose={() => setNoticeOpen(false)} notice={notice} />
    </>
  );
}
