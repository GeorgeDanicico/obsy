"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback } from "react";
import { RANGES, type Range } from "./charts";

/** The selected time range, kept in the URL as `?range=`. Needs a Suspense boundary above it. */
export function useRange(fallback: Range = "24h"): [Range, (r: Range) => void] {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const raw = params.get("range");
  const range = (RANGES as string[]).includes(raw ?? "") ? (raw as Range) : fallback;
  const set = useCallback((next: Range) => {
    const q = new URLSearchParams(params.toString());
    q.set("range", next);
    router.replace(`${pathname}?${q.toString()}`, { scroll: false });
  }, [params, pathname, router]);
  return [range, set];
}
