import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative, resolve as resolvePath } from "node:path";
import { basename, dirname, isAbsolute, join, normalize } from "node:path/posix";
import { isAlias, isMap, type Node, parseDocument, visit } from "yaml";
import { ImportError } from "../errors.js";
import { resolveExtends } from "../extends.js";
import {
  findProjectBoundary,
  HEALTH_CHECK_PATH_PATTERN,
  isAnyAbsolute,
  isPathWithin,
  NETWORK_ALIAS,
  parseComposeMode,
  safeCanonicalPath,
} from "../flisk.js";
import {
  type ComposeVars,
  interpolate,
  plainImage,
  readComposeVars,
  splitColons,
  variableNames,
} from "../interpolate.js";
import { registerDetector } from "../registry.js";
import type {
  Candidate,
  ConfigFile,
  ContainerOptions,
  DependsOnCondition,
  ExtraPort,
  FileSecret,
  HealthCheckProbe,
  ModelRef,
  Skip,
  VolumeMount,
} from "../types.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A `ports:` entry with its container side settled, because service.json `port` is a number. The host side keeps its
 * variable when Flisk can publish it that way. An entry whose variables have neither a value nor a default stays as it is.
 */
function readablePort(entry: unknown, vars: ComposeVars): unknown {
  if (isObj(entry)) {
    const target = typeof entry.target === "string" ? interpolate(entry.target, vars) : undefined;
    return target && /^\d+$/.test(target) ? { ...entry, target: Number(target) } : entry;
  }
  if (typeof entry !== "string" || !entry.includes("$")) return entry;
  const protocol = /\/(?:tcp|udp)$/.exec(entry)?.[0] ?? "";
  const sides = splitColons(entry.slice(0, entry.length - protocol.length));
  const container = interpolate(sides.pop() as string, vars);
  if (container && /^\d+(?:-\d+)?$/.test(container)) {
    let host = sides.join(":");
    if (host.includes("$") && !PUBLISH.test(host)) host = interpolate(host, vars) ?? host;
    return `${host ? `${host}:` : ""}${container}${protocol}`;
  }
  // `${HOST_PORT:-127.0.0.1:3001:3001}`: one variable holds the whole mapping.
  const whole = interpolate(entry, vars);
  return whole && /^[0-9.:-]+(?:\/(?:tcp|udp))?$/.test(whole) ? whole : entry;
}

/** Splits a short-syntax `ports:` entry into mapping and protocol without cutting a `/` inside `${...}`. */
function splitPortMapping(entry: string): { mapping: string; protocol: "tcp" | "udp" } {
  const match = /\/(tcp|udp)$/i.exec(entry);
  if (!match) return { mapping: entry, protocol: "tcp" };
  return {
    mapping: entry.slice(0, match.index),
    protocol: match[1]?.toLowerCase() === "udp" ? "udp" : "tcp",
  };
}

/** Container-side port of one `ports:` entry, in short or long syntax. */
function containerPort(entry: unknown): number | undefined {
  if (typeof entry === "number") return entry;
  if (isObj(entry)) return typeof entry.target === "number" ? entry.target : undefined;
  if (typeof entry !== "string") return undefined;
  const { mapping } = splitPortMapping(entry);
  const last = splitColons(mapping).pop() ?? "";
  const first = last.split("-")[0] ?? "";
  return /^\d+$/.test(first) ? Number.parseInt(first, 10) : undefined;
}

export interface NonHttpService {
  readonly port?: number;
  readonly images?: readonly string[];
  readonly reason: string;
}

/** Well-known non-HTTP protocols, ports, and images. */
export const NON_HTTP_SERVICES: readonly NonHttpService[] = [
  { port: 22, images: ["openssh-server"], reason: "SSH" },
  { port: 25, reason: "SMTP" },
  { port: 1883, reason: "MQTT" },
  { port: 2181, images: ["zookeeper"], reason: "ZooKeeper" },
  { port: 3306, images: ["mysql", "mariadb"], reason: "MySQL / MariaDB" },
  { port: 5432, images: ["postgres"], reason: "PostgreSQL" },
  { port: 5672, images: ["rabbitmq"], reason: "RabbitMQ AMQP" },
  { port: 6379, images: ["redis", "valkey"], reason: "Redis / Valkey" },
  { port: 9092, images: ["kafka"], reason: "Kafka" },
  { port: 9200, reason: "Elasticsearch" },
  { port: 11211, images: ["memcached"], reason: "Memcached" },
  { port: 27017, images: ["mongo", "mongodb"], reason: "MongoDB" },
];

const NON_HTTP_PORTS = new Set(
  NON_HTTP_SERVICES.flatMap((s) => (s.port !== undefined ? [s.port] : [])),
);

/** Images whose primary service protocol is not HTTP. Matched against the image name, not its tag. */
const NON_HTTP_IMAGE = new RegExp(
  `(^|/)(${NON_HTTP_SERVICES.flatMap((s) => s.images ?? []).join("|")})(:|@|$)`,
  "i",
);

/**
 * Ports that are never the page a person opens: TLS twins of a plain port, and the binary, cluster or debug port that
 * a service publishes next to its HTTP one.
 */
const SECONDARY_PORTS = new Set([
  443, // HTTPS next to 80; Traefik terminates TLS itself
  8443,
  9443,
  1025, // SMTP of a mail catcher
  2379, // etcd
  2380,
  4317, // OTLP over gRPC, next to 4318
  6334, // Qdrant gRPC
  7687, // Neo4j Bolt
  9229, // Node.js debugger
  9300, // Elasticsearch cluster traffic
  19530, // Milvus gRPC
  24678, // Vite's hot reload socket
  35729, // LiveReload
]);

/**
 * Ports of other protocols: mail, LDAP, the Java debugger, Pulsar, Sieve and gRPC. Where a service lists one, the port
 * left over is only taken for the page when it is a usual web port: a mail server's 12345 is not one.
 */
const PROTOCOL_PORTS = new Set([110, 143, 389, 465, 587, 636, 993, 995, 4190, 5005, 6650, 50051]);
const USUAL_WEB_PORTS = new Set([80, 3000, 5000, 8000, 8080, 8888]);

/** The web page of an image that also serves an API or another protocol, by the last path segment of its name. */
const WEB_PAGE_PORTS: Record<string, number> = {
  minio: 9001,
  neo4j: 7474,
  qdrant: 6333,
  // Its dashboard; the entry points on 80 answer 404 to a host they have no route for.
  traefik: 8080,
  rustfs: 9001,
  "pgsty/silo": 9001, // the MinIO fork, same console
  "jaegertracing/all-in-one": 16686,
  jaeger: 16686,
  "otel-lgtm": 3000, // Grafana
  "aspire-dashboard": 18888,
  keycloak: 8080,
  localstack: 4566,
  jellyfin: 8096,
  photoprism: 2342,
  transmission: 9091,
  openobserve: 5080,
  quickwit: 7280,
  couchbase: 8091,
  elasticmq: 9325,
  "activemq-artemis": 8161,
  sftpgo: 8080,
  "grafana/alloy": 12345,
};

/** The page of a well-known image, looked up by `owner/name` and then by name. */
function webPageOfImage(image: unknown): number | undefined {
  if (typeof image !== "string") return undefined;
  const reference = image.split("@")[0] ?? "";
  // A colon after the last slash starts the tag; one before it is a registry's port.
  const tag = reference.indexOf(":", reference.lastIndexOf("/") + 1);
  const path = tag === -1 ? reference : reference.slice(0, tag);
  for (const name of [path.split("/").slice(-2).join("/"), imageBaseName(image)])
    if (Object.hasOwn(WEB_PAGE_PORTS, name)) return WEB_PAGE_PORTS[name];
  return undefined;
}

/** Words in a port variable's name that say the port is, or is not, the page: `${FRONTEND_PORT:-3000}:3000`. */
const PAGE_WORDS = ["WEB", "WEBUI", "UI", "FRONTEND"];
const OTHER_PAGE_WORDS = ["DASHBOARD", "CONSOLE", "HTTP"];
const NOT_PAGE_WORDS = ["API", "BACKEND", "ADMIN", "GRPC", "DEBUG", "DEBUGPY", "METRICS", "OTLP"];

/** The port a Traefik service label of the file sends requests to. */
function labelledPortOf(labels: unknown, vars: ComposeVars): number | undefined {
  const lines = Array.isArray(labels)
    ? labels.map(String)
    : isObj(labels)
      ? Object.entries(labels).map(([k, v]) => `${k}=${v}`)
      : [];
  const ports = new Set(
    lines.flatMap((line) => {
      const found = /^traefik\.http\.services\.[^.]+\.loadbalancer\.server\.port=(\d+)$/i.exec(
        interpolate(line, vars) ?? line,
      );
      return found ? [Number(found[1])] : [];
    }),
  );
  return ports.size === 1 ? [...ports][0] : undefined;
}

/** The words of each variable a container port is published through: FRONTEND_PORT gives FRONTEND and PORT. */
function namesOfPort(port: number, entries: unknown[], vars: ComposeVars): string[][] {
  return entries.flatMap((entry) => {
    const host = isObj(entry) ? entry.published : entry;
    if (typeof host !== "string" || containerPort(readablePort(entry, vars)) !== port) return [];
    // Only a variable named for a port says what it is for, not one for the bind address.
    return variableNames(host)
      .map((name) => name.toUpperCase().split("_"))
      .filter((words) => words.some((word) => word.endsWith("PORT")));
  });
}

function isNotPage(words: string[]): boolean {
  return words.some((word) => NOT_PAGE_WORDS.includes(word));
}

/** The one port published through a variable such as FRONTEND_PORT, else DASHBOARD_PORT, CONSOLE_PORT or HTTP_PORT. */
function namedPageOf(web: number[], entries: unknown[], vars: ComposeVars) {
  for (const says of [PAGE_WORDS, OTHER_PAGE_WORDS]) {
    const named = web.filter((port) =>
      namesOfPort(port, entries, vars).some(
        (words) => !isNotPage(words) && words.some((word) => says.includes(word)),
      ),
    );
    if (named.length === 1) return named[0];
  }
  return undefined;
}

/** A mail catcher's page; without it, SMTP is preferred so that nothing is routed. */
function mailCatcherPortOf(ports: number[]) {
  if (ports.includes(MAIL_CATCHER_WEB_PORT)) return MAIL_CATCHER_WEB_PORT;
  if (ports.includes(MAIL_CATCHER_SMTP_PORT)) return MAIL_CATCHER_SMTP_PORT;
  return ports.length === 1 ? ports[0] : undefined;
}

/** The one published port a person would open in a browser; undefined when the file does not make it clear. */
function webPortOf(
  ports: number[],
  image: unknown,
  raw: Obj,
  entries: unknown[],
  vars: ComposeVars,
) {
  if (ports.length === 1) return ports[0];
  // A port published only as DEBUG_PORT or the like is a debugger's.
  const forDebugging = (port: number) => {
    const names = namesOfPort(port, entries, vars);
    return (
      names.length > 0 &&
      names.every((words) => words.includes("DEBUG") || words.includes("DEBUGPY"))
    );
  };
  const candidates = ports.filter(
    (port) => !NON_HTTP_PORTS.has(port) && !SECONDARY_PORTS.has(port) && !forDebugging(port),
  );
  const web = candidates.filter((port) => !PROTOCOL_PORTS.has(port));
  const only = web.length === 1 ? web[0] : undefined;
  if (only !== undefined && (web.length === candidates.length || USUAL_WEB_PORTS.has(only)))
    return only;
  // A Traefik label or a health check may name a protocol's port: the file says that it serves HTTP there.
  const labelled = labelledPortOf(raw.labels, vars);
  if (labelled !== undefined && candidates.includes(labelled)) return labelled;
  const known = webPageOfImage(image);
  if (known !== undefined && web.includes(known)) return known;
  const health = healthPortOf(raw.healthcheck);
  if (health !== undefined && candidates.includes(health) && PROTOCOL_PORTS.has(health))
    return health;
  // Next to a protocol's port, the fallback takes a usual web port only.
  const usual =
    health !== undefined && web.includes(health)
      ? health
      : usualPortOf(
          web.length === candidates.length ? web : web.filter((port) => USUAL_WEB_PORTS.has(port)),
        );
  // A port the file names as the page wins only over no choice, or over one it names as something else
  // (BACKEND_PORT, DEBUG_PORT).
  if (usual !== undefined && !namesOfPort(usual, entries, vars).some(isNotPage)) return usual;
  return namedPageOf(web, entries, vars) ?? usual;
}

