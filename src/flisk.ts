import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute as isNativeAbsolute,
  join,
  relative,
  resolve,
} from "node:path";

/** Manifest constants of the Flisk service.json this tool writes. */
export const SERVICE_MANIFEST_SCHEMA_VERSION = 1;
export const SERVICE_MANIFEST_SCHEMA_URL = "https://flisk.sh/schema.service.json";
/**
 * Oldest Flisk core that starts an imported project: 1.3.104 added `buildContext`, 1.3.145
 * (flisk#1018) bootstraps a project that has `.flisk/project.json` but no Tiltfile yet, and the
 * release after 1.4.10 (flisk#2646) accepts a bring-your-own port outside 4000-5999 and two-letter
 * names, and 1.4.31 adds container.entrypoint next to container.command, which this importer writes for a Compose
 * `command` / `entrypoint` instead of a generated Dockerfile. Stated, not checked: it does not read the installed version.
 */
export const MIN_CORE_VERSION = "1.4.31";
/**
 * The core change that runs a registered Tiltfile (`orchestration.source: "tiltfile"`) from `flisk up`. Stated, not
 * checked, like MIN_CORE_VERSION.
 */
export const TILTFILE_CORE = "flisk-sh/flisk#2849";
/** Flisk's bring-your-own port range. */
export const BYO_PORT_RANGE = { min: 4000, max: 5999, label: "4000-5999" } as const;

/**
 * Values Flisk copies into generated Compose and Traefik config must match these, or `flisk up` refuses
 * the manifest (flisk `cli/src/utils/service-manifest.ts`, engine `manifest/parser.star`).
 */
export const HEALTH_CHECK_PATH_PATTERN = /^\/[A-Za-z0-9._~/-]*$/;
/**
 * An image reference, which may hold Compose variables `${NAME}`, `${NAME:-default}` and `${NAME-default}` (postgres:${PG_VERSION:-18}-alpine);
 * Compose resolves them from the project .env. Nothing else: no quotes, spaces or newlines that could change generated YAML.
 */
