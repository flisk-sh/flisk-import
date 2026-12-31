import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(new URL("../../.github/workflows/publish-npm.yml", import.meta.url), "utf8"),
);

describe("a version bump releases itself", () => {
  it("runs when package.json changes on main", () => {
    expect(workflow.on.push.branches).toEqual(["main"]);
    expect(workflow.on.push.paths).toContain("package.json");
  });

  it("publishes only a planned version, behind the release gate", () => {
    expect(workflow.jobs["release-gate"].if).toBe("needs.release-plan.outputs.publish == 'true'");
    expect(workflow.jobs.publish.needs).toEqual(["release-plan", "release-gate"]);
  });

  it("records the GitHub release only after the publish", () => {
    expect(workflow.jobs["release-record"].needs).toContain("publish");
  });
});