/** The one port in the usual application range, else plain HTTP. */
function usualPortOf(web: number[]) {
  // The usual application range, then plain HTTP: 3000 next to a dashboard on 8080, 80 next to Vite's 5173.
  const inAppRange = web.filter((port) => port <= 5999);
  if (inAppRange.length === 1) return inAppRange[0];
  return web.includes(80) ? 80 : undefined;
}

/** Mail catchers: their web page listens on 8025, next to SMTP on 1025. */
const MAIL_CATCHER_IMAGE = /(^|\/)(mailpit|mailhog)(:|@|$)/i;
const MAIL_CATCHER_WEB_PORT = 8025;
const MAIL_CATCHER_SMTP_PORT = 1025;

export function isNonHttpImage(image: string): boolean {
  return NON_HTTP_IMAGE.test(image);
}

/**
 * Default container ports for well-known server images that publish nothing: databases, caches,
 * brokers, search and object storage. Compose itself does not move a service onto a port just because
 * of its image; Flisk would otherwise assign a 4000-range port that the container is not listening on
 * (flisk#94, flisk-cli#155), so a neighbour's `redis://cache:4000` would be wrong. Only the last path
 * segment of the image name before the tag is used: `minio/minio`, `bitnami/redis` and
 * `docker.elastic.co/elasticsearch/elasticsearch:8` resolve by name, and a variable tag such as
 * `postgres:${POSTGRES_VERSION:-18}-alpine` still resolves to `postgres`. For an image with several
 * ports (rabbitmq 5672/15672, mailhog 1025/8025, minio 9000/9001) this is the main service port.
 */
const WELL_KNOWN_IMAGE_PORTS: Record<string, number> = {
  postgres: 5432,
  postgresql: 5432,
  mysql: 3306,
  mariadb: 3306,
  redis: 6379,
  valkey: 6379,
  mongo: 27017,
  mongodb: 27017,
  memcached: 11211,
  rabbitmq: 5672,
  nats: 4222,
  "eclipse-mosquitto": 1883,
  elasticsearch: 9200,
  opensearch: 9200,
  minio: 9000,
  mailhog: 1025,
  mailpit: 1025,
};

/** `minio` for `docker.io/minio/minio:latest`. */
function imageBaseName(image: string): string {
  return image.split("@")[0]?.split(":")[0]?.split("/").pop() ?? "";
}

function defaultPortOfImage(image: string): number | undefined {
  const name = imageBaseName(image);
  return Object.hasOwn(WELL_KNOWN_IMAGE_PORTS, name) ? WELL_KNOWN_IMAGE_PORTS[name] : undefined;
}

/**
 * Service keys this detector translates. Every other key is named in the report: Flisk runs a
 * bring-your-own container without command overrides, env files and the rest.
 * `healthcheck` only contributes an HTTP path; `environment` only contributes names. The runtime keys
 * (capabilities, volumes, network_mode, restart) map onto service.json fields; a value that cannot be
 * carried over is named on its own line instead.
 */
const TRANSLATED_KEYS = new Set([
  "image",
  "build",
  "ports",
  "environment",
  "depends_on",
  "healthcheck",
  "cap_add",
  "cap_drop",
  "init",
  "read_only",
  "user",
  "security_opt",
  "shm_size",
  "working_dir",
  "hostname",
  "tty",
  "platform",
  "network_mode",
  "volumes",
  "restart",
  "command",
  "entrypoint",
  "models",
  "profiles",
  "env_file",
  "tmpfs",
  "deploy",
  "logging",
  "stop_grace_period",
  "extra_hosts",
  "ulimits",
  "secrets",
  "configs",
  // Only `aliases` is read from networks: Flisk gives every service its own stack network.
  "networks",
  "expose",
  // Flisk names every container itself; the plan says so.
  "container_name",
  // Startup order and extra names, both kept (dependsOn, networkAliases).
  "links",
  "cpus",
  "mem_limit",
  "gpus",
  "ipc",
]);

const CAPABILITY = /^[A-Z_]+$/;
const USER = /^[A-Za-z0-9_.:-]+$/;
const SECURITY_OPT = /^[A-Za-z0-9_.:=/-]+$/;
const VOLUME_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const CONTAINER_PATH = /^\/[A-Za-z0-9_./-]*$/;
const HOST_PATH = /^[A-Za-z0-9_./-]+$/;
const RESTART = new Set(["no", "on-failure", "unless-stopped", "always"]);
/** `on-failure:N` with a retry limit from 1 to 100. */
const RESTART_LIMIT = /^on-failure:([1-9][0-9]?|100)$/;
/** A Compose duration such as 30s, 1m30s or 500ms. */
const DURATION = /^(?:[0-9]+(?:\.[0-9]+)?(?:h|ms|us|m|s))+$/;
const EXTRA_HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,252}$/;
/** An extra_hosts address: host-gateway, IPv4, or IPv6 (optionally in brackets). */
const EXTRA_HOST_ADDRESS =
  /^(?:host-gateway|[0-9]{1,3}(?:\.[0-9]{1,3}){3}|\[?[0-9A-Fa-f.]*:[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*\]?)$/;
const ULIMIT_NAME = /^[a-z]+$/;
/** The values Flisk accepts for container.workingDir, container.hostname and container.platform. */
const PROCESS_FIELDS = [
  ["working_dir", "workingDir", /^\/[A-Za-z0-9_.@+/-]*$/],
  ["hostname", "hostname", /^[A-Za-z0-9]([A-Za-z0-9.-]{0,61}[A-Za-z0-9])?$/],
  ["platform", "platform", /^linux\/[a-z0-9_]+(\/v[0-9]+)?$/],
] as const;

/** One extra_hosts entry as `name:address`; undefined when either side is not one Flisk accepts. */
function extraHostOf(name: unknown, address: unknown): string | undefined {
  if (typeof name !== "string" || typeof address !== "string") return undefined;
  return EXTRA_HOST_NAME.test(name) && EXTRA_HOST_ADDRESS.test(address)
    ? `${name}:${address}`
    : undefined;
}

/** Compose extra_hosts in list form (`name:address` or `name=address`) or map form. */
function extraHostsOf(value: unknown): { kept: string[]; bad: unknown[] } {
  const kept: string[] = [];
  const bad: unknown[] = [];
  if (Array.isArray(value)) {
    for (const entry of value) {
      const at = typeof entry === "string" ? entry.search(/[:=]/) : -1;
      const host =
        typeof entry === "string" && at > 0
          ? extraHostOf(entry.slice(0, at), entry.slice(at + 1))
          : undefined;
      if (host) kept.push(host);
      else bad.push(entry);
    }
  } else if (isObj(value)) {
    for (const [name, address] of Object.entries(value)) {
      const host = extraHostOf(name, address);
      if (host) kept.push(host);
      else bad.push({ [name]: address });
    }
  } else {
    bad.push(value);
  }
  return { kept: [...new Set(kept)], bad };
}

type Ulimits = NonNullable<ContainerOptions["ulimits"]>;

/** Compose ulimits: each a whole number, or { soft, hard } whole numbers with soft no greater than hard. */
function ulimitsOf(value: unknown): { kept: Ulimits; bad: string[] } {
  const kept: Ulimits = {};
  const bad: string[] = [];
  if (!isObj(value)) return { kept, bad: [JSON.stringify(value)] };
  for (const [name, limit] of Object.entries(value)) {
    if (!ULIMIT_NAME.test(name)) bad.push(name);
    else if (typeof limit === "number" && Number.isInteger(limit)) kept[name] = limit;
    else if (
      isObj(limit) &&
      Number.isInteger(limit.soft) &&
      Number.isInteger(limit.hard) &&
      Object.keys(limit).every((k) => k === "soft" || k === "hard") &&
      (limit.hard === -1 || (limit.soft as number) <= (limit.hard as number))
    )
      kept[name] = { soft: limit.soft as number, hard: limit.hard as number };
    else bad.push(name);
  }
  return { kept, bad };
}

/** Aliases from every network in a `networks` map; the list form names networks only. */
function networkAliasesOf(value: unknown): { kept: string[]; bad: unknown[] } {
  const kept: string[] = [];
  const bad: unknown[] = [];
  if (!isObj(value)) return { kept, bad };
  for (const network of Object.values(value)) {
    if (!isObj(network) || network.aliases === undefined) continue;
    const aliases = Array.isArray(network.aliases) ? network.aliases : [network.aliases];
    for (const alias of aliases) {
      if (typeof alias === "string" && NETWORK_ALIAS.test(alias)) kept.push(alias);
      else bad.push(alias);
    }
  }
  // Sorted, so the YAML reader and docker compose config (which sorts networks) give the same list.
  return {
    kept: [...new Set(kept)].sort((a, b) =>
      String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
    ),
    bad,
  };
}

/** stop_grace_period, network aliases, extra_hosts and ulimits, and a line for each value that is not carried over. */
function networkOptionsOf(raw: Obj): { options: ContainerOptions; dropped: string[] } {
  const options: ContainerOptions = {};
  const dropped: string[] = [];
  if (raw.stop_grace_period !== undefined) {
    if (typeof raw.stop_grace_period === "string" && DURATION.test(raw.stop_grace_period))
      options.stopGracePeriod = raw.stop_grace_period;
    else
      dropped.push(
        `stop_grace_period ${JSON.stringify(raw.stop_grace_period)} is not a duration such as 30s or 1m30s; not used`,
      );
  }
  const aliases = networkAliasesOf(raw.networks);
  if (aliases.kept.length) options.networkAliases = aliases.kept;
  if (aliases.bad.length)
    dropped.push(
      `network aliases ${JSON.stringify(aliases.bad)} are not DNS names (letters, digits, '-', '_' and '.'); not used`,
    );
  if (raw.extra_hosts !== undefined) {
    const hosts = extraHostsOf(raw.extra_hosts);
    if (hosts.kept.length) options.extraHosts = hosts.kept;
    if (hosts.bad.length)
      dropped.push(
        `extra_hosts ${JSON.stringify(hosts.bad)} are not name:address (an IP or host-gateway); not used`,
      );
  }
  if (raw.ulimits !== undefined) {
    const limits = ulimitsOf(raw.ulimits);
    if (Object.keys(limits.kept).length) options.ulimits = limits.kept;
    if (limits.bad.length)
      dropped.push(
        `ulimits ${limits.bad.join(", ")} are not a whole number or { soft, hard } with soft <= hard; not used`,
      );
  }
  return { options, dropped };
}

/** Compose `shm_size` as a size string such as 256mb; a number is bytes. */
function shmSizeOf(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return `${value}b`;
  if (typeof value === "string" && /^[0-9]+([bkmg]b?)?$/i.test(value)) return value;
  return undefined;
}

/** `container` for service.json, and the values that could not be carried over. */
function containerOf(raw: Obj): { container?: ContainerOptions; dropped: string[] } {
  const container: ContainerOptions = {};
  const dropped: string[] = [];
  for (const [key, field] of [
    ["cap_add", "capAdd"],
    ["cap_drop", "capDrop"],
  ] as const) {
    if (raw[key] === undefined) continue;
    const caps = Array.isArray(raw[key]) ? (raw[key] as unknown[]) : [];
    const kept = caps.filter((c): c is string => typeof c === "string" && CAPABILITY.test(c));
    if (kept.length !== caps.length || caps.length === 0) dropped.push(key);
    if (kept.length) container[field] = kept;
  }
  if (raw.init !== undefined) {
    if (typeof raw.init === "boolean") container.init = raw.init;
    else dropped.push("init");
  }
  if (raw.read_only !== undefined) {
    if (typeof raw.read_only === "boolean") container.readOnly = raw.read_only;
    else dropped.push("read_only");
  }
  if (raw.user !== undefined) {
    const user = typeof raw.user === "number" ? String(raw.user) : raw.user;
    if (typeof user === "string" && USER.test(user)) container.user = user;
    else dropped.push("user");
  }
  if (raw.security_opt !== undefined) {
    const opts = Array.isArray(raw.security_opt) ? raw.security_opt : [];
    const kept = opts.filter((o): o is string => typeof o === "string" && SECURITY_OPT.test(o));
    if (kept.length !== opts.length || opts.length === 0) dropped.push("security_opt");
    if (kept.length) container.securityOpt = kept;
  }
  if (raw.shm_size !== undefined) {
    const size = shmSizeOf(raw.shm_size);
    if (size) container.shmSize = size;
    else dropped.push("shm_size");
  }
  for (const [key, field, pattern] of PROCESS_FIELDS) {
    const value = raw[key];
    // An empty value is Compose's default, so there is nothing to carry over.
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "string" && pattern.test(value)) container[field] = value;
    else dropped.push(key);
  }
  if (raw.tty !== undefined) {
    // A string is what a variable such as ${TTY:-true} was filled in with.
    if (raw.tty === true || raw.tty === "true") container.tty = true;
    else if (raw.tty !== false && raw.tty !== "false") dropped.push("tty");
  }
  return { ...(Object.keys(container).length ? { container } : {}), dropped };
}

