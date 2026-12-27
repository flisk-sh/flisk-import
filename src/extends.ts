import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { dirname, join } from "node:path/posix";
import { parse } from "yaml";
import { safeCanonicalPath } from "./flisk.js";
import { type ComposeVars, interpolate, splitColons } from "./interpolate.js";

/**
 * `extends` for the plain-YAML reading, used when `docker compose config` is not installed or refuses the file.
 * Files are read only from inside the project.
 */
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Keys Compose writes as a list or a map; merged by name. */
const NAMED_LISTS = new Set(["environment", "labels", "extra_hosts", "sysctls"]);
/** Lists Compose adds to; every other list (command, entrypoint, test) is replaced. */
const ADDED_LISTS = new Set([
  "ports",
  "expose",
  "cap_add",
  "cap_drop",
  "security_opt",
  "profiles",
  "env_file",
  "tmpfs",
  "secrets",
  "configs",
]);
/** Written as a list or a map; a child adds to what its parent waits for or joins. */
const NAMED_DEPENDENCIES: Record<string, Obj | null> = {
  depends_on: { condition: "service_started" },
  networks: null,
};

const asMap = (value: unknown): Obj =>
  Array.isArray(value)
    ? Object.fromEntries(
        value.map((entry) => {
          const text = String(entry);
          const at = text.search(/[=:]/);
          return at < 0 ? [text, null] : [text.slice(0, at), text.slice(at + 1)];
        }),
      )
    : isObj(value)
      ? value
      : {};

/** Where a volume entry mounts, so a child's mount replaces the parent's mount of the same path. */
const targetOf = (entry: unknown): string =>
  isObj(entry)
    ? String(entry.target)
    : (/(?:^|:)(\/[^:]*)(?::[a-zA-Z,]+)?$/.exec(String(entry))?.[1] ?? String(entry));

function merge(base: Obj, over: Obj): Obj {
  const out: Obj = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const had = out[key];
    if (had === undefined) out[key] = value;
    else if (Object.hasOwn(NAMED_DEPENDENCIES, key)) {
      const entry = NAMED_DEPENDENCIES[key] as Obj | null;
      const named = (v: unknown): Obj =>
        Array.isArray(v) ? Object.fromEntries(v.map((n) => [String(n), entry])) : asMap(v);
      out[key] = { ...named(had), ...named(value) };
    } else if (NAMED_LISTS.has(key)) out[key] = { ...asMap(had), ...asMap(value) };
    else if (key === "volumes" && Array.isArray(had) && Array.isArray(value)) {
      const mounted = new Set(value.map(targetOf));
      out[key] = [...had.filter((entry) => !mounted.has(targetOf(entry))), ...value];
    } else if (ADDED_LISTS.has(key))
      out[key] = [...new Set([had, value].flatMap((v) => (Array.isArray(v) ? v : [v])))];
    else if (isObj(had) && isObj(value)) out[key] = merge(had, value);
    else out[key] = value;
  }
  return out;
}

/** Relative paths of a service from another folder, rewritten to be relative to the project's Compose file. */
function rebase(service: Obj, dir: string): Obj {
  if (dir === "" || dir === ".") return service;
  const local = (path: string) =>
    /^([/~$]|[a-z]+:\/\/)/i.test(path) ? path : `./${join(dir, path)}`;
  const out: Obj = { ...service };
  if (typeof out.build === "string") out.build = local(out.build);
  else if (isObj(out.build))
    out.build = {
      ...out.build,
      context: local(typeof out.build.context === "string" ? out.build.context : "."),
    };
  if (out.env_file !== undefined) {
    const files = Array.isArray(out.env_file) ? out.env_file : [out.env_file];
    out.env_file = files.map((f) =>
      typeof f === "string"
        ? local(f)
        : isObj(f) && typeof f.path === "string"
          ? { ...f, path: local(f.path) }
          : f,
    );
  }
  if (Array.isArray(out.volumes))
    out.volumes = out.volumes.map((v) => {
      // `./data`, and the default of `${DIR:-./data}`, belong to the extended file's folder.
      const moved = (source: string) =>
        source.startsWith(".")
          ? local(source)
          : source.replace(
              /^(\$\{[A-Za-z_][A-Za-z0-9_]*:?-)(\.[^}]*)\}/,
              (_all, head: string, path: string) => `${head}${local(path)}}`,
            );
      if (typeof v === "string") {
        const [source = "", ...rest] = splitColons(v);
        return rest.length ? [moved(source), ...rest].join(":") : v;
      }
      return isObj(v) && typeof v.source === "string" ? { ...v, source: moved(v.source) } : v;
    });
  return out;
}

/** The services with every `extends` that can be followed replaced by the merged result; the others stay as written. */
export function resolveExtends(
  services: Obj,
  composeDir: string,
  projectRoot: string,
  vars: ComposeVars,
): Obj {
  const resolveOne = (name: string, all: Obj, dir: string, seen: Set<string>): Obj | undefined => {
    const service = all[name];
    if (!isObj(service)) return undefined;
    if (service.extends === undefined) return service;
    const link = isObj(service.extends) ? service.extends : { service: service.extends };
    const parent = typeof link.service === "string" ? interpolate(link.service, vars) : undefined;
    if (parent === undefined) return undefined;
    let from = all;
    let fromDir = dir;
    if (link.file !== undefined) {
      const file = typeof link.file === "string" ? interpolate(link.file, vars) : undefined;
      if (file === undefined) return undefined;
      const safe = safeCanonicalPath(resolve(composeDir, dir, file), projectRoot);
      if (safe.error || !safe.canonical) return undefined;
      try {
        const doc = parse(readFileSync(safe.canonical, "utf8"), { merge: true }) as unknown;
        if (!isObj(doc) || !isObj(doc.services)) return undefined;
        from = doc.services;
      } catch {
        return undefined;
      }
      fromDir = join(dir, dirname(file));
    }
    const key = `${relative(composeDir, resolve(composeDir, fromDir))}\0${parent}\0${link.file ?? ""}`;
    if (seen.has(key)) return undefined;
    const base = resolveOne(parent, from, fromDir, new Set([...seen, key]));
    if (!base) return undefined;
    const { extends: _extends, ...own } = service;
    // A parent from the same file is already relative to this folder.
    return merge(
      link.file === undefined
        ? base
        : rebase(base, relative(resolve(composeDir, dir), resolve(composeDir, fromDir))),
      own,
    );
  };
  return Object.fromEntries(
    Object.entries(services).map(([name, service]) => [
      name,
      resolveOne(name, services, "", new Set()) ?? service,
    ]),
  );
}
