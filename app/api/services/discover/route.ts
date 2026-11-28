import { rejectBearer } from "@/lib/auth";
import { discoverCandidates } from "@/lib/docker-discovery";
import { getServicesConfig } from "@/lib/config";
import { json } from "@/lib/services/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Running containers not monitored yet: `{ candidates, error? }` (cached 10 s; `?refresh=1` skips the cache). */
export async function GET(request: Request) {
  const access = rejectBearer(request);
  if (!access.ok) return access.response;
  const refresh = new URL(request.url).searchParams.get("refresh") === "1";
  return json(await discoverCandidates({ config: await getServicesConfig(), refresh }));
}