/** One published port: container port, host port when Compose names a literal one, and protocol. */
/**
 * A `publish` value Flisk accepts: digits, dots, colons, `${NAME:-default}`, `${NAME-default}`, and `${NAME:?message}` /
 * `${NAME?message}` (printable ASCII without quotes, `$`, backslashes or braces).
 */
const PUBLISH =
  /^(?:[0-9.:]|\$\{[A-Za-z_][A-Za-z0-9_]*(?::?-[0-9.:]+|:?\?[\x20-\x21\x23\x25-\x5b\x5d-\x7a\x7c\x7e]*)\})+$/;

/** Mirrors unresolvedHostPort in flisk-cli so an unresolved `publish` template is emitted only when Flisk accepts it. */
function isValidUnresolvedPublish(publish: string): boolean {
  const last =
    publish
      .replace(/\$\{[^}]*\}/g, "\u0000")
      .split(":")
      .pop() ?? "";
  const pieces = last.split("\u0000");
  if (
    pieces.some((piece) => /^[0-9]+$/.test(piece) && (piece.length > 5 || Number(piece) > 65535))
  ) {
    return false;
  }
  if (pieces.length > 1) return true;
  return /^[0-9]+$/.test(last) && Number(last) >= 1;
}

/** `8000` or `127.0.0.1:8000` with a real port number: what Flisk can publish once defaults are filled in. */
function isMapping(value: string | undefined): boolean {
  const port = Number(/^(?:\d{1,3}(?:\.\d{1,3}){3}:)?(\d{1,5})$/.exec(value ?? "")?.[1]);
  // No value at all means every variable lacks a default; Compose decides then.
  return value === undefined || (port >= 1 && port <= 65535);
}

/** Drops an entry with no host side (an IPv6 address Flisk cannot name, say) for a port another entry publishes. */
function withoutRepeats(ports: ExtraPort[]): ExtraPort[] {
  const key = (p: ExtraPort) => `${p.port}/${p.protocol ?? "tcp"}`;
  const bare = (p: ExtraPort) => !p.publish && !p.bind && !p.hostPort;
  const named = new Set(ports.filter((p) => !bare(p)).map(key));
  const seen = new Set<string>();
  return ports.filter((p) => {
    if (!bare(p)) return true;
    if (named.has(key(p)) || seen.has(key(p))) return false;
    seen.add(key(p));
    return true;
  });
}

/** The host address and port of a published port. Compose publishes on every interface unless an address is given. */
function hostSideOf(port: number, hostIp: string | undefined, hostPort: string | undefined) {
  const hostNumber = hostPort && /^\d+$/.test(hostPort) ? Number.parseInt(hostPort, 10) : undefined;
  const keepHostPort =
    hostNumber !== undefined && hostNumber >= 1 && hostNumber <= 65535 && hostNumber !== port
      ? { hostPort: hostNumber }
      : {};
  if (hostPort?.includes("${")) {
    const publish = hostIp ? `${hostIp}:${hostPort}` : hostPort;
    if (!PUBLISH.test(publish)) return undefined;
    const interpolated = interpolate(publish, {});
    return (
      interpolated !== undefined
        ? isMapping(interpolated)
        : isValidUnresolvedPublish(publish)
    )
      ? { publish }
      : undefined;
  }
  if (hostIp === undefined || hostIp === "") {
    // A bare container port ("3000") gets a random host port from Compose; Flisk keeps it on 127.0.0.1.
    if (hostPort === undefined) return {};
    // "3000:3000" names no host address: Compose listens on every interface, IPv6 too. `publish` writes the same bare mapping
    // ("3000:3000/tcp"); `bind: "0.0.0.0"` would add the IPv4 address and drop IPv6 (flisk#2996).
    return hostNumber !== undefined && hostNumber >= 1 && hostNumber <= 65535
      ? { publish: String(hostNumber) }
      : undefined;
  }
  // The file names 0.0.0.0 on purpose, so that is what is kept.
  if (hostIp === "0.0.0.0") return { ...keepHostPort, bind: "0.0.0.0" as const };
  if (hostIp === "127.0.0.1") return keepHostPort;
  const publish = `${hostIp}:${hostNumber ?? port}`;
  return /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(publish) ? { publish } : undefined;
}

/**
 * The project as `docker compose config` resolves it (include, extends, merges, anchors), with ${VAR} templates and env
 * files left as written. Undefined when docker compose is not available, fails, or FLISK_IMPORT_DOCKER=0.
 */
function composeConfigOf(absPath: string): Obj | undefined {
  if (process.env.FLISK_IMPORT_DOCKER === "0") return undefined;
  try {
    const out = execFileSync(
      "docker",
      [
        "compose",
        "--profile",
        "*",
        "-f",
        absPath,
        "config",
        "--no-interpolate",
        "--no-env-resolution",
        // Paths stay as written in the root file; an included file's are rebased onto the project directory.
        "--no-path-resolution",
        "--format",
        "json",
      ],
      {
        cwd: dirname(absPath),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 60_000,
      },
    );
    const config = JSON.parse(out) as unknown;
    return isObj(config) ? config : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a `ports:` entry names a host port ("8000:8000", "127.0.0.1:8000:8000", `published:`), not only a container port. */
function hasHostSide(entry: unknown): boolean {
  if (isObj(entry)) return entry.published !== undefined && entry.published !== "";
  return typeof entry === "string" && splitColons(splitPortMapping(entry).mapping).length > 1;
}

function publishedPort(entry: unknown): ExtraPort | undefined {
  const port = containerPort(entry);
  if (port === undefined) return undefined;
  let protocol: "tcp" | "udp" = "tcp";
  let hostSide: ReturnType<typeof hostSideOf>;
  if (isObj(entry)) {
    const published =
      entry.published === undefined || entry.published === "" ? undefined : String(entry.published);
    const hostIp = typeof entry.host_ip === "string" ? entry.host_ip : undefined;
    if (entry.protocol === "udp") protocol = "udp";
    hostSide = hostSideOf(port, hostIp, published);
  } else if (typeof entry === "string") {
    const parsed = splitPortMapping(entry);
    protocol = parsed.protocol;
    // [HOST_IP:][HOST_PORT:]CONTAINER_PORT, where the host side may hold ${VAR:-default} or ${VAR:?msg} with colons or slashes.
    const sides = splitColons(parsed.mapping);
    sides.pop();
    const host = sides.length > 0 ? sides.join(":") : undefined;
    if (host === undefined) hostSide = hostSideOf(port, undefined, undefined);
    else if (host.includes("${")) hostSide = hostSideOf(port, undefined, host);
    else {
      const at = host.lastIndexOf(":");
      hostSide =
        at === -1
          ? hostSideOf(port, undefined, host)
          : hostSideOf(port, host.slice(0, at), host.slice(at + 1));
    }
  } else {
    hostSide = {};
  }
  return {
    port,
    ...(hostSide ?? {}),
    ...(protocol === "udp" ? { protocol } : {}),
  };
}

/** A volume entry in short form for the plan, also when docker compose config wrote it in long form. */
function volumeText(entry: unknown): unknown {
  if (!isObj(entry) || typeof entry.target !== "string") return entry;
  const source = typeof entry.source === "string" && entry.source ? `${entry.source}:` : "";
  return `${source}${entry.target}${entry.read_only === true ? ":ro" : ""}`;
}

/** Mount options that change nothing on this host: Docker Desktop's consistency hints, and `rw`, the default. */
const NO_EFFECT_OPTIONS = new Set(["rw", "cached", "delegated", "consistent"]);

/** A bind source that stays inside the project: `./x`, resolved against the Compose file's folder. */
function insideProject(source: string, composeDir: string): string | undefined {
  if (isAbsolute(source) || !HOST_PATH.test(source)) return undefined;
  const resolved = normalize(join(composeDir, source));
  return resolved === ".." || resolved.startsWith("../") ? undefined : resolved;
}

/**
 * The bind sources service.json takes with their variable kept: `${NAME}`, `${NAME:-./path}` and `${NAME-./path}`, each
 * with an optional `/sub/path`.
 */
function envSource(source: string, composeDir: string, vars: ComposeVars) {
  const match = source.match(
    /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)(\.{1,2}(?:\/[A-Za-z0-9_.-]+)*\/?))?\}((?:\/[A-Za-z0-9_.-]+)*)\/?$/,
  );
  if (!match) return undefined;
  const [, name, op = "", fallback, suffix = ""] = match as unknown as string[];
  if (suffix.split("/").some((part) => part === "." || part === "..")) return undefined;
  if (fallback === undefined) {
    // A bare variable must hold an absolute path for Flisk. HOME is always outside the project, and a relative value
    // in .env is read now instead.
    const value = vars[name as string];
    if (name === "HOME" || name === "PWD" || (value !== undefined && !isAbsolute(value)))
      return undefined;
    return { resolved: "", fromEnv: { name: name as string, op: "" as const, suffix } };
  }
  const resolved = insideProject(fallback, composeDir);
  if (resolved === undefined) return undefined;
  return {
    resolved,
    fromEnv: { name: name as string, op: op as ":-" | "-", ...(suffix ? { suffix } : {}) },
  };
}

/** A volume name Flisk accepts for a Compose key with dots or capitals; the Docker volume keeps its own name. */
function volumeKey(source: string): string | undefined {
  const key = source.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  return VOLUME_NAME.test(key) ? key : undefined;
}

/**
 * One `volumes:` entry. Bind sources are resolved against the Compose file's folder. `rewritten` is set when a variable
 * in the entry had to be filled in.
 */