export const IMAGE_PATTERN =
  /^(?:[A-Za-z0-9._/:@-]|\$\{[A-Za-z_][A-Za-z0-9_]*(?::?-[A-Za-z0-9._/:@-]+|:?\?[A-Za-z0-9 !#%&()*+,./:;<=>?@[\]^_|~-]*)?\})+$/;

/** A DNS name for a network alias: letters, digits, '-', '_' and '.'. */
export const NETWORK_ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,252}$/;

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function validateName(
  label: "Resource name" | "Stack name",
  name: string,
): { valid: boolean; error?: string } {
  return KEBAB.test(name)
    ? { valid: true }
    : {
        valid: false,
        error: `${label} "${name}" must use lowercase letters, numbers, and hyphens only`,
      };
}

/** Nearest directory at or above `start` holding `.flisk/project.json`. */
export function findProjectRoot(start: string): string | null {
  let dir = resolve(start);
  while (true) {
    if (existsSync(join(dir, ".flisk", "project.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Nearest directory at or above `start` holding a `.git` repository directory or file (worktree). */
export function findGitRoot(start: string): string | null {
  let dir = resolve(start);
  while (true) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The project root: first .flisk, then .git, falling back to start. */
export function findProjectBoundary(start: string): string {
  return findProjectRoot(start) ?? findGitRoot(start) ?? resolve(start);
}

/** Check if a path is absolute on either POSIX or Windows. */
export function isAnyAbsolute(p: string): boolean {
  if (p.startsWith("/") || p.startsWith("\\")) return true;
  if (/^[a-zA-Z]:[\\/]/.test(p) || /^[a-zA-Z]:$/.test(p)) return true;
  return isNativeAbsolute(p);
}

/** Check if targetPath is strictly contained within projectRoot without escaping. */
export function isPathWithin(projectRoot: string, targetPath: string): boolean {
  const normProject = (
    safeCanonicalPath(projectRoot, projectRoot).canonical ?? resolve(projectRoot)
  ).replace(/\\/g, "/");
  const normTarget = (
    safeCanonicalPath(targetPath, normProject).canonical ?? resolve(targetPath)
  ).replace(/\\/g, "/");

  // Cross-drive check on Windows
  const rootDrive = normProject.match(/^([a-zA-Z]:)/)?.[1]?.toLowerCase();
  const targetDrive = normTarget.match(/^([a-zA-Z]:)/)?.[1]?.toLowerCase();
  if (rootDrive && targetDrive && rootDrive !== targetDrive) {
    return false;
  }

  const rel = relative(normProject, normTarget).split("\\").join("/");
  if (rel === ".." || rel.startsWith("../") || isAnyAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) {
    return false;
  }
  return true;
}

/**
 * Safely resolve symlinks for an existing or not-yet-existing target path within projectRoot.
 * Traverses ancestors to ensure dangling symlinks pointing outside the project are caught.
 */
export function safeCanonicalPath(
  targetPath: string,
  projectRoot: string,
): { canonical?: string; error?: string } {
  try {
    const real = realpathSync(targetPath);
    return { canonical: real.replace(/\\/g, "/") };
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code !== "ENOENT") {
      return { error: `cannot resolve path: ${String(err)}` };
    }
  }

  let current = resolve(targetPath);
  const trailingParts: string[] = [];

  while (current !== dirname(current)) {
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(current);
        const resolvedTarget = isAnyAbsolute(linkTarget)
          ? linkTarget
          : resolve(dirname(current), linkTarget);
        // Follow symlink recursively
        const targetResult = safeCanonicalPath(resolvedTarget, projectRoot);
        if (targetResult.error || !targetResult.canonical) return targetResult;
        const reassembled = resolve(targetResult.canonical, ...trailingParts);
        return safeCanonicalPath(reassembled, projectRoot);
      }
      const real = realpathSync(current);
      const fullPath = resolve(real, ...trailingParts);
      return { canonical: fullPath.replace(/\\/g, "/") };
    } catch (e: unknown) {
      const code = (e as { code?: string })?.code;
      if (code === "ENOENT") {
        trailingParts.unshift(basename(current));
        current = dirname(current);
      } else {
        return { error: `cannot resolve path: ${String(e)}` };
      }
    }
  }

  return { canonical: targetPath.replace(/\\/g, "/") };
}

/**
 * Normalize Compose file permission mode (which may be given as octal string or number in YAML).
 * In YAML 1.2, unquoted `0440` is parsed as decimal 440; if an AST scalar node is available,
 * we inspect its source token to recover the intended octal representation.
 */
export function parseComposeMode(raw: unknown, astNode?: unknown): number | string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (
    astNode &&
    typeof astNode === "object" &&
    "source" in astNode &&
    typeof (astNode as { source?: unknown }).source === "string"
  ) {
    const src = ((astNode as { source: string }).source ?? "").trim();
    if (/^0[0-7]+$/.test(src)) {
      return parseInt(src, 8);
    }
    if (/^0o[0-7]+$/i.test(src)) {
      return parseInt(src.slice(2), 8);
    }
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^0o[0-7]+$/i.test(trimmed)) {
      return parseInt(trimmed.slice(2), 8);
    }
    if (/^0[0-7]+$/.test(trimmed)) {
      return parseInt(trimmed, 8);
    }
    return raw;
  }
  if (typeof raw === "number") {
    return raw;
  }
  return undefined;
}

/**
 * A project name Flisk accepts (flisk#1519): lowercase letters, digits, - and _, starting with a letter or digit.
 * "Lychee" becomes "lychee", "My App" becomes "my-app".
 */
export function projectNameFor(projectRoot: string): string {
  const name = basename(projectRoot)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|-+$/g, "");
  return name || "project";
}

/**
 * The minimal `.flisk/project.json` an import writes when the repo is not a Flisk project yet: the given stacks in
 * Pre-Alpha, no optional infrastructure, and discovery of every `services/<stack>/<name>` folder. A copy of the minimum
 * Flisk accepts today, so it can drift from flisk.
 */
export function defaultProjectConfig(
  projectRoot: string,
  preAlpha: { description: string; enabledStacks: string[] },
): Record<string, unknown> {
  return {
    version: "1.0",
    project: { name: projectNameFor(projectRoot), version: "1.0.0" },
    phases: {
      pre_alpha: { name: "Pre-Alpha", ...preAlpha },
      alpha: { name: "Alpha", description: "", enabledStacks: [] },
      beta: { name: "Beta", description: "", enabledStacks: [] },
      out_of_scope: { name: "Out of Scope", description: "", enabledStacks: [] },
    },
    optional_infra: {
      monitoring: false,
      elk: false,
      debezium: false,
      golden_image: false,
      verdaccio: false,
    },
    discovery: { paths: ["services/*/*"] },
    overrides: {},
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const PHASES = ["pre_alpha", "alpha", "beta", "out_of_scope"] as const;
const OPTIONAL_INFRA = ["monitoring", "elk", "debezium", "golden_image", "verdaccio"] as const;

/**
 * The fields of an existing `.flisk/project.json` that Flisk core would refuse, missing or of the wrong type, as dotted
 * names such as `project.name`. A whole object that is absent is named once (`optional_infra`), not field by field.
 * Empty when `flisk up` can read the file. A copy of core's `normalizeProjectConfig` (flisk
 * `cli/src/generator/template-engine.ts`), so it can drift from flisk.
 */
export function missingProjectFields(config: Record<string, unknown>): string[] {
  const missing: string[] = [];
  if (typeof config.version !== "string") missing.push("version");

  if (!isObject(config.project)) missing.push("project");
  else
    for (const key of ["name", "version"])
      if (typeof config.project[key] !== "string") missing.push(`project.${key}`);

  // Core also reads the older `stacks` shape, with `services` in place of `enabledStacks`.
  const phaseGaps = (value: unknown, label: string, field: string): string[] => {
    if (!isObject(value)) return [label];
    return PHASES.filter((phase) => {
      const entry = value[phase];
      return !isObject(entry) || !Array.isArray(entry[field]);
    }).map((phase) => `${label}.${phase}.${field}`);
  };
  const phases = phaseGaps(config.phases, "phases", "enabledStacks");
  if (phases.length && phaseGaps(config.stacks, "stacks", "services").length)
    missing.push(...phases);

  if (!isObject(config.optional_infra)) missing.push("optional_infra");
  else {
    const infra = config.optional_infra;
    for (const key of OPTIONAL_INFRA)
      if (typeof infra[key] !== "boolean") missing.push(`optional_infra.${key}`);
  }

  if (!isObject(config.discovery)) missing.push("discovery");
  else if (!Array.isArray(config.discovery.paths)) missing.push("discovery.paths");

  if (
    config.capabilities !== undefined &&
    !(
      isObject(config.capabilities) &&
      Object.values(config.capabilities).every((flag) => typeof flag === "boolean")
    )
  )
    missing.push("capabilities");
  return missing;
}
