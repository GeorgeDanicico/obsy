import os from "node:os";
import type { ReactNode } from "react";
import { AppShell } from "@/app/components/shell";

// The hostname comes from the environment at run time.
export const dynamic = "force-dynamic";

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return <AppShell hostname={process.env.OBSY_HOSTNAME ?? os.hostname()}>{children}</AppShell>;
}