function volumeOf(
  entry: unknown,
  composeDir: string,
  vars: ComposeVars,
): (VolumeMount & { rewritten?: string[] }) | undefined {
  let source: unknown;
  let target: unknown;
  let readOnly = false;
  let type: unknown;
  let selinux: "z" | "Z" | undefined;
  if (typeof entry === "string") {
    const parts = splitColons(entry);
    if (parts.length === 1) [target] = parts;
    else if (parts.length <= 3) [source, target] = parts;
    else return undefined;
    for (const option of parts[2]?.split(",") ?? []) {
      if (option === "ro") readOnly = true;
      else if (option === "z" || option === "Z") selinux = option;
      else if (!NO_EFFECT_OPTIONS.has(option)) return undefined;
    }
  } else if (isObj(entry)) {
    ({ source, target, type } = entry);
    readOnly = entry.read_only === true;
    if (type !== undefined && type !== "volume" && type !== "bind") return undefined;
    const label = isObj(entry.bind) ? entry.bind.selinux : undefined;
    if (label === "z" || label === "Z") selinux = label;
    else if (label !== undefined) return undefined;
  } else {
    return undefined;
  }
  const rewritten: string[] = [];
  if (typeof target !== "string") return undefined;
  if (target.includes("$")) {
    const filled = interpolate(target, vars);
    if (filled === undefined) return undefined;
    rewritten.push(...variableNames(target));
    target = filled;
  }
  if (!CONTAINER_PATH.test(target as string)) return undefined;
  const done = (volume: VolumeMount) => ({
    ...volume,
    ...(readOnly ? { readOnly } : {}),
    // Compose relabels bind mounts only, so `:z` on a named volume changes nothing.
    ...(selinux && volume.bind ? { selinux } : {}),
    ...(rewritten.length ? { rewritten: [...new Set(rewritten)] } : {}),
  });
  // No source: an anonymous volume. It becomes a named one (see the caller).
  if (source === undefined || source === "")
    return type === "bind"
      ? undefined
      : done({ source: "", target: target as string, bind: false });
  if (typeof source !== "string") return undefined;
  // `$PWD` is the folder `docker compose` is run from: the Compose file's own.
  source = source.replace(/^\$(?:PWD\b|\{PWD(?::?-[^}]*)?\})/, ".");
  let path = source as string;
  if (path.includes("$")) {
    const kept = envSource(path, composeDir, vars);
    if (kept)
      return done({
        source: kept.resolved,
        target: target as string,
        bind: true,
        fromEnv: kept.fromEnv,
      });
    const filled = interpolate(path, vars);
    if (filled === undefined || filled === "") return undefined;
    rewritten.push(...variableNames(path));
    path = filled;
  }
  const bind = type === "bind" || path.startsWith(".") || path.startsWith("/");
  if (bind) {
    const resolved = insideProject(path, composeDir);
    return resolved === undefined
      ? undefined
      : done({ source: resolved, target: target as string, bind });
  }
  if (path.includes("/") || path.startsWith("~")) return undefined;
  const key = volumeKey(path);
  return key ? done({ source: key, target: target as string, bind, composeKey: path }) : undefined;
}

const ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Compose build.args (a map, or a list of NAME=value) as strings; undefined when there are none or one is unusable. */
function buildArgsOf(build: unknown): Record<string, string> | undefined {
  if (!isObj(build) || build.args === undefined) return undefined;
  const pairs: [string, unknown][] = Array.isArray(build.args)
    ? build.args.map((a) =>
        typeof a === "string" && a.includes("=")
          ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]
          : [String(a), undefined],
      )
    : isObj(build.args)
      ? Object.entries(build.args)
      : [];
  const out: Record<string, string> = {};
  for (const [name, value] of pairs) {
    if (!ARG_NAME.test(name) || value === undefined || value === null || typeof value === "object")
      return undefined;
    const text = String(value);
    if (text.includes("\n")) return undefined;
    out[name] = text;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Compose logging: a driver and string options (max-file: 3 becomes "3"). */
function loggingOf(
  value: unknown,
): { driver?: string; options?: Record<string, string> } | undefined {
  if (!isObj(value)) return undefined;
  const out: { driver?: string; options?: Record<string, string> } = {};
  if (value.driver !== undefined) {
    if (typeof value.driver !== "string" || !/^[a-z0-9][a-z0-9_.-]*$/.test(value.driver))
      return undefined;
    out.driver = value.driver;
  }
  if (value.options !== undefined) {
    if (!isObj(value.options)) return undefined;
    const options: Record<string, string> = {};
    for (const [key, v] of Object.entries(value.options)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(key) || v === null || typeof v === "object")
        return undefined;
      const text = String(v);
      if (/[\n\r]/.test(text)) return undefined;
      options[key] = text;
    }
    out.options = options;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Compose's project name: top-level `name`, else the directory name, lowercased with other characters dropped. */
export function projectNameOf(root: unknown, absPath: string): string | undefined {
  const raw =
    isObj(root) && typeof root.name === "string" && !root.name.includes("$")
      ? root.name
      : basename(dirname(absPath));
  const name = raw.toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return /^[a-z0-9]/.test(name) ? name : undefined;
}

/**
 * The Docker name of a named volume, as `docker compose up` created it: its own `name:`, the key itself when it is
 * `external`, else `<project>_<key>`. Undefined when the name uses Compose variables.
 */
function dockerVolumeName(
  key: string,
  volumes: unknown,
  project: string | undefined,
): string | undefined {
  const def = isObj(volumes) ? volumes[key] : undefined;
  if (isObj(def) && typeof def.name === "string")
    return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(def.name) ? def.name : undefined;
  if (isObj(def) && (def.external === true || isObj(def.external))) return key;
  return project ? `${project}_${key}` : undefined;
}

function envNames(environment: unknown): string[] {
  if (Array.isArray(environment)) {
    return environment
      .filter((e) => typeof e === "string")
      .map((e) => (e as string).split("=")[0] as string);
  }
  return isObj(environment) ? Object.keys(environment) : [];
}

/** Whether a value holds an unescaped `${VAR}` interpolation opener. */
function hasUnescapedBracedInterpolation(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== "$") continue;
    if (value[i + 1] === "$") {
      i++;
      continue;
    }
    if (value[i + 1] === "{") return true;
  }
  return false;
}

/** Whether a value holds an unescaped unbraced `$VAR` reference. */
function hasUnbracedComposeReference(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== "$") continue;
    if (value[i + 1] === "$") {
      i++;
      continue;
    }
    if (/^[A-Za-z_]/.test(value.slice(i + 1))) return true;
  }
  return false;
}

/** Literal environment values; interpolated ones (`$VAR` or `${VAR}`) and empty entries are left for the user. */
function envValues(environment: unknown): Record<string, string> {
  const pairs: [string, unknown][] = Array.isArray(environment)
    ? environment
        .filter((e): e is string => typeof e === "string" && e.includes("="))
        .map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)])
    : isObj(environment)
      ? Object.entries(environment)
      : [];
  const out: Record<string, string> = {};
  for (const [key, raw] of pairs) {
    if (raw === null || raw === undefined || typeof raw === "object") continue;
    const value = String(raw);
    if (
      hasUnescapedBracedInterpolation(value) ||
      hasUnbracedComposeReference(value) ||
      value.includes("\n")
    )
      continue;
    out[key] = value;
  }
  return out;
}

/** The end of the `${...}` expression that starts at `start`, nested defaults included; undefined when it is not one. */
function expressionEnd(text: string, start: number): number | undefined {
  if (!text.startsWith("${", start)) return undefined;
  const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(start + 2));
  if (!name) return undefined;
  let i = start + 2 + name[0].length;
  if (text[i] === "}") return i + 1;
  const op = /^:?[-?+]/.exec(text.slice(i));
  if (!op) return undefined;
  i += op[0].length;
  while (i < text.length) {
    if (text.startsWith("${", i)) {
      const end = expressionEnd(text, i);
      if (end === undefined) return undefined;
      i = end;
    } else if (text[i] === "}") return i + 1;
    else if (text[i] === "\n") return undefined;
    else if (text[i] === "$") {
      if (text[i + 1] === "$") {
        i += 2;
        continue;
      }
      i = unbracedReferenceEnd(text, i) ?? i + 1;
    } else i++;
  }
  return undefined;
}

/** The end of the unbraced `$VAR` reference that starts at `start`; undefined when it is not one. */
function unbracedReferenceEnd(text: string, start: number): number | undefined {
  if (text[start] !== "$") return undefined;
  const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(start + 1))?.[0];
  return name ? start + 1 + name.length : undefined;
}

/** The end of a braced or unbraced Compose reference that starts at `start`. */
function referenceEnd(text: string, start: number): number | undefined {
  return text.startsWith("${", start)
    ? expressionEnd(text, start)
    : unbracedReferenceEnd(text, start);
}

/**
 * A value that is nothing but Compose interpolation: `$URL`, `${URL}`, `${PORT:-80}`, `${PORT-80}`,
 * nested `${A:-${B:-file}}`. It holds no secret itself (a default is what the project's Compose file already
 * commits), so it stays in `env`.
 */
export function isComposeExpression(value: string): boolean {
  let i = 0;
  while (i < value.length) {
    const end = referenceEnd(value, i);
    if (end === undefined) return false;
    i = end;
  }
  return value.length > 0;
}

/**
 * A value that mixes Compose expressions with literal text (`${SERVER_NAME:-localhost, :443}, php:80`,
 * `db-$DB_NAME`), every unescaped reference starting a valid expression. A dollar that starts neither form is
 * literal text. Undefined when it is not one; else the literal text with the expressions taken out.
 */
export function composeTemplateText(value: string): string | undefined {
  if (value.includes("\n")) return undefined;
  let literal = "";
  let sawReference = false;
  let i = 0;
  while (i < value.length) {
    if (value[i] === "$" && value[i + 1] === "$") {
      literal += "$";
      i += 2;
      continue;
    }
    const end = referenceEnd(value, i);
    if (end !== undefined) {
      sawReference = true;
      i = end;
      continue;
    }
    if (value[i] === "$" && value[i + 1] === "{") return undefined;
    literal += value[i];
    i++;
  }
  return sawReference ? literal : undefined;
}

/** Values with `$VAR` or `${VAR}` references (alone or in literal text), which service.json `env` can keep as they are (Flisk 1.4.24). */
function envReferences(environment: unknown): Record<string, string> {
  const pairs: [string, unknown][] = Array.isArray(environment)
    ? environment
        .filter((e): e is string => typeof e === "string" && e.includes("="))
        .map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)])
    : isObj(environment)
      ? Object.entries(environment)
      : [];
  const out: Record<string, string> = {};
  for (const [key, raw] of pairs) {
    if (typeof raw === "string" && composeTemplateText(raw) !== undefined) out[key] = raw;
  }
  return out;
}

function commandOf(command: unknown): string | undefined {
  if (typeof command === "string") return command;
  if (Array.isArray(command) && command.every((c) => typeof c === "string"))
    return command.join(" ");
  return undefined;
}

/**
 * A Compose `command`/`entrypoint` string split into arguments the way Compose splits it (shell words: whitespace,
 * '...' kept as it is, "..." with \" \\ \$ \` escapes, a backslash escaping the next character). Compose runs no shell.
 * Undefined when the quotes or a trailing backslash do not balance.
 */
