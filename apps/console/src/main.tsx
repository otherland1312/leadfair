import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@leadfair/design-tokens/css";
import "./styles.css";
import { App } from "./app.tsx";
import { I18nProvider } from "./i18n/index.tsx";
import { RouterProvider } from "./router.tsx";
import { AppProvider } from "./state.tsx";
import { applyTheme, storedTheme } from "./ui/theme.ts";

applyTheme(storedTheme()); // before first paint: no flash of the OS theme

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <RouterProvider>
        <AppProvider>
          <App />
        </AppProvider>
      </RouterProvider>
    </I18nProvider>
  </StrictMode>,
);
