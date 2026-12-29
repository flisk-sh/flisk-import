import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatPlan } from "../format.js";
import { interpolate, plainImage } from "../interpolate.js";
import { buildPlan } from "../plan.js";
import { planWrites } from "../write.js";

let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "flisk-import-gaps-"));
  root = join(dir, "shop");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function run(compose: string, files: Record<string, string> = {}) {
  for (const [name, content] of Object.entries({ "docker-compose.yml": compose, ...files })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const plan = buildPlan(root);
  const writes = planWrites(plan, false);
  // biome-ignore lint/suspicious/noExplicitAny: a parsed service.json
  const manifest = (name: string): any =>
    writes.items.find((i) => i.service.name === name)?.manifest;
  return { manifest, writes, text: formatPlan(plan, writes) };
}

describe("interpolation", () => {
  it.each([
    ["${A}", "1"],
    ["${MISSING:-${A}}", "1"],
    ["${EMPTY:-x}", "x"],
    ["${EMPTY-x}", ""],
    ["${A:+set}", "set"],
    ["${MISSING:+set}", ""],
    ["$$A", "$A"],
    ["${MISSING}", undefined],
    ["${MISSING:?no}", undefined],
  ])("%s", (template, result) => {
    expect(interpolate(template, { A: "1", EMPTY: "" })).toBe(result);
  });

  it.each([
    ["postgres:$PG", "postgres:${PG}"],
    ["${REGISTRY:+${REGISTRY}/}app:1", "app:1"],
    ["${IMAGE:-repo/app:${TAG:-2}}", "${IMAGE:-repo/app:2}"],
    ["redis:${TAG:-}", "redis:${TAG}"],
  ])("writes the image %s as %s", (image, written) => {
    expect(plainImage(image, {})).toBe(written);
  });
});

describe("working_dir, hostname, tty and platform", () => {
  it("writes them to container, with variables filled in", () => {
    const { manifest } = run(
      `services:
  mail:
    image: example/mail:1
    working_dir: \${APP_DIR:-/srv}
    hostname: mail.example.com
    tty: \${TTY:-true}
    platform: linux/amd64
  plain:
    image: example/plain:1
    working_dir: ""
    tty: false
`,
    );
    expect(manifest("mail").container).toMatchObject({
      workingDir: "/srv",
      hostname: "mail.example.com",
      tty: true,
      platform: "linux/amd64",
    });
    expect(manifest("plain").container).toBeUndefined();
  });

  it("names a value Flisk refuses, and writes no host name on a sidecar", () => {
    const { manifest, text } = run(
      `services:
  app:
    image: example/app:1
    working_dir: relative/dir
    platform: windows/amd64
  side:
    image: example/side:1
    hostname: side
    network_mode: service:app
`,
    );
    expect(manifest("app").container).toBeUndefined();
    expect(manifest("side").container).toBeUndefined();
    expect(text).toContain('working_dir "relative/dir" has values Flisk does not accept');
    expect(text).toContain('platform "windows/amd64" has values Flisk does not accept');
    expect(text).toContain('hostname "side" not written');
  });
});

describe("the web port of a service with several ports", () => {
  it.each([
    ["rustfs/rustfs:latest", ['"9000:9000"', '"9001:9001"'], 9001],
    ["pgsty/silo", ['"9000:9000"', '"9001:9001"'], 9001],
    ["jaegertracing/all-in-one:1", ['"4318:4318"', '"16686:16686"'], 16686],
    ["example/mail:1", ['"25:25"', '"587:587"', '"8080:8080"'], 8080],
    ["example/app:1", ['"${FRONTEND_PORT:-3000}:3000"', '"${BACKEND_PORT:-8000}:8000"'], 3000],
    ["example/app:1", ['"${API_PORT:-8001}:8001"', '"${WEB_PORT:-3782}:3782"'], 3782],
    ["example/app:1", ['"${APP_PORT:-8000}:8000"', '"${DEBUG_PORT:-5678}:5678"'], 8000],
    ["example/app:1", ['"143:143"', '"3000:3000"'], 3000],
    ["example/app:1", ['"${DEBUG_BIND:-127.0.0.1}:3000:3000"', '"9000:9000"'], 3000],
    // The file's own name for the plugin page does not move the page off port 80.
    ["example/app:1", ['"${APP_PORT:-3000}:80"', '"${PLUGIN_UI_PORT:-3100}:81"'], 80],
  ])("routes %s %j to %i", (image, ports, port) => {
    const { manifest } = run(
      `services:\n  app:\n    image: ${image}\n    ports: [${ports.map((p) => `'${p.slice(1, -1)}'`).join(", ")}]\n`,
    );
    expect(manifest("app")).toMatchObject({ port });
    expect(manifest("app").exposeViaProxy).not.toBe(false);
  });

  it("takes the port a Traefik label names, and no leftover port of a mail server", () => {
    const { manifest } = run(
      `services:
  labelled:
    image: example/app:1
    ports: ["7001:7001", "7002:7002"]
    labels:
      - traefik.http.services.app.loadbalancer.server.port=7002
  mail:
    image: example/mail:1
    ports: ["143:143", "12345:12345"]
  imap:
    image: example/imap:1
    ports: ["143:143", "4000:4000"]
  debugger-port:
    image: example/app:1
    ports: ["5005:5005", "9100:9100"]
    labels:
      - traefik.http.services.a.loadBalancer.server.port=\${P:-5005}
`,
    );
    expect(manifest("labelled")).toMatchObject({ port: 7002 });
    expect(manifest("mail").exposeViaProxy).toBe(false);
    expect(manifest("imap").exposeViaProxy).toBe(false);
    expect(manifest("debugger-port")).toMatchObject({ port: 5005 });
  });
});

describe("volumes", () => {
  it("keeps anonymous volumes, variable paths, $PWD and names with dots", () => {
    const { manifest, text } = run(
      [
        "services:",
        "  web:",
        "    image: node:22",
        "    volumes:",
        "      - /app/node_modules",
        "      - ${DATA:-./data}/uploads:/uploads",
        "      - ${CERTS}:/certs:ro",
        "      - ${PWD}/src:/app/src:cached",
        "      - logs.v1:/logs:Z",
        "volumes:",
        "  logs.v1:",
      ].join("\n"),
    );
    expect(manifest("web").volumes).toEqual([
      { source: "web-app-node_modules", target: "/app/node_modules" },
      { source: "${DATA:-../../../data}/uploads", target: "/uploads" },
      { source: "${CERTS}", target: "/certs", readOnly: true },
      { source: "../../../src", target: "/app/src" },
      { source: "logs-v1", target: "/logs", name: "shop_logs.v1" },
    ]);
    expect(text).not.toContain("not mounted");
  });

  it("never gives two anonymous volumes, or one and a declared volume, the same name", () => {
    const { manifest } = run(
      "services:\n  web:\n    image: a:1\n    volumes: ['/data/a', '/data-a', 'web-data:/x']\nvolumes:\n  web-data:\n",
    );
    const names = manifest("web").volumes.map((v: { source: string }) => v.source);
    expect(names).toEqual(["web-data-a", "web-data-a-2", "web-data"]);
  });

  it("still refuses a host path outside the project", () => {
    const { manifest, text } = run(
      "services:\n  web:\n    image: a:1\n    volumes: ['/var/run/docker.sock:/s', '${HOME}/x:/x', '${DIR:-/srv}:/d']\n",
    );
    expect(manifest("web").volumes).toBeUndefined();
    expect(text.match(/not mounted/g)).toHaveLength(3);
  });
});

describe("limits, profiles, links and ports", () => {
  it("carries CPU, memory, GPU and ipc settings over", () => {
    const { manifest, text } = run(
      [
        "services:",
        "  ml:",
        "    image: a:1",
        "    cpus: ${CPUS:-1.5}",
        "    mem_limit: 1.5g",
        "    ipc: host",
        "    pull_policy: missing",
        "    stop_signal: SIGTERM",
        "    deploy:",
        "      replicas: 1",
        "      resources:",
        "        reservations:",
        "          devices: [{ driver: nvidia, count: all, capabilities: [gpu] }]",
      ].join("\n"),
    );
    expect(manifest("ml").container).toEqual({
      cpus: "1.5",
      memory: "1610612736b",
      ipc: "host",
      gpus: "all",
    });
    expect(text).not.toContain("keys not translated");
    expect(text).not.toContain("deploy.");
  });

  it("always starts a service on the empty profile and respells the others", () => {
    const { manifest, writes } = run(
      "services:\n  api:\n    image: a:1\n    profiles: ['']\n  debug:\n    image: a:1\n    profiles: [_Debug_UI]\n",
    );
    expect(writes.items).toHaveLength(2);
    expect(manifest("api").profiles).toBeUndefined();
    expect(manifest("debug").profiles).toEqual(["debug-ui"]);
  });

  it("keeps a link as a start order and a link alias as a network alias", () => {
    const { manifest, text } = run(
      "services:\n  web:\n    image: a:1\n    links: ['db:database', cache]\n  db:\n    image: postgres:16\n  cache:\n    image: redis:7\n",
    );
    expect(manifest("web").dependsOn).toEqual([
      { name: "cache", condition: "service_started" },
      { name: "db", condition: "service_started" },
    ]);
    expect(manifest("db").container.networkAliases).toEqual(["database"]);
    expect(text).not.toContain("keys not translated");
  });

  it.each([
    ["nginx:1", ["80:80", "443:443"], 80],
    ["minio/minio", ["9000:9000", "9001:9001"], 9001],
    ["a:1", ["8123:8123", "9000:9000"], undefined],
    ["neo4j:5", ["7687:7687"], undefined],
    ["qdrant/qdrant", ["6334:6334"], undefined],
    ["a:1", ["${APP_PORT}:${APP_PORT:-3000}"], 3000],
  ])("routes the web port of %s %j", (image, ports, routed) => {
    const { manifest } = run(
      `services:\n  web:\n    image: ${image}\n    ports: ${JSON.stringify(ports)}\n`,
    );
    const web = manifest("web");
    expect(web.exposeViaProxy === false ? undefined : web.port).toBe(routed);
  });

  it("publishes one port once when Compose also binds it to IPv6", () => {
    const { manifest } = run(
      "services:\n  web:\n    image: a:1\n    ports: ['127.0.0.1:${P:-4100}:4100', '[::1]:${P:-4100}:4100']\n",
    );
    expect(manifest("web").extraPorts).toEqual([{ port: 4100, publish: "127.0.0.1:${P:-4100}" }]);
  });

  it("keeps required-variable host ports routed with their custom Compose error message", () => {
    const expr = "${WEB_PORT:?[Config Error] Missing required WEB_PORT in backend/.env}";
    const { manifest, text } = run(
      `services:\n  web:\n    image: nginx:1.27\n    ports:\n      - "${expr}:80"\n`,
      { ".env": "WEB_PORT=8080\n" },
    );
    expect(manifest("web")).toMatchObject({
      port: 80,
      extraPorts: [{ port: 80, publish: expr }],
    });
    expect(manifest("web").exposeViaProxy).not.toBe(false);
    expect(text).not.toContain("ports not understood");
  });

  it("handles required-variable host ports with IP, udp, `?`, and long syntax while rejecting unsafe messages", () => {
    const { manifest, text } = run(
      [
        "services:",
        "  ipudp:",
        "    image: nginx:1.27",
        '    ports: ["127.0.0.1:${WEB_PORT:?set web-port}:80/udp"]',
        "  unsetonly:",
        "    image: nginx:1.27",
        '    ports: ["${WEB_PORT?missing}:80"]',
        "  long:",
        "    image: nginx:1.27",
        "    ports:",
        '      - { target: 80, published: "${WEB_PORT:?missing in backend/.env}", protocol: tcp }',
        "  unsafe:",
        "    image: nginx:1.27",
        "    ports: ['${WEB_PORT:?bad\"quote}:80']",
      ].join("\n"),
    );
    expect(manifest("ipudp")).toMatchObject({
      port: 80,
      extraPorts: [{ port: 80, publish: "127.0.0.1:${WEB_PORT:?set web-port}", protocol: "udp" }],
    });
    expect(manifest("unsetonly")).toMatchObject({
      port: 80,
      extraPorts: [{ port: 80, publish: "${WEB_PORT?missing}" }],
    });
    expect(manifest("long")).toMatchObject({
      port: 80,
      extraPorts: [{ port: 80, publish: "${WEB_PORT:?missing in backend/.env}" }],
    });
    expect(manifest("unsafe")).toMatchObject({
      port: 80,
      extraPorts: [{ port: 80 }],
    });
    expect(manifest("unsafe").exposeViaProxy).not.toBe(false);
    expect(text).not.toContain("ports not understood");
  });
});

describe("secrets and probes", () => {
  it("reads a secret file from its default and mounts a relative target under /run/secrets", () => {
    const { manifest } = run(
      "services:\n  web:\n    image: a:1\n    secrets: [{ source: db, target: database_url }]\nsecrets:\n  db:\n    file: ${DB_FILE:-./db.txt}\n",
      { "db.txt": "x" },
    );
    expect(manifest("web").secrets.files).toEqual([
      { name: "db", source: "../../../db.txt", target: "/run/secrets/database_url" },
    ]);
  });

  it("writes no health probe Flisk would refuse", () => {
    const { manifest, text } = run(
      'services:\n  api:\n    image: a:1\n    healthcheck:\n      test: |\n        curl -f http://localhost/\n  worker:\n    image: a:1\n    healthcheck:\n      test: "true\\nfalse"\n',
    );
    expect(manifest("api").healthCheck.command).toEqual(["sh", "-c", "curl -f http://localhost/"]);
    expect(manifest("worker").healthCheck).toBeUndefined();
    expect(text).toContain("which Flisk refuses");
  });
});

describe("extends without docker compose", () => {
  it("merges a service from another file, with a variable service name", () => {
    vi.stubEnv("FLISK_IMPORT_DOCKER", "0");
    const { manifest, writes, text } = run(
      [
        "services:",
        "  base:",
        "    image: a:1",
        "    environment: { A: '1', B: '1' }",
        "  web:",
        "    extends: base",
        "    environment: ['B=2']",
        "  api:",
        "    extends: { file: ./docker/api.yml, service: '${KIND:-slim}' }",
        "    depends_on: [web]",
      ].join("\n"),
      {
        "docker/api.yml":
          "services:\n  slim:\n    build: ./api\n    volumes: ['./conf:/conf', '${D:-./data}:/data']\n    depends_on: [base]\n",
      },
    );
    expect(writes.items.map((i) => i.service.name).sort()).toEqual(["api", "base", "web"]);
    expect(manifest("web").env).toEqual({ A: "1", B: "2" });
    expect(manifest("api").buildContext).toBe("../../../docker/api");
    expect(manifest("api").volumes).toEqual([
      { source: "../../../docker/conf", target: "/conf" },
      { source: "${D:-../../../docker/data}", target: "/data" },
    ]);
    expect(manifest("api").dependsOn).toEqual([
      { name: "base", condition: "service_started" },
      { name: "web", condition: "service_started" },
    ]);
    expect(text).not.toContain("values are not resolved");
  });
});