export function shellWords(text: string): string[] | undefined {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) return undefined;
      word += text.slice(i + 1, end);
      inWord = true;
      i = end;
    } else if (ch === '"') {
      inWord = true;
      let closed = false;
      for (i++; i < text.length; i++) {
        const c = text[i] as string;
        if (c === '"') {
          closed = true;
          break;
        }
        if (c === "\\" && i + 1 < text.length && '"\\$`'.includes(text[i + 1] as string)) {
          word += text[i + 1];
          i++;
        } else word += c;
      }
      if (!closed) return undefined;
    } else if (ch === "\\") {
      if (i + 1 >= text.length) return undefined;
      word += text[i + 1];
      inWord = true;
      i++;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

// A newline and a tab are fine (a multi-line `sh -c` script): Flisk writes them as \n and \t escapes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: Flisk refuses any other control character in a command
const REFUSED_COMMAND_CHAR = /[\u0000-\u0008\u000b-\u001f\u007f\u0085\u2028\u2029]/;

/**
 * Compose `command`/`entrypoint` as the argument vector for service.json `container.command` / `container.entrypoint`.
 * A list is kept as it is; a string is split into words as Compose splits it, with no shell, so an image ENTRYPOINT
 * (minio) gets `server /export` as its arguments. `$$` and `${VAR}` stay as written: Flisk writes the vector into the
 * generated Compose file, where Compose reads them exactly as it did in the original file. Only a string whose quotes do
 * not balance runs through `sh -c`, and `note` says so. An empty `entrypoint` list is kept (it drops the image's ENTRYPOINT).
 * Elements Flisk would refuse (empty, or with a control character other than a newline or a tab) give no vector, with a `note`.
 */
function containerCommandOf(
  command: unknown,
  { allowEmpty = false }: { allowEmpty?: boolean } = {},
): { argv?: string[]; note?: string } | undefined {
  let argv: string[] | undefined;
  let note: string | undefined;
  if (typeof command === "string" && command.trim()) {
    const words = shellWords(command);
    if (words?.length) argv = words;
    else {
      argv = ["sh", "-c", command];
      note = "has unbalanced quotes; it runs through sh -c, which Compose would not do";
    }
  } else if (Array.isArray(command) && command.every((c) => typeof c === "string")) {
    if (command.length > 0 || allowEmpty) argv = command as string[];
  }
  if (!argv) return undefined;
  if (argv.some((part) => part === "" || REFUSED_COMMAND_CHAR.test(part)))
    return {
      note: "has an empty argument or a control character, which Flisk's container.command and container.entrypoint refuse; not written",
    };
  return { argv, ...(note ? { note } : {}) };
}

const DURATION_UNIT: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001, us: 0.000001 };

/** Seconds from a Compose duration such as `30s`, `2m` or `1m30s`; undefined for anything it cannot read exactly. */
function secondsOf(value: unknown): number | undefined {
  if (typeof value === "number" && value > 0) return value;
  if (typeof value !== "string") return undefined;
  if (/^\d+$/.test(value)) return Number(value) > 0 ? Number(value) : undefined;
  if (!DURATION.test(value)) return undefined;
  let seconds = 0;
  for (const [, amount, unit] of value.matchAll(/([0-9]+(?:\.[0-9]+)?)(h|ms|us|m|s)/g))
    seconds += Number(amount) * (DURATION_UNIT[unit as string] as number);
  seconds = Math.round(seconds * 1000) / 1000;
  return seconds > 0 ? seconds : undefined;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_CHAR = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;

/** Compose `healthcheck` as a probe command (exit 0 is ready). `NONE` and `disable` give no probe. */
function healthProbeOf(healthcheck: unknown): HealthCheckProbe | undefined {
  if (!isObj(healthcheck) || healthcheck.disable === true) return undefined;
  const test = healthcheck.test;
  let command: string[] | undefined;
  if (typeof test === "string") command = ["sh", "-c", test];
  else if (Array.isArray(test) && test.every((t) => typeof t === "string")) {
    const [kind, ...rest] = test as string[];
    if (kind === "CMD" && rest.length > 0) command = rest;
    else if (kind === "CMD-SHELL" && rest.length > 0) command = ["sh", "-c", rest.join(" ")];
  }
  // A YAML block scalar ends in a newline; Flisk refuses line breaks and control characters in a probe.
  command = command?.map((part) => part.trim());
  if (!command || command.some((part) => part === "" || CONTROL_CHAR.test(part))) return undefined;
  const interval = secondsOf(healthcheck.interval);
  const timeout = secondsOf(healthcheck.timeout);
  const startPeriod = secondsOf(healthcheck.start_period);
  const retries =
    typeof healthcheck.retries === "number" &&
    Number.isInteger(healthcheck.retries) &&
    healthcheck.retries > 0
      ? healthcheck.retries
      : undefined;
  return {
    command,
    ...(interval ? { interval } : {}),
    ...(timeout ? { timeout } : {}),
    ...(retries ? { retries } : {}),
    ...(startPeriod ? { startPeriod } : {}),
  };
}

/** The models a service uses, joined to their top-level definitions. A model without a literal `model` is skipped. */
function modelsOf(uses: unknown, defined: unknown): ModelRef[] | undefined {
  const names = Array.isArray(uses) ? uses : isObj(uses) ? Object.keys(uses) : [];
  const out: ModelRef[] = [];
  for (const name of names) {
    const def = isObj(defined) && typeof name === "string" ? defined[name] : undefined;
    if (
      typeof name === "string" &&
      isObj(def) &&
      typeof def.model === "string" &&
      /^[A-Za-z0-9_.-]+$/.test(name)
    )
      out.push({ name, model: def.model });
  }
  return out.length ? out : undefined;
}

const PROFILE = /^[a-z0-9][a-z0-9-]*$/;
const TMPFS = /^\/[A-Za-z0-9_./-]*(:[a-z0-9=,_-]+)?$/;

/**
 * Compose profiles as Flisk names them (lowercase letters, digits and '-'). An empty name is active in a plain
 * `docker compose up`, so such a service always starts. `renamed` lists the names that changed.
 */
function profilesOf(value: unknown): { kept?: string[]; renamed: string[]; ok: boolean } {
  const renamed: string[] = [];
  if (!Array.isArray(value) || !value.every((p) => typeof p === "string"))
    return { renamed, ok: false };
  if (value.length === 0 || value.includes("")) return { renamed, ok: true };
  const kept: string[] = [];
  for (const name of value as string[]) {
    const plain = name
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+/, "");
    if (!PROFILE.test(plain)) return { renamed, ok: false };
    if (plain !== name) renamed.push(`${name} -> ${plain}`);
    kept.push(plain);
  }
  return { kept: [...new Set(kept)], renamed, ok: true };
}

/** Compose env_file entries (a string, strings, or { path, required }) as paths from the import root; undefined when one leaves it. */
function envFilesOf(value: unknown, composeDir: string): string[] | undefined {
  const entries = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  const out: string[] = [];
  for (const entry of entries) {
    const path = typeof entry === "string" ? entry : isObj(entry) ? entry.path : undefined;
    if (typeof path !== "string" || isAbsolute(path) || path.includes("$")) return undefined;
    const resolved = normalize(join(composeDir, path));
    if (resolved === ".." || resolved.startsWith("../") || !/^[A-Za-z0-9_./-]+$/.test(resolved))
      return undefined;
    out.push(resolved);
  }
  return out.length ? out : undefined;
}

/** A Compose memory size (a byte count, or a number with b, k, m or g) as Flisk writes it; "" means no limit. */
function memoryOf(value: unknown): string | undefined {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string") return undefined;
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*(?:([bkmg])(b?))?$/i.exec(text);
  if (!match) return undefined;
  const [, amount = "", unit = "", b = ""] = match;
  if (Number(amount) === 0) return "";
  if (!amount.includes(".")) return `${amount}${unit || "b"}${b}`;
  const factor = 1024 ** "bkmg".indexOf(unit.toLowerCase() || "b");
  return `${Math.round(Number(amount) * factor)}b`;
}

/** A Compose CPU count with at most two decimals; "" means no limit. */
function cpusOf(value: unknown): number | string | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  if (!/^[0-9]*\.?[0-9]+$/.test(String(value))) return undefined;
  const count = Number(value);
  if (count === 0) return "";
  if (Math.round(count * 100) / 100 !== count) return undefined;
  return Number.isInteger(count) ? count : String(count);
}

/** Compose `gpus` or a `deploy.resources.reservations.devices` list as service.json `container.gpus`. */
function gpusOf(value: unknown): "all" | number | undefined {
  if (value === "all") return "all";
  if (!Array.isArray(value) || value.length !== 1) return undefined;
  const device = value[0];
  if (!isObj(device) || device.device_ids !== undefined) return undefined;
  if (device.driver !== undefined && device.driver !== "nvidia") return undefined;
  const capabilities = Array.isArray(device.capabilities) ? device.capabilities : [];
  if (device.driver === undefined && !capabilities.includes("gpu")) return undefined;
  if (device.count === undefined || device.count === "all" || device.count === -1) return "all";
  const count = Number(device.count);
  return Number.isInteger(count) && count > 0 ? count : undefined;
}

type Limits = {
  tmpfs?: string[];
  cpus?: number | string;
  memory?: string;
  gpus?: "all" | number;
  ipc?: ContainerOptions["ipc"];
};

/** tmpfs, CPU and memory limits, GPUs and ipc, and the parts that could not be carried over. */
function runtimeLimitsOf(raw: Obj): Limits & { dropped: string[] } {
  const dropped: string[] = [];
  const out: Limits = {};
  if (raw.tmpfs !== undefined) {
    const list =
      typeof raw.tmpfs === "string" ? [raw.tmpfs] : Array.isArray(raw.tmpfs) ? raw.tmpfs : [];
    const kept = list.filter((t): t is string => typeof t === "string" && TMPFS.test(t));
    if (kept.length !== list.length || list.length === 0) dropped.push("tmpfs");
    if (kept.length) out.tmpfs = kept;
  }
  const cpus = (value: unknown, key: string) => {
    if (value === undefined) return;
    const count = cpusOf(value);
    if (count === undefined) dropped.push(key);
    else if (count !== "") out.cpus = count;
  };
  const memory = (value: unknown, key: string) => {
    if (value === undefined) return;
    const size = memoryOf(value);
    if (size === undefined) dropped.push(key);
    else if (size !== "") out.memory = size;
  };
  // The older service-level keys first: `deploy.resources.limits` replaces them.
  cpus(raw.cpus, "cpus");
  memory(raw.mem_limit, "mem_limit");
  if (raw.ipc !== undefined) {
    if (["host", "private", "shareable", "none"].includes(raw.ipc as string))
      out.ipc = raw.ipc as ContainerOptions["ipc"];
    else dropped.push("ipc");
  }
  if (raw.gpus !== undefined) {
    const gpus = gpusOf(raw.gpus);
    if (gpus === undefined) dropped.push("gpus");
    else out.gpus = gpus;
  }
  if (raw.deploy !== undefined) {
    const deploy = isObj(raw.deploy) ? raw.deploy : {};
    const resources = isObj(deploy.resources) ? deploy.resources : {};
    const limits = isObj(resources.limits) ? resources.limits : {};
    cpus(limits.cpus, "deploy.resources.limits.cpus");
    memory(limits.memory, "deploy.resources.limits.memory");
    dropped.push(
      ...Object.keys(limits)
        .filter((k) => k !== "cpus" && k !== "memory")
        .map((k) => `deploy.resources.limits.${k}`),
    );
    const reservations = isObj(resources.reservations) ? resources.reservations : {};
    const gpus = gpusOf(reservations.devices);
    if (gpus !== undefined) out.gpus = gpus;
    // One replica in replicated mode is what Flisk runs anyway.
    const asFlisk = (k: string) =>
      (k === "replicas" && Number(deploy.replicas) === 1) ||
      (k === "mode" && deploy.mode === "replicated");
    dropped.push(
      ...Object.keys(deploy)
        .filter((k) => k !== "resources" && !asFlisk(k))
        .map((k) => `deploy.${k}`),
      ...Object.keys(resources)
        .filter(
          (k) =>
            k !== "limits" &&
            !(
              k === "reservations" &&
              gpus !== undefined &&
              Object.keys(reservations).join() === "devices"
            ),
        )
        .map((k) => `deploy.resources.${k}`),
    );
  }
  return { ...out, dropped };
}

