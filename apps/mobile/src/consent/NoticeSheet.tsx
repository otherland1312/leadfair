// @relation(US-233-AC1, US-231-AC2, scope=file)
// Art. 14 privacy notice sheet. One sheet for both audiences: on the staff step
// it is turned towards the visitor (QR first), on the visitor screen it is read in place. It shows the
// published `capture_notice` text in the visitor's language and a QR to the full privacy page: the notice's
// declared privacy URL, else only a link the notice labels as its privacy page (m8, `privacyLink`), never
// any other link; the host is printed under the QR. Opening or closing it never changes a consent box.
import { ScrollView, Text, useWindowDimensions } from "react-native";
import { BottomSheet } from "../components/BottomSheet";
import { visitorText } from "../components/VisitorFrame";
import { translate } from "../i18n";
import { typeRole, useTheme } from "../theme";
import { QrCode } from "./QrCode";
import { qrUrl, urlHost } from "./qr.ts";
import { privacyLink, type ShownText } from "./texts.ts";

export function NoticeSheet({
  open,
  onClose,
  notice,
  staffHint,
}: {
  open: boolean;
  onClose: () => void;
  notice: ShownText;
  staffHint?: string;
}) {
  const t = useTheme();
  const { width, height } = useWindowDimensions();
  const vt = (k: "visitor.notice.title" | "visitor.notice.scan" | "visitor.notice.qr") => translate(notice.language, k);
  const url = qrUrl(privacyLink(notice));
  const qr = Math.min(width - 2 * t.rhythm.insetScreen, t.touch.booth * 4);
  return (
    <BottomSheet open={open} onClose={onClose} title={vt("visitor.notice.title")} testID="notice-sheet">
      {url ? (
        <>
          <QrCode testID="notice-qr" value={url} size={qr} label={vt("visitor.notice.qr")} />
          <Text
            testID="notice-host"
            style={{ ...typeRole(t, "support", "semibold"), color: t.color.text, textAlign: "center" }}
          >
            {urlHost(url)}
          </Text>
          <Text style={{ ...typeRole(t, "support"), color: t.color.muted, textAlign: "center" }}>
            {vt("visitor.notice.scan")}
          </Text>
        </>
      ) : staffHint ? (
        <Text testID="notice-nolink" style={{ ...typeRole(t, "support"), color: t.color.muted }}>
          {staffHint}
        </Text>
      ) : null}
      <ScrollView style={{ maxHeight: (height * t.layout.sheetMax) / 2 }}>
        <Text testID="notice-text" style={visitorText(t)}>
          {notice.body}
        </Text>
      </ScrollView>
    </BottomSheet>
  );
}
