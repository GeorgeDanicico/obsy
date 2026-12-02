import { afterEach, describe, expect, it } from "vitest";

import { GET as alertEvents } from "./alerts/events/route";
import { GET as history } from "./history/route";
import { GET as logs } from "./logs/route";
import { GET as logMetrics } from "./logs/metrics/route";
import { GET as metrics } from "./metrics/route";
import { GET as status } from "./status/route";

const env = { ...process.env };
afterEach(() => {
  process.env = { ...env };
});

describe("read routes enforce OBSY_API_TOKEN", () => {
  const routes = { status, history, metrics, logs, "logs/metrics": logMetrics, "alerts/events": alertEvents };
  for (const [name, handler] of Object.entries(routes)) {
    it(`/api/${name}: 401 with a wrong token`, async () => {
      process.env.OBSY_API_TOKEN = "readtok";
      const response = await handler(new Request(`http://obsy.test/api/${name}`, { headers: { authorization: "Bearer wrong" } }));
      expect(response.status).toBe(401);
    });
  }
});