/** Keys whose service.json field takes a plain value, so their variables are filled in as Compose would. */
const PLAIN_VALUE_KEYS = [
  "restart",
  "user",
  "shm_size",
  "working_dir",
  "hostname",
  "tty",
  "platform",
  "stop_grace_period",
  "ipc",
  "security_opt",
  "extra_hosts",
  "mem_limit",
  "cpus",
  "gpus",
  "env_file",
  "tmpfs",
  "pull_policy",
];

/** A copy of a service with the variables of those keys filled in, and what was filled in. */
function settle(raw: Obj, vars: ComposeVars): { service: Obj; notes: string[] } {
  const notes: string[] = [];
  const walk = (value: unknown, key: string): unknown => {
    if (Array.isArray(value)) return value.map((v) => walk(v, key));
    if (isObj(value))
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, key)]));
    if (typeof value !== "string" || !value.includes("$")) return value;
    const filled = interpolate(value, vars);
    if (filled === undefined) return value;
    const names = variableNames(value);
    if (names.length)
      notes.push(
        `${key} ${JSON.stringify(value)} is read as ${JSON.stringify(filled)}: Flisk takes a plain value here, so it no longer follows ${names.join(", ")}`,
      );
    return filled;
  };
  const service: Obj = { ...raw };
  for (const key of PLAIN_VALUE_KEYS)
    if (service[key] !== undefined) service[key] = walk(service[key], key);
  // Only aliases are read from a network; a fixed address there is not carried over either way.
  if (isObj(service.networks))
    service.networks = Object.fromEntries(
      Object.entries(service.networks).map(([name, net]) => [
        name,
        isObj(net) && net.aliases !== undefined
          ? { ...net, aliases: walk(net.aliases, "network alias") }
          : net,
      ]),
    );
  const deploy = service.deploy;
  if (isObj(deploy)) {
    const resources = isObj(deploy.resources) ? deploy.resources : undefined;
    service.deploy = {
      ...deploy,
      ...(deploy.replicas !== undefined
        ? { replicas: walk(deploy.replicas, "deploy.replicas") }
        : {}),
      ...(resources?.limits !== undefined
        ? {
            resources: {
              ...resources,
              limits: walk(resources.limits, "deploy.resources.limits"),
            },
          }
        : {}),
    };
  }
  return { service, notes };
}

/** A key that asks for what Flisk does anyway, so leaving it out changes nothing. */
function changesNothing(key: string, service: Obj): boolean {
  // Compose ignores `x-` extension fields.
  if (key.startsWith("x-")) return true;
  const value = service[key];
  if (key === "pull_policy")
    return (
      value === "missing" ||
      value === "if_not_present" ||
      (value === "build" && service.build !== undefined)
    );
  if (key === "stop_signal") return value === "SIGTERM";
  if (key === "scale") return value === 1;
  return false;
}

/** `links:` entries as [service, alias]. Every service already reaches the others by name, so only another alias matters. */
function linksOf(value: unknown, vars: ComposeVars): [string, string | undefined][] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const text = typeof entry === "string" ? interpolate(entry, vars) : undefined;
    if (!text) return [];
    const [name = "", alias] = text.split(":");
    return [[name, alias] as [string, string | undefined]];
  });
}

/** A port in a health URL: digits, or a shell/Compose variable such as `$${PORT:-3000}` that a shell healthcheck uses. */
const URL_PORT = String.raw`(?:\d+|\$+\{[^}\s]*\}|\$+\w+)`;
const HEALTH_URL = new RegExp(
  String.raw`(?:https?:\/\/[^\s"'/]+|(?:^|(?<=[\s"']))(?:[a-z0-9.-]+:${URL_PORT}|(?:localhost|127\.0\.0\.1)(?::${URL_PORT})?))(\/[^\s"']*)`,
  "i",
);

