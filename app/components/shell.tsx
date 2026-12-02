"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons";

const NAV: { href: string; label: string; icon: IconName; match: (path: string) => boolean }[] = [
  { href: "/", label: "Overview", icon: "grid", match: (p) => p === "/" },
  { href: "/services", label: "Services", icon: "box", match: (p) => p === "/services" || p.startsWith("/services/") },
  { href: "/host", label: "Host", icon: "cpu", match: (p) => p === "/host" },
  { href: "/logs", label: "Logs", icon: "logs", match: (p) => p === "/logs" },
  { href: "/alerts", label: "Alerts", icon: "alert", match: (p) => p === "/alerts" },
  { href: "/settings", label: "Settings", icon: "settings", match: (p) => p === "/settings" },
];

/** The sidebar and top bar shared by every dashboard route. */
export function AppShell({ hostname, children }: { hostname: string; children: ReactNode }) {
  const path = usePathname();
  return <div className="app-shell">
    <aside className="sidebar"><div className="brand"><div className="brand-mark"><span /></div><span>obsy</span><small>beta</small></div><div className="sidebar-label">Workspace</div><nav className="main-nav" aria-label="Main navigation">{NAV.map((item) => {
      const active = item.match(path);
      return <Link aria-current={active ? "page" : undefined} aria-label={item.label} className={active ? "nav-item active" : "nav-item"} href={item.href} key={item.href}><Icon name={item.icon} size={18} />{item.label}</Link>;
    })}</nav></aside>
    <main className="main-content"><header className="topbar"><div className="breadcrumbs"><span>Workspace</span><span>/</span><strong>Production VPS</strong></div><div className="topbar-actions"><div className="server-chip"><span className="pulse-dot" />{hostname}</div><div className="top-avatar">G</div></div></header><div className="content-wrap">{children}</div></main>
  </div>;
}
