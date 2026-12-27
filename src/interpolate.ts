import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

/**
 * Compose interpolation, for the service.json fields that take a plain value only. Compose fills `${NAME:-default}` in
 * from the shell and the `.env` beside the Compose file; the importer reads that `.env` and the defaults, never the shell,
 * so two people who import the same checkout get the same files.
 */
export type ComposeVars = Readonly<Record<string, string>>;

/** The variables of the `.env` beside a Compose file; none when there is no such file or it cannot be read. */
export function readComposeVars(envPath: string): ComposeVars {
  if (!existsSync(envPath)) return {};
  try {
    return parseEnv(readFileSync(envPath, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

/** One piece of a Compose template: literal text, or a variable with its operator and the word after it. */
export type TemplatePart =
  { literal: string } | { raw: string; name: string; op: string; word: string };

/** Index of the `}` that closes the `${` at `start`, nested expressions included; -1 when it is never closed. */
function closingBrace(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text.startsWith("${", i)) {
      depth++;
      i++;
    } else if (text[i] === "}" && --depth === 0) return i;
  }
  return -1;
}

/** A Compose template in parts; undefined when it holds a `$` that starts no valid expression. */
export function templateParts(text: string): TemplatePart[] | undefined {
  const parts: TemplatePart[] = [];
  let literal = "";
  const flush = () => {
    if (literal) parts.push({ literal });
    literal = "";
  };
  for (let i = 0; i < text.length; ) {
    if (text[i] !== "$") {
      literal += text[i++];
      continue;
    }
    if (text[i + 1] === "$") {
      literal += "$";
      i += 2;
      continue;
    }
    if (text[i + 1] !== "{") {
      const name = NAME.exec(text.slice(i + 1))?.[0];
      if (!name) return undefined;
      flush();
      parts.push({ raw: `$${name}`, name, op: "", word: "" });
      i += 1 + name.length;
      continue;
    }
    const end = closingBrace(text, i);
    if (end < 0) return undefined;
    const body = text.slice(i + 2, end);
    const name = NAME.exec(body)?.[0];
    const match = name === undefined ? null : /^(:?[-+?])?([\s\S]*)$/.exec(body.slice(name.length));
    if (!name || !match || (match[1] === undefined && match[2] !== "")) return undefined;
    flush();
    parts.push({ raw: text.slice(i, end + 1), name, op: match[1] ?? "", word: match[2] ?? "" });
    i = end + 1;
  }
  flush();
  return parts;
}

/** What Compose would make of `text` with `vars` as its environment; undefined when a variable has neither a value nor a default. */
export function interpolate(text: string, vars: ComposeVars): string | undefined {
  const parts = templateParts(text);
  if (!parts) return undefined;
  let out = "";
  for (const part of parts) {
    if ("literal" in part) {
      out += part.literal;
      continue;
    }
    const value = Object.hasOwn(vars, part.name) ? vars[part.name] : undefined;
    const isSet = part.op.startsWith(":") ? Boolean(value) : value !== undefined;
    let piece: string | undefined;
    if (part.op.endsWith("+")) piece = isSet ? interpolate(part.word, vars) : "";
    else if (isSet) piece = value;
    else if (part.op.endsWith("-")) piece = interpolate(part.word, vars);
    if (piece === undefined) return undefined;
    out += piece;
  }
  return out;
}

/** The variable names a template reads, nested ones included. */
export function variableNames(text: string): string[] {
  const names = (templateParts(text) ?? []).flatMap((part) =>
    "literal" in part ? [] : [part.name, ...variableNames(part.word)],
  );
  return [...new Set(names)];
}

/**
 * An image reference in the forms Flisk accepts (`${NAME}`, `${NAME:-default}`, `${NAME-default}` with a plain default).
 * `$TAG` becomes `${TAG}`, a default that reads another variable is filled in, and `${NAME:+text}` is settled now.
 */
export function plainImage(image: string, vars: ComposeVars): string {
  const parts = templateParts(image);
  if (!parts) return image;
  return parts
    .map((part) => {
      if ("literal" in part) return part.literal;
      if (part.op.endsWith("+")) return interpolate(part.raw, vars) ?? part.raw;
      if (part.op.endsWith("?")) return part.raw;
      if (!part.op) return `\${${part.name}}`;
      if (part.word === "") return `\${${part.name}}`;
      if (!part.word.includes("$")) return part.raw;
      const word = interpolate(part.word, vars);
      if (word !== undefined)
        return word ? `\${${part.name}${part.op}${word}}` : `\${${part.name}}`;
      // The default itself needs a variable nobody set yet: read that one, unless the .env already settles the outer one.
      return vars[part.name] || plainImage(part.word, vars);
    })
    .join("");
}

/** Splits at `:` outside `${...}`, so `${DIR:-./data}:/data:ro` gives three parts. */
export function splitColons(text: string): string[] {
  const out = [""];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith("${", i)) depth++;
    else if (text[i] === "}" && depth > 0) depth--;
    if (text[i] === ":" && depth === 0) out.push("");
    else out[out.length - 1] += text[i];
  }
  return out;
}