/** The HTTP path a Compose healthcheck command probes (`wget -qO- http://localhost:$${PORT:-3000}/api/health`), if it names one. */
function healthPathOf(healthcheck: unknown): string | undefined {
  if (!isObj(healthcheck) || !Array.isArray(healthcheck.test)) return undefined;
  const test = healthcheck.test
    .filter((part): part is string => typeof part === "string")
    .join(" ");
  // Shell punctuation after the URL (`curl .../health);`) is not part of it.
  const path = test.match(HEALTH_URL)?.[1]?.replace(/[);,|&>]+$/, "");
  if (path === undefined) return undefined;
  // The query and fragment are not part of the route Traefik checks. The port may be a variable, so no URL parsing here.
  return path.split(/[?#]/)[0] || "/";
}

/** A literal port on localhost or 127.0.0.1 in a Compose healthcheck command (`curl -f http://localhost:3000/up` gives 3000). */
const LOCAL_HEALTH_PORT =
  /(?:^|[\s"'/@])(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{1,5})(?=[/\s"']|$)/i;

function healthPortOf(healthcheck: unknown): number | undefined {
  if (!isObj(healthcheck) || !Array.isArray(healthcheck.test)) return undefined;
  const test = healthcheck.test
    .filter((part): part is string => typeof part === "string")
    .join(" ");
  const port = Number(test.match(LOCAL_HEALTH_PORT)?.[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

/** The one container port a Compose `expose:` list names ("3000", 3000, "3000/tcp"), or undefined for none or several. */
function exposedPortOf(expose: unknown): number | undefined {
  if (!Array.isArray(expose)) return undefined;
  const ports = [
    ...new Set(
      expose
        .map((entry) => String(entry).match(/^(\d{1,5})(?:\/tcp)?$/)?.[1])
        .filter((p): p is string => p !== undefined)
        .map(Number)
        .filter((p) => p >= 1 && p <= 65535),
    ),
  ];
  return ports.length === 1 ? ports[0] : undefined;
}

registerDetector({
  id: "compose",
  claim: (relPath) => /^(docker-)?compose\.ya?ml$/.test(relPath),
  parse(absPath, relPath) {
    const composeDir = dirname(relPath) === "." ? "" : dirname(relPath);
    const base = { file: relPath, detector: "compose" };
    const skips: Skip[] = [];
    const candidates: Candidate[] = [];

    const doc = parseDocument(readFileSync(absPath, "utf8"), { merge: true });
    if (doc.errors.length > 0) {
      const error = doc.errors[0];
      const start = error?.linePos?.[0];
      const at = start ? ` at line ${start.line}, column ${start.col}` : "";
      // The YAML message repeats its own position and appends the source line; the prefix already names both.
      const detail = (error?.message ?? "could not be parsed")
        .split("\n")[0]
        ?.replace(/ at line \d+, column \d+:?$/, "");
      throw new ImportError(`${relPath} is not valid YAML${at}: ${detail}`, [
        `Fix ${relPath}; \`docker compose config\` reports the same parse error`,
      ]);
    }
    let usesAnchors = false;
    visit(doc, {
      Alias() {
        usesAnchors = true;
      },
      Node(_key, node: Node) {
        if ((node as { anchor?: string }).anchor || isAlias(node)) usesAnchors = true;
      },
    });
    if (usesAnchors) {
      skips.push({
        ...base,
        reason: "uses YAML anchors/aliases; values were read after resolution",
      });
    }
    const rawRoot = doc.toJS() as unknown;
    // `docker compose config` resolves include, extends and merges as `docker compose up` does; the YAML is the fallback.
    const resolved = composeConfigOf(absPath);
    const root = resolved ?? rawRoot;
    const absComposeDir = dirname(absPath);
    const vars = readComposeVars(join(absComposeDir, ".env"));
    const planRoot = resolvePath(
      absComposeDir,
      ...(composeDir ? composeDir.split("/").map(() => "..") : []),
    );
    const projectRoot = findProjectBoundary(planRoot);
    const written = isObj(root) && isObj(root.services) ? root.services : null;
    const services =
      written && !resolved ? resolveExtends(written, absComposeDir, projectRoot, vars) : written;
    const unread =
      isObj(rawRoot) &&
      (rawRoot.include !== undefined ||
        Object.values(services ?? {}).some((s) => isObj(s) && s.extends !== undefined));
    if (!resolved && unread)
      skips.push({
        ...base,
        reason:
          "uses include or extends, which only `docker compose config` resolves; docker compose was not available (or failed), so the file was read as YAML",
      });
    if (!services || (!resolved && !isMap(doc.get("services", true)))) {
      return { candidates, skips: [...skips, { ...base, reason: "no `services:` map" }] };
    }

    const project = projectNameOf(root, absPath);

    interface TopLevelDef {
      name: string;
      file?: string;
      unsupportedReason?: string;
    }

    const validateResourcePath = (
      resName: string,
      kind: "secret" | "config",
      filePath: string,
    ): { file?: string; error?: string } => {
      if (filePath.includes("$")) {
        return {
          error: `${kind} "${resName}" file ${JSON.stringify(filePath)} uses variables with no value; not translated`,
        };
      }
      if (isAnyAbsolute(filePath)) {
        return {
          error: `${kind} "${resName}" file ${JSON.stringify(filePath)} is outside the project root`,
        };
      }
      const absFile = resolvePath(absComposeDir, filePath);
      const safe = safeCanonicalPath(absFile, projectRoot);
      if (safe.error || !safe.canonical) {
        return {
          error: `${kind} "${resName}" file ${JSON.stringify(filePath)} cannot be resolved: ${safe.error}`,
        };
      }
      const canonicalTarget = safe.canonical;
      if (!isPathWithin(projectRoot, canonicalTarget)) {
        return {
          error: `${kind} "${resName}" file ${JSON.stringify(filePath)} is outside the project root`,
        };
      }
      const relToPlan = relative(planRoot, absFile).split("\\").join("/");
      return { file: relToPlan };
    };

    const topSecrets = new Map<string, TopLevelDef>();
    if (isObj(root) && isObj(root.secrets)) {
      for (const [secName, def] of Object.entries(root.secrets)) {
        if (!isObj(def)) {
          topSecrets.set(secName, {
            name: secName,
            unsupportedReason: `secret "${secName}" is not file-backed; not translated`,
          });
        } else if (def.external === true) {
          topSecrets.set(secName, {
            name: secName,
            unsupportedReason: `secret "${secName}" is external; not translated`,
          });
        } else if (typeof def.environment === "string") {
          topSecrets.set(secName, {
            name: secName,
            unsupportedReason: `secret "${secName}" uses environment; not translated`,
          });
        } else if (typeof def.file === "string") {
          const res = validateResourcePath(
            secName,
            "secret",
            interpolate(def.file, vars) ?? def.file,
          );
          if (res.error) {
            topSecrets.set(secName, { name: secName, unsupportedReason: res.error });
          } else {
            topSecrets.set(secName, { name: secName, file: res.file });
          }
        } else {
          topSecrets.set(secName, {
            name: secName,
            unsupportedReason: `secret "${secName}" has no file: path; not translated`,
          });
        }
      }
    }

    const topConfigs = new Map<string, TopLevelDef>();
    if (isObj(root) && isObj(root.configs)) {
      for (const [cfgName, def] of Object.entries(root.configs)) {
        if (!isObj(def)) {
          topConfigs.set(cfgName, {
            name: cfgName,
            unsupportedReason: `config "${cfgName}" is not file-backed; not translated`,
          });
        } else if (def.external === true) {
          topConfigs.set(cfgName, {
            name: cfgName,
            unsupportedReason: `config "${cfgName}" is external; not translated`,
          });
        } else if (typeof def.environment === "string") {
          topConfigs.set(cfgName, {
            name: cfgName,
            unsupportedReason: `config "${cfgName}" uses environment; not translated`,
          });
        } else if (typeof def.file === "string") {
          const res = validateResourcePath(
            cfgName,
            "config",
            interpolate(def.file, vars) ?? def.file,
          );
          if (res.error) {
            topConfigs.set(cfgName, { name: cfgName, unsupportedReason: res.error });
          } else {
            topConfigs.set(cfgName, { name: cfgName, file: res.file });
          }
        } else {
          topConfigs.set(cfgName, {
            name: cfgName,
            unsupportedReason: `config "${cfgName}" has no file: path; not translated`,
          });
        }
      }
    }

    // Top-level unsupported secrets and configs diagnostic
    for (const [, s] of topSecrets) {
      if (s.unsupportedReason) skips.push({ ...base, reason: s.unsupportedReason });
    }
    for (const [, c] of topConfigs) {
      if (c.unsupportedReason) skips.push({ ...base, reason: c.unsupportedReason });
    }

    // Services another one waits for with `condition: service_completed_successfully`: one-shot jobs.
    const awaitedJobs = new Set(
      Object.values(services).flatMap((svc) =>
        isObj(svc) && isObj(svc.depends_on)
          ? Object.entries(svc.depends_on)
              .filter(([, dep]) => isObj(dep) && dep.condition === "service_completed_successfully")
              .map(([dep]) => dep)
          : [],
      ),
    );
    const restartedByFlisk: string[] = [];
    // Volume names taken: the top-level ones, so an anonymous volume never shares another volume's data.
    const volumeNames = new Set(
      Object.keys(isObj(root) && isObj(root.volumes) ? root.volumes : {}).map(volumeKey),
    );
    // Names another service links to a service by, added to that service after the loop.
    const linkAliases = new Map<string, string[]>();
    for (const [name, written] of Object.entries(services)) {
      if (!isObj(written)) {
        skips.push({ ...base, reason: `service "${name}" is not a map` });
        continue;
      }
      if (written.extends !== undefined) {
        skips.push({
          ...base,
          reason: `service "${name}" uses \`extends\`; values are not resolved`,
        });
        continue;
      }
      const { service: raw, notes: settled } = settle(written, vars);
      for (const note of settled) skips.push({ ...base, reason: `service "${name}" ${note}` });
      const { kept: profiles, renamed, ok } = profilesOf(raw.profiles ?? []);
      if (renamed.length)
        skips.push({
          ...base,
          reason: `service "${name}" profile names are written as ${renamed.join(", ")}`,
        });
      if (!ok) {
        skips.push({
          ...base,
          reason: `service "${name}" has profiles ${JSON.stringify(raw.profiles)} that Flisk cannot name (lowercase letters, digits and '-'); not imported`,
        });
        continue;
      }

      let dir = composeDir;
      let dockerfile: string | undefined;
      let buildTarget: string | undefined;
      let standalone = true;
      if (raw.build !== undefined) {
        const build = isObj(raw.build) ? raw.build : { context: raw.build };
        const stated = typeof build.context === "string" ? build.context : ".";
        const context = interpolate(stated, vars) ?? stated;
        const resolved = normalize(join(composeDir, context));
        if (
          isAbsolute(context) ||
          context.includes("://") ||
          resolved === ".." ||
          resolved.startsWith("../")
        ) {
          skips.push({
            ...base,
            reason: `service "${name}" build context "${context}" is outside the imported directory; not imported`,
          });
          continue;
        }
        dir = resolved === "." ? "" : resolved;
        standalone = false;
        dockerfile = typeof build.dockerfile === "string" ? build.dockerfile : "Dockerfile";
        if (typeof build.target === "string" && build.target.length > 0) buildTarget = build.target;
      }

      const portEntries = (Array.isArray(raw.ports) ? raw.ports : []).map((entry) =>
        readablePort(entry, vars),
      );
      const ports = [
        ...new Set(portEntries.map(containerPort).filter((p): p is number => p !== undefined)),
      ];
      const unreadable = portEntries.filter((entry) => containerPort(entry) === undefined);
      if (unreadable.length > 0) {
        skips.push({
          ...base,
          reason:
            ports.length === 0
              ? `service "${name}" ports not understood (${JSON.stringify(unreadable)}); it is imported as a private service with no route`
              : `service "${name}" has port entries that were not understood and ignored (${JSON.stringify(unreadable)}); only ${ports.join(", ")} was read`,
        });
      }
      const image = typeof raw.image === "string" ? plainImage(raw.image, vars) : undefined;
      if (image !== undefined) {
        const gone = variableNames(raw.image as string).filter(
          (v) => !variableNames(image).includes(v),
        );
        if (gone.length)
          skips.push({
            ...base,
            reason: `service "${name}" image ${JSON.stringify(raw.image)} is written as ${JSON.stringify(image)}: it no longer follows ${gone.join(", ")}`,
          });
      }
      const mailCatcher = image !== undefined && MAIL_CATCHER_IMAGE.test(image);
      const selectedPort = mailCatcher
        ? mailCatcherPortOf(ports)
        : webPortOf(ports, image, raw, Array.isArray(raw.ports) ? raw.ports : [], vars);
      // Any single published port that is not a known database/broker port is treated as HTTP,
      // including 8000 and 8080, except a mail catcher's SMTP port. A service whose image primarily
      // serves another protocol, or one with no published port, stays private.
      // Neo4j and Qdrant publish Bolt and gRPC beside their web page; alone, those are not HTTP either.
      const nonHttpImage =
        image !== undefined &&
        (isNonHttpImage(image) ||
          (webPageOfImage(image) !== undefined &&
            selectedPort !== undefined &&
            SECONDARY_PORTS.has(selectedPort)));
      const exposeViaProxy =
        selectedPort !== undefined &&
        !NON_HTTP_PORTS.has(selectedPort) &&
        !nonHttpImage &&
        !(mailCatcher && selectedPort === MAIL_CATCHER_SMTP_PORT);
      if (ports.length > 1 && selectedPort === undefined) {
        skips.push({
          ...base,
          reason: `service "${name}" lists several ports (${ports.join(", ")}); no single HTTP container port could be identified, so none is routed (all stay published, as extraPorts)`,
        });
      } else if (ports.length > 1 && !exposeViaProxy) {
        skips.push({
          ...base,
          reason: `service "${name}" lists several ports (${ports.join(", ")}); it stays private, so none is routed (all stay published, as extraPorts)`,
        });
      } else if (ports.length > 1) {
        skips.push({
          ...base,
          reason: `service "${name}" publishes extra container ports (${ports.filter((port) => port !== selectedPort).join(", ")}); Flisk routes only ${selectedPort} and keeps the others published as extraPorts`,
        });
      }
      // Every dependency keeps its Compose condition; the list form, and a map entry without one, mean service_started.
      const dependsOnConditions: Record<string, DependsOnCondition> = {};
      const dependencyEntries: [string, unknown][] = Array.isArray(raw.depends_on)
        ? raw.depends_on
            .filter((d): d is string => typeof d === "string")
            .map((d) => [d, undefined])
        : isObj(raw.depends_on)
          ? Object.entries(raw.depends_on)
          : [];
      for (const [dep, value] of dependencyEntries) {
        const condition = isObj(value) ? value.condition : undefined;
        dependsOnConditions[dep] =
          condition === "service_healthy" || condition === "service_completed_successfully"
            ? condition
            : "service_started";
      }
      for (const [target, alias] of linksOf(raw.links, vars)) {
        if (!Object.hasOwn(services, target)) continue;
        dependsOnConditions[target] ??= "service_started";
        if (alias && alias !== target && NETWORK_ALIAS.test(alias))
          linkAliases.set(target, [...(linkAliases.get(target) ?? []), alias]);
      }
      const buildArgs = buildArgsOf(raw.build);
      if (raw.build !== undefined && isObj(raw.build) && raw.build.args !== undefined && !buildArgs)
        skips.push({
          ...base,
          reason: `service "${name}" build.args ${JSON.stringify(raw.build.args)} has names or values Flisk does not accept; not used`,
        });
      const logging = loggingOf(raw.logging);
      if (raw.logging !== undefined && !logging)
        skips.push({
          ...base,
          reason: `service "${name}" logging ${JSON.stringify(raw.logging)} has a driver or options Flisk does not accept; not used`,
        });
      const dependsOn = Object.keys(dependsOnConditions);
      const command = commandOf(raw.command);
      const models = modelsOf(raw.models, isObj(root) ? root.models : undefined);
      const commandArgs = containerCommandOf(raw.command);
      const entrypointArgs = containerCommandOf(raw.entrypoint, { allowEmpty: true });
      const containerCommand = commandArgs?.argv;
      const containerEntrypoint = entrypointArgs?.argv;
      for (const [key, args] of [
        ["command", commandArgs],
        ["entrypoint", entrypointArgs],
      ] as const) {
        if (args?.note)
          skips.push({
            ...base,
            reason: `service "${name}" ${key} ${JSON.stringify(raw[key])} ${args.note}`,
          });
      }
      // `disable: true` or `test: ["NONE"]` turns off the image's own HEALTHCHECK too, so it is kept as healthCheck: false.
      const healthOff =
        isObj(raw.healthcheck) &&
        (raw.healthcheck.disable === true ||
          (Array.isArray(raw.healthcheck.test) && raw.healthcheck.test[0] === "NONE"));
      const healthProbe = healthOff ? false : healthProbeOf(raw.healthcheck);
      if (healthProbe === undefined && isObj(raw.healthcheck) && raw.healthcheck.test !== undefined)
        skips.push({
          ...base,
          reason: `service "${name}" healthcheck command has line breaks or an empty argument, which Flisk refuses; not used`,
        });
      const envKeys = envNames(raw.environment);
      const env = envValues(raw.environment);
      const envRefs = envReferences(raw.environment);
      const foundHealthPath = healthPathOf(raw.healthcheck);
      const healthCheckPath =
        foundHealthPath && HEALTH_CHECK_PATH_PATTERN.test(foundHealthPath)
          ? foundHealthPath
          : undefined;
      if (foundHealthPath && !healthCheckPath) {
        skips.push({
          ...base,
          reason: `service "${name}" health path "${foundHealthPath}" has characters Flisk does not accept (only a-z, 0-9, / and -); not used`,
        });
      }
      const { container: options, dropped } = containerOf(raw);
      const limits = runtimeLimitsOf(raw);
      const { dropped: limitsDropped, ...limitValues } = limits;
      const network = networkOptionsOf(raw);
      const merged = { ...(options ?? {}), ...limitValues, ...network.options };
      const container = Object.keys(merged).length ? merged : undefined;
      for (const reason of network.dropped) {
        skips.push({ ...base, reason: `service "${name}" ${reason}` });
      }
      if (raw.container_name !== undefined) {
        skips.push({
          ...base,
          reason: `service "${name}" container_name ${JSON.stringify(raw.container_name)} is dropped: Flisk names containers itself; other services reach it by its service name`,
        });
      }
      for (const key of limitsDropped) {
        skips.push({ ...base, reason: `service "${name}" ${key} is not carried over; not used` });
      }
      const envFile = envFilesOf(raw.env_file, composeDir);
      if (raw.env_file !== undefined && !envFile) {
        skips.push({
          ...base,
          reason: `service "${name}" env_file ${JSON.stringify(raw.env_file)} is outside the imported directory or uses Compose variables; not used`,
        });
      }
      for (const key of dropped) {
        skips.push({
          ...base,
          reason: `service "${name}" ${key} ${JSON.stringify(raw[key])} has values Flisk does not accept; not used`,
        });
      }
      // Every published port stays published on the same host address (service.json extraPorts). The routed port too,
      // when Compose gives it a host side ("${APP_PORT:-8000}:8000"), so the app is still reachable without Traefik
      // (and in an exported docker-compose.yml); a bare routed "8000" is reached through Traefik only.
      const extraPorts = withoutRepeats(
        portEntries
          .filter(
            (entry) =>
              containerPort(entry) !== selectedPort || !exposeViaProxy || hasHostSide(entry),
          )
          .map(publishedPort)
          .filter((p): p is ExtraPort => p !== undefined),
      );
      let sidecarOf: string | undefined;
      if (raw.network_mode !== undefined) {
        const mode = typeof raw.network_mode === "string" ? raw.network_mode : "";
        if (mode.startsWith("service:") && mode.length > "service:".length) {
          sidecarOf = mode.slice("service:".length);
        } else if (mode !== "bridge" && mode !== "default") {
          skips.push({
            ...base,
            reason: `service "${name}" network_mode "${mode}" is not translated; Flisk only shares another service's network (service:<name>)`,
          });
        }
      }
      const volumes: VolumeMount[] = [];
      for (const entry of Array.isArray(raw.volumes) ? raw.volumes : []) {
        const found = volumeOf(entry, composeDir, vars);
        if (!found) {
          skips.push({
            ...base,
            reason: `service "${name}" volume ${JSON.stringify(volumeText(entry))} is not translated (a path outside the imported directory, or Compose variables with no value); not mounted`,
          });
          continue;
        }
        const { rewritten, composeKey, ...volume } = found;
        if (rewritten)
          skips.push({
            ...base,
            reason: `service "${name}" volume ${JSON.stringify(volumeText(entry))} is mounted as ${volume.source || "."}:${volume.target}: it no longer follows ${rewritten.join(", ")}`,
          });
        if (!volume.bind && volume.source === "") {
          // `/data/a` and `/data-a` spell the same, so a second one gets a number.
          const stem = volumeKey(`v-${name}${volume.target}`)?.slice(2) || "volume";
          let source = stem;
          for (let n = 2; volumeNames.has(source); n++) source = `${stem}-${n}`;
          volumeNames.add(source);
          volumes.push({ ...volume, source, anonymous: true });
          continue;
        }
        const dockerName = volume.bind
          ? undefined
          : dockerVolumeName(
              composeKey ?? volume.source,
              isObj(root) ? root.volumes : undefined,
              project,
            );
        volumes.push(dockerName ? { ...volume, name: dockerName } : volume);
      }
      // `on-failure:5` caps the retries at 5; service.json keeps the cap (1 to 100).
      const restart =
        typeof raw.restart === "string" &&
        (RESTART.has(raw.restart) || RESTART_LIMIT.test(raw.restart))
          ? (raw.restart as Candidate["restart"])
          : undefined;
      if (raw.restart !== undefined && !restart) {
        skips.push({
          ...base,
          reason: `service "${name}" restart ${JSON.stringify(raw.restart)} is not a policy Flisk accepts (no, always, unless-stopped, on-failure, on-failure:1 to 100); not used`,
        });
      }
      const untranslated = Object.keys(raw).filter(
        (key) => !TRANSLATED_KEYS.has(key) && !changesNothing(key, raw),
      );
      if (untranslated.length) {
        skips.push({
          ...base,
          reason: `service "${name}" keys not translated: ${untranslated.join(", ")}`,
        });
      }
      const secretFiles: FileSecret[] = [];
      if (raw.secrets !== undefined) {
        const entries = Array.isArray(raw.secrets) ? raw.secrets : [];
        for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
          const entry = entries[entryIdx];
          let sourceName: string | undefined;
          let targetPath: string | undefined;
          let uid: string | undefined;
          let gid: string | undefined;
          let mode: number | string | undefined;
          if (typeof entry === "string") {
            sourceName = entry;
            targetPath = `/run/secrets/${entry}`;
          } else if (isObj(entry) && typeof entry.source === "string") {
            sourceName = entry.source;
            targetPath =
              typeof entry.target === "string" ? entry.target : `/run/secrets/${sourceName}`;
            if (typeof entry.uid === "string" || typeof entry.uid === "number")
              uid = String(entry.uid);
            if (typeof entry.gid === "string" || typeof entry.gid === "number")
              gid = String(entry.gid);
            const astNode = doc.getIn(["services", name, "secrets", entryIdx, "mode"], true);
            mode = parseComposeMode(entry.mode, astNode);
          }
          if (!sourceName) {
            skips.push({
              ...base,
              reason: `service "${name}" secret entry is not valid; not mounted`,
            });
            continue;
          }
          const topSec = topSecrets.get(sourceName);
          if (!topSec) {
            skips.push({
              ...base,
              reason: `service "${name}" secret "${sourceName}" is not declared in top-level secrets; not mounted`,
            });
            continue;
          }
          if (topSec.unsupportedReason) {
            skips.push({
              ...base,
              reason: `service "${name}" secret "${sourceName}" is not translated: ${topSec.unsupportedReason}`,
            });
            continue;
          }
          if (topSec.file) {
            // A long-form entry may omit target or give one Compose cannot read as a path; mount at the usual place.
            // A relative target is a name under /run/secrets, as Compose reads it.
            const stated = targetPath ?? sourceName;
            const target = stated.startsWith("/") ? stated : `/run/secrets/${stated}`;
            secretFiles.push({
              name: sourceName,
              source: topSec.file,
              target,
              ...(uid !== undefined ? { uid } : {}),
              ...(gid !== undefined ? { gid } : {}),
              ...(mode !== undefined ? { mode } : {}),
            });
          }
        }
      }

      const configs: ConfigFile[] = [];
      if (raw.configs !== undefined) {
        const entries = Array.isArray(raw.configs) ? raw.configs : [];
        for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
          const entry = entries[entryIdx];
          let sourceName: string | undefined;
          let targetPath: string | undefined;
          let uid: string | undefined;
          let gid: string | undefined;
          let mode: number | string | undefined;
          if (typeof entry === "string") {
            sourceName = entry;
            targetPath = `/${entry}`;
          } else if (isObj(entry) && typeof entry.source === "string") {
            sourceName = entry.source;
            targetPath = typeof entry.target === "string" ? entry.target : `/${sourceName}`;
            if (typeof entry.uid === "string" || typeof entry.uid === "number")
              uid = String(entry.uid);
            if (typeof entry.gid === "string" || typeof entry.gid === "number")
              gid = String(entry.gid);
            const astNode = doc.getIn(["services", name, "configs", entryIdx, "mode"], true);
            mode = parseComposeMode(entry.mode, astNode);
          }
          if (!sourceName) {
            skips.push({
              ...base,
              reason: `service "${name}" config entry is not valid; not mounted`,
            });
            continue;
          }
          const topCfg = topConfigs.get(sourceName);
          if (!topCfg) {
            skips.push({
              ...base,
              reason: `service "${name}" config "${sourceName}" is not declared in top-level configs; not mounted`,
            });
            continue;
          }
          if (topCfg.unsupportedReason) {
            skips.push({
              ...base,
              reason: `service "${name}" config "${sourceName}" is not translated: ${topCfg.unsupportedReason}`,
            });
            continue;
          }
          if (topCfg.file) {
            // A long-form entry may omit target or give one Compose cannot read as a path; mount at the usual place.
            const stated = targetPath ?? sourceName;
            const target = stated.startsWith("/") ? stated : `/${stated}`;
            configs.push({
              name: sourceName,
              source: topCfg.file,
              target,
              ...(uid !== undefined ? { uid } : {}),
              ...(gid !== undefined ? { gid } : {}),
              ...(mode !== undefined ? { mode } : {}),
            });
          }
        }
      }

      // A service that publishes nothing still listens somewhere inside its container. Flisk passes the service.json
      // port to the container as $PORT, and apps such as Rails/Puma bind to it; an assigned placeholder (4000-4999)
      // therefore moves the app off the port its own healthcheck probes, and the container never turns healthy
      // (flisk#3348, dilolabs/nosia). So the port comes from a single `expose:` entry, or from the localhost port the
      // healthcheck itself calls, or from the default container port of a well-known database image (flisk#94).
      // It stays private either way: nothing new is published or routed.
      const statedPort =
        selectedPort ??
        (ports.length === 0
          ? healthOff
            ? exposedPortOf(raw.expose)
            : (exposedPortOf(raw.expose) ?? healthPortOf(raw.healthcheck))
          : undefined);
      // Only when Compose states nothing; the plan labels it "(image default)", not "(from Compose)".
      const imagePort =
        statedPort === undefined && ports.length === 0 && image !== undefined
          ? defaultPortOfImage(image)
          : undefined;
      const listenPort = statedPort ?? imagePort;

      candidates.push({
        kind: "service",
        name,
        dir,
        standalone,
        ...(image !== undefined ? { image } : {}),
        ...(dockerfile ? { dockerfile } : {}),
        ...(buildTarget ? { buildTarget } : {}),
        ...(command ? { command } : {}),
        ...(containerCommand ? { containerCommand } : {}),
        ...(containerEntrypoint ? { containerEntrypoint } : {}),
        ...(models ? { models } : {}),
        ...(profiles ? { profiles } : {}),
        ...(envFile ? { envFile } : {}),
        ...(healthProbe !== undefined ? { healthCheck: healthProbe } : {}),
        ...(listenPort !== undefined ? { port: listenPort } : {}),
        ...(imagePort !== undefined ? { portFromImage: true } : {}),
        ...(healthCheckPath ? { healthCheckPath } : {}),
        exposeViaProxy,
        ...(envKeys.length ? { envKeys } : {}),
        ...(Object.keys(env).length ? { env } : {}),
        ...(Object.keys(envRefs).length ? { envRefs } : {}),
        ...(dependsOn.length ? { dependsOn } : {}),
        ...(Object.keys(dependsOnConditions).length ? { dependsOnConditions } : {}),
        ...(buildArgs ? { buildArgs } : {}),
        ...(logging ? { logging } : {}),
        ...(container ? { container } : {}),
        ...(extraPorts.length ? { extraPorts } : {}),
        ...(sidecarOf ? { sidecarOf } : {}),
        ...(volumes.length ? { volumes } : {}),
        ...(secretFiles.length ? { secretFiles } : {}),
        ...(configs.length ? { configs } : {}),
        // Flisk runs a bring-your-own service with restart "no" as a one-shot job and waits for it to exit, so "no" is
        // written only when Compose says so or another service waits for this one to complete. Otherwise restart is
        // left out (Flisk's unless-stopped).
        ...(restart
          ? { restart }
          : raw.restart === undefined && awaitedJobs.has(name)
            ? { restart: "no" as const }
            : {}),
        confidence: "high",
        sources: [base],
      });
      if (raw.restart === undefined && !awaitedJobs.has(name)) restartedByFlisk.push(name);
    }
    for (const [target, aliases] of linkAliases) {
      const candidate = candidates.find((c) => c.name === target);
      if (!candidate) continue;
      const had = candidate.container?.networkAliases ?? [];
      candidate.container = {
        ...candidate.container,
        networkAliases: [...new Set([...had, ...aliases])],
      };
    }
    if (restartedByFlisk.length)
      skips.push({
        ...base,
        reason: `restart not set for ${restartedByFlisk.join(", ")}: Flisk restarts them (unless-stopped), where Compose would not restart them after a crash or a reboot`,
      });
    return { candidates, skips };
  },
});
