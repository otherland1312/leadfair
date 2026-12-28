// Minimal history router under the /console base (no dependency): path + query, navigate, <Link>.
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type AnchorHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from "react";

export const BASE = "/console";
const strip = (p: string) => (p.startsWith(BASE) ? p.slice(BASE.length) || "/" : p);
interface Loc {
  path: string;
  query: URLSearchParams;
}
const read = (): Loc => ({ path: strip(window.location.pathname), query: new URLSearchParams(window.location.search) });
const Ctx = createContext<Loc>(read());

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  const url = to.startsWith(BASE) ? to : `${BASE}${to.startsWith("/") ? to : `/${to}`}`;
  if (opts.replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
  window.dispatchEvent(new Event("lc:navigate"));
}

export function RouterProvider({ children }: { children: ReactNode }) {
  const [loc, setLoc] = useState(read);
  useEffect(() => {
    const on = () => setLoc(read());
    window.addEventListener("popstate", on);
    window.addEventListener("lc:navigate", on);
    return () => {
      window.removeEventListener("popstate", on);
      window.removeEventListener("lc:navigate", on);
    };
  }, []);
  return <Ctx.Provider value={loc}>{children}</Ctx.Provider>;
}

export const useLocation = () => useContext(Ctx);

export { match } from "./routes.ts";

export function Link({
  to,
  children,
  ...rest
}: { to: string; children: ReactNode } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href">) {
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={`${BASE}${to}`} onClick={onClick} {...rest}>
      {children}
    </a>
  );
}
