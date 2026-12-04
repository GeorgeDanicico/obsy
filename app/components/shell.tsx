"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import { Logo } from "./logo";

const NAV: { href: string; label: string; icon: IconName; match: (path: string) => boolean }[] = [
  { href: "/", label: "Overview", icon: "grid", match: (p) => p === "/" },
  { href: "/services", label: "Services", icon: "box", match: (p) => p === "/services" || p.startsWith("/services/") },
  { href: "/host", label: "Host", icon: "cpu", match: (p) => p === "/host" },
  { href: "/logs", label: "Logs", icon: "logs", match: (p) => p === "/logs" },
  { href: "/alerts", label: "Alerts", icon: "alert", match: (p) => p === "/alerts" },
  { href: "/settings", label: "Settings", icon: "settings", match: (p) => p === "/settings" },
];

const WIDE = "(min-width: 1024px)";
const STORAGE_KEY = "obsy.nav";

function readPref(): boolean {
  try { return localStorage.getItem(STORAGE_KEY) !== "closed"; } catch { return true; }
}
function writePref(open: boolean) {
  try { localStorage.setItem(STORAGE_KEY, open ? "open" : "closed"); } catch { /* storage unavailable */ }
}

/**
 * The navigation drawer shared by every dashboard route. On wide screens it is docked and the
 * hamburger slides it out of the way (remembered per browser); on narrow screens it overlays the
 * page and closes after each navigation.
 */
export function AppShell({ hostname, children }: { hostname: string; children: ReactNode }) {
  const path = usePathname();
  // `null` until mounted: CSS picks the default per viewport so the first paint never flashes.
  const [wide, setWide] = useState<boolean | null>(null);
  const [dockedOpen, setDockedOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia(WIDE);
    const sync = () => setWide(mq.matches);
    setDockedOpen(readPref());
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  const open = wide === null ? null : wide ? dockedOpen : drawerOpen;

  useEffect(() => {
    if (!drawerOpen || wide !== false) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setDrawerOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen, wide]);

  function toggle() {
    if (wide) {
      const next = !dockedOpen;
      setDockedOpen(next);
      writePref(next);
    } else {
      setDrawerOpen((value) => !value);
    }
  }

  return <div className="app-shell" data-nav={open === null ? "auto" : open ? "open" : "closed"}>
    <button aria-controls="main-nav" aria-expanded={open ?? undefined} aria-label={open ? "Close navigation" : "Open navigation"} className="nav-toggle" onClick={toggle} type="button">
      <span /><span /><span />
    </button>
    <aside className="sidebar" id="main-nav">
      <Link className="brand" href="/" onClick={() => setDrawerOpen(false)}><Logo /></Link>
      <nav className="main-nav" aria-label="Main navigation">{NAV.map((item) => {
        const active = item.match(path);
        return <Link aria-current={active ? "page" : undefined} className={active ? "nav-item active" : "nav-item"} href={item.href} key={item.href} onClick={() => setDrawerOpen(false)} tabIndex={open === false ? -1 : undefined}><Icon name={item.icon} size={17} />{item.label}</Link>;
      })}</nav>
      <div className="sidebar-foot" title={hostname}><Icon name="server" size={14} /><span>{hostname}</span></div>
    </aside>
    <div aria-hidden="true" className="nav-backdrop" onClick={() => setDrawerOpen(false)} />
    <main className="main-content"><div className="content-wrap">{children}</div></main>
  </div>;
}
