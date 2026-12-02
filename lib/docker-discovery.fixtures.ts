// Shapes copied from `docker ps --format '{{json .}}'` and `docker inspect` on the VPS, with env vars and
// most labels stripped. The "shop" project is synthetic (a web + worker compose pair).

const ID = {
  wiki: "53c2d348e8a5d5d1b6f2e34e3ef6b311ce17328d389d8e1d7a34a3c02bd2688f",
  worker: "49161347ab55dc827bd87259eee0b1f4fcfcd38cec69e3210ace58330dae2003",
  web: "0dc24a12b0a20b2596fc73ab2546251b29a1f421535c9585b77abc7a63c8fd09",
  obsy: "7dc622305a323f0a4085ff12c74de0f0993a52a114f1eea5f9b03af2b3f06f0d",
  shopWeb: "aaaaaaaaaaaa1111111111111111111111111111111111111111111111111111",
  shopQueue: "bbbbbbbbbbbb2222222222222222222222222222222222222222222222222222",
  shopDb: "cccccccccccc3333333333333333333333333333333333333333333333333333",
};

const compose = (project: string, service: string) => `com.docker.compose.project=${project},com.docker.compose.service=${service},com.docker.compose.oneoff=False`;

const psRow = (id: string, name: string, image: string, labels: string, ports: string) =>
  JSON.stringify({ ID: id, Names: name, Image: image, Labels: labels, Ports: ports, Networks: "default", State: "running", Status: "Up 13 hours", HealthStatus: "none" });

export const psOutput = [
  psRow(ID.wiki, "llm-wiki-study-1", "llm-wiki-study", compose("llm-wiki", "study"), "127.0.0.1:3002->8000/tcp"),
  psRow(ID.worker, "expense-tracker-worker", "ghcr.io/georgedanicico/expense-tracker:574ab14", "org.opencontainers.image.revision=574ab14", "3000/tcp"),
  psRow(ID.web, "expense-tracker-web", "ghcr.io/georgedanicico/expense-tracker:574ab14", "org.opencontainers.image.revision=574ab14", "127.0.0.1:3000->3000/tcp"),
  psRow(ID.obsy, "obsy-obsy-1", "obsy-obsy", compose("obsy", "obsy"), "127.0.0.1:3001->3000/tcp"),
  psRow(ID.shopWeb, "shop-web-1", "shop-web", compose("shop", "web"), "0.0.0.0:8080->80/tcp, :::8080->80/tcp"),
  psRow(ID.shopQueue, "shop-queue-1", "shop-queue", compose("shop", "queue"), ""),
  psRow(ID.shopDb, "shop-db-1", "postgres:16", compose("shop", "db"), "5432/tcp"),
].join("\n");

/** Networks as `docker inspect` shows them on the VPS (Docker 29): compose adds the service name as an alias. */
const NETWORKS: Record<string, string> = {
  "llm-wiki-study-1": "llm-wiki_default",
  "expense-tracker-worker": "expense-network",
  "expense-tracker-web": "expense-network",
  "obsy-obsy-1": "expense-network",
  "shop-web-1": "shop_default",
  "shop-queue-1": "shop_default",
  "shop-db-1": "shop_default",
};

type Inspect = { Id: string; Name: string; Config: Record<string, unknown>; HostConfig: { NetworkMode: string }; NetworkSettings: { Ports: Record<string, unknown>; Networks: Record<string, unknown> } };
const inspect = (id: string, name: string, image: string, labels: Record<string, string>, exposed: string[], ports: Record<string, unknown>, healthcheck: unknown = null): Inspect => {
  const network = NETWORKS[name];
  const service = labels["com.docker.compose.service"];
  return {
    Id: id,
    Name: `/${name}`,
    Config: { Image: image, Hostname: id.slice(0, 12), Labels: labels, ExposedPorts: Object.fromEntries(exposed.map((p) => [p, {}])), Healthcheck: healthcheck },
    HostConfig: { NetworkMode: network },
    NetworkSettings: {
      Ports: ports,
      Networks: { [network]: { Aliases: service ? [name, service] : null, DNSNames: [name, ...(service ? [service] : []), id.slice(0, 12)] } },
    },
  };
};

export const inspectOutput = JSON.stringify([
  inspect(ID.wiki, "llm-wiki-study-1", "llm-wiki-study", { "com.docker.compose.project": "llm-wiki", "com.docker.compose.service": "study" }, ["8000/tcp"], { "8000/tcp": [{ HostIp: "127.0.0.1", HostPort: "3002" }] }, {
    Test: ["CMD", "python3", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=3)"],
    Interval: 10000000000,
  }),
  inspect(ID.worker, "expense-tracker-worker", "ghcr.io/georgedanicico/expense-tracker:574ab14", {}, ["3000/tcp"], { "3000/tcp": null }),
  inspect(ID.web, "expense-tracker-web", "ghcr.io/georgedanicico/expense-tracker:574ab14", {}, ["3000/tcp"], { "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: "3000" }] }),
  inspect(ID.obsy, "obsy-obsy-1", "obsy-obsy", { "com.docker.compose.project": "obsy", "com.docker.compose.service": "obsy" }, ["3000/tcp"], { "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: "3001" }] }),
  inspect(ID.shopWeb, "shop-web-1", "shop-web", { "com.docker.compose.project": "shop", "com.docker.compose.service": "web" }, ["80/tcp"], {
    "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "8080" }, { HostIp: "::", HostPort: "8080" }],
  }),
  inspect(ID.shopQueue, "shop-queue-1", "shop-queue", { "com.docker.compose.project": "shop", "com.docker.compose.service": "queue" }, [], {}),
  inspect(ID.shopDb, "shop-db-1", "postgres:16", { "com.docker.compose.project": "shop", "com.docker.compose.service": "db" }, ["5432/tcp"], { "5432/tcp": null }, { Test: ["NONE"] }),
]);

export const OBSY_ID = ID.obsy;
