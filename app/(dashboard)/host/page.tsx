import { Suspense } from "react";
import { Loading } from "@/app/components/loading";
import { HostView } from "./host-view";

export const metadata = { title: "Host — Obsy" };

export default function HostPage() {
  return <Suspense fallback={<Loading />}><HostView /></Suspense>;
}
