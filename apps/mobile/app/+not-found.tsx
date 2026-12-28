// Unknown deep link or route: a calm "This link is not valid" with one way back, never expo-router's raw
// "Unmatched route" screen. Sign-in links in both forms (`leadfair://l/<token>`, `leadfair:///l/<token>`, https App
// Links) are mapped onto /login before routing (+native-intent.tsx, session/app-links.ts); anything else lands here.
import { router } from "expo-router";
import { Screen } from "../src/components/Screen";
import { EmptyState } from "../src/components/EmptyState";
import { useI18n } from "../src/i18n";

export default function NotFound() {
  const { t: tr } = useI18n();
  const back = () => (router.canGoBack() ? router.back() : router.replace("/"));
  return (
    <Screen>
      <EmptyState
        testID="badlink"
        icon="link-outline"
        title={tr("badlink.title")}
        body={tr("badlink.body")}
        cta={{ label: tr("badlink.back"), onPress: back, icon: "arrow-back" }}
      />
    </Screen>
  );
}
