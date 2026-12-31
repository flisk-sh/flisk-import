import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildPlan } from "../plan.js";
import { applyWrites, planWrites } from "../write.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Imports one service with `value` as DATABASE_URL and returns its service.json. */
function imported(value: string) {
  const root = join(mkdtempSync(join(tmpdir(), "flisk-import-")), "shop");
  dirs.push(dirname(root));
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "docker-compose.yml"),
    `services:\n  api:\n    image: example/api:1\n    environment:\n      DATABASE_URL: "${value}"\n`,
  );
  applyWrites(planWrites(buildPlan(root), false));
  return JSON.parse(readFileSync(join(root, "services", "shop", "api", "service.json"), "utf8"));
}

describe("a connection URL whose password is a Compose reference", () => {
  it.each([
    "postgres://shop:${DB_PASSWORD}@db:5432/shop",
    "postgres://shop:$DB_PASSWORD@db:5432/shop",
    "redis://:${DB_PASSWORD}@cache:6379",
  ])("keeps %s and requires the password variable", (value) => {
    const manifest = imported(value);
    expect(manifest.env.DATABASE_URL).toBe(value);
    expect(manifest.secrets.required).toEqual(["DB_PASSWORD"]);
  });

  it.each([
    "postgres://shop:hunter22@db/shop",
    "postgres://sk-secret-AbC123:${DB_PASSWORD}@db/shop",
    "postgres://shop:${DB_PASSWORD:-hunter22}@db/shop",
    "postgres://shop:x${DB_PASSWORD}@db/shop",
    "https://ghp_0123456789abcdefghij0123456789abcdef:${DB_PASSWORD}@example.com",
    "postgres://shop:${DB_PASSWORD}@db/shop?api_key=abc123",
    "postgres://shop:${db_password}@db/shop",
  ])("does not commit %s", (value) => {
    const manifest = imported(value);
    expect(manifest.env?.DATABASE_URL).toBeUndefined();
    expect(manifest.secrets.required).toEqual(["DATABASE_URL"]);
  });
});
