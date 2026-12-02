import { Suspense } from "react";
import { Loading } from "@/app/components/loading";
import { ServiceDetail } from "./service-detail";

export default async function ServicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><ServiceDetail id={id} /></Suspense>;
}
