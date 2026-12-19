// The review gate (ADR 01022): what the Claude bot may approve, how much effort a
// review spends, what all-checks counts as passing, and the workflow wiring that
// enforces it. The scripts are plain Node ESM, ported from Doc Detective, so they
// load by URL and run for real against fixed GitHub API shapes.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const load = (file: string) => import(pathToFileURL(resolve(file)).href);
const ctx = await load("scripts/review-context.mjs");
const gate = await load("scripts/all-checks.mjs");
const metrics = await load("scripts/review-metrics.mjs");
const adrs = await load("scripts/check-adr-numbers.mjs");

// vitest runs from the repository root.
const read = (file: string) => readFileSync(file, "utf8");
const run = (name: string, conclusion: string | null, extra: Record<string, unknown> = {}) => ({
  name,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  ...extra,
});
const bot = { login: "claude[bot]", type: "Bot" };

// One job of a workflow, as text: from its `  name:` line to the next job's.
function job(file: string, name: string): string {
  const text = read(`.github/workflows/${file}`);
  const start = text.indexOf(`\n  ${name}:\n`);
  expect(start, `${file} has a ${name} job`).toBeGreaterThan(-1);
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[\w-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe("all-checks", () => {
  it("passes only when every other check finished well", () => {
    expect(gate.evaluate([run("a", "success"), run("b", "skipped"), run("c", "neutral")], []).state).toBe("pass");
    expect(gate.evaluate([run("a", "success"), run("b", null)], []).state).toBe("pending");
    for (const bad of ["failure", "cancelled", "timed_out", "action_required"]) {
      expect(gate.evaluate([run("a", "success"), run("b", bad)], []).state, bad).toBe("fail");
    }
    expect(gate.evaluate([run("a", "success")], [{ context: "x", state: "failure" }]).state).toBe("fail");
    expect(gate.evaluate([], []).state, "nothing has reported yet").toBe("pending");
  });

  it("ignores itself and the Claude reviews, and keeps a re-run's newest result", () => {
    const ignored = ["all-checks", "review", "security-review"].map((n) => run(n, "failure"));
    expect(gate.evaluate([run("a", "success"), ...ignored], []).state).toBe("pass");
    const rerun = [
      run("a", "failure", { id: 1, started_at: "2026-01-01" }),
      run("a", "success", { id: 2, started_at: "2026-01-02" }),
    ];
    expect(gate.evaluate(rerun, []).state).toBe("pass");
  });

  it("can't miss a failure behind a shared name or a skipped re-run", () => {
    const first = { id: 1, started_at: "2026-01-01" };
    const later = { id: 2, started_at: "2026-01-02" };
    const twoWorkflows = [run("lint", "failure", { ...first, workflow: 1 }), run("lint", "success", { ...later, workflow: 2 })];
    expect(gate.evaluate(twoWorkflows, []).state).toBe("fail");
    expect(gate.evaluate([run("a", "failure", first), run("a", "skipped", later)], []).state).toBe("fail");
  });
});

describe("review context", () => {
  it("lets the bot approve only a pull request from someone who can push", () => {
    const user = { type: "User" };
    expect(ctx.canApprove({ user }, "admin")).toBe(true);
    expect(ctx.canApprove({ user }, "write")).toBe(true);
    expect(ctx.canApprove({ user }, "read")).toBe(false);
    expect(ctx.canApprove({ user: { type: "Bot" } }, "admin")).toBe(false);
    expect(ctx.canApprove(undefined, "admin")).toBe(false);
    expect(ctx.canApprove({ user }, "admin", "failure"), "the security pass failed").toBe(false);
  });

  it("lists the bot's unresolved Important and Security threads as open", () => {
    const thread = (body: string, isResolved = false) => ({
      isResolved,
      path: "src/a.ts",
      line: 1,
      comments: { nodes: [{ body, author: { login: "claude" } }] },
    });
    const threads = [thread("**Important**: x"), thread("**Security** y"), thread("**Nit** z"), thread("**Important** done", true)];
    expect(ctx.openFindings(threads)).toEqual(["- src/a.ts:1 **Important**: x", "- src/a.ts:1 **Security** y"]);
  });

  it("counts rounds and lists earlier findings", () => {
    const reviews = [
      { user: bot, state: "COMMENTED", commit_id: "one", body: "1 Important" },
      { user: bot, state: "DISMISSED", commit_id: "two", body: "1 Important, approved" },
      { user: bot, state: "COMMENTED", commit_id: "two", body: "" },
      { user: bot, state: "COMMENTED", commit_id: "three", body: "No security findings" },
      { user: { login: "someone" }, state: "APPROVED", commit_id: "four" },
    ];
    expect(ctx.reviewRound(reviews, bot.login)).toEqual({ round: 3, lastSha: "two" });
    // A rejected review doesn't cover its commit, so a re-run starts further back.
    expect(ctx.reviewRound(reviews, bot.login, (sha: string) => sha === "one")).toEqual({ round: 3, lastSha: "one" });
    expect(ctx.reviewRound(reviews, bot.login, () => false)).toEqual({ round: 3, lastSha: "" });
    const found = ctx.priorFindings([{ user: bot, path: "src/a.ts", line: 3, body: "**Nit** x\nmore" }], bot.login, reviews);
    expect(found).toMatch(/src\/a\.ts:3 \*\*Nit\*\* x/);
    expect(found).toMatch(/1 Important, approved/);
  });

  it("reviews the library deeply, prose lightly, and the rest at standard effort", () => {
    expect(ctx.reviewEffort(["src/judge/consensus.ts", "README.md"])).toBe("deep");
    expect(ctx.reviewEffort(["README.md", "docs/src/content/docs/index.mdx"])).toBe("light");
    expect(ctx.reviewEffort(["test/unit/cache.test.ts", "examples/first-call.mjs"])).toBe("standard");
    expect(ctx.reviewEffort([]), "an unreadable file list isn't skipped").toBe("standard");
  });

  it("gives every path that needs a code owner a deep review, with the stronger model", () => {
    const owned = read(".github/CODEOWNERS").match(/^\/\S+/gm) ?? [];
    expect(owned.length).toBeGreaterThan(3);
    for (const p of owned) {
      const file = p.slice(1).replace(/\*/g, "x").replace(/\/$/, "/x");
      expect(ctx.reviewEffort([file]), file).toBe("deep");
    }
    expect(ctx.REVIEW_MODEL).toBe("claude-opus-5-5");
    expect(read(".github/workflows/claude-pr-review.yml").match(/--model \$\{\{ steps\.ctx\.outputs\.model \}\}/g)).toHaveLength(2);
  });

  it("counts a review as posted only if this run submitted the right kind on the head commit", () => {
    const want = { head: "h1", since: "2026-01-01T10:00:00Z", kind: "review" };
    const posted = (over: Record<string, unknown> = {}) => [
      { user: bot, state: "COMMENTED", commit_id: "h1", submitted_at: "2026-01-01T10:05:00Z", body: "Nothing to fix", ...over },
    ];
    expect(ctx.wasPosted(posted(), want)).toBe(true);
    expect(ctx.wasPosted(posted({ body: "No security findings" }), { ...want, kind: "security" })).toBe(true);
    for (const over of [
      { commit_id: "h0" },
      { submitted_at: "2026-01-01T09:00:00Z" },
      { body: "1 Security finding" },
      { state: "PENDING" },
      { body: "" },
      { user: { login: "me" } },
    ]) {
      expect(ctx.wasPosted(posted(over), want), JSON.stringify(over)).toBe(false);
    }
  });

  it("requires the finders, and the verifiers once there's a finding", () => {
    const use = (name: string, id = "x") => ({
      type: "assistant",
      parent_tool_use_id: null as string | null,
      message: { content: [{ type: "tool_use", id, name }] },
    });
    const agents = (n: number, is_error = false, parent_tool_use_id: string | null = null) =>
      Array.from({ length: n }, (_, i) => [
        { ...use(i % 2 ? "Task" : "Agent", `t${i}`), parent_tool_use_id },
        { type: "user", parent_tool_use_id, message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, is_error }] } },
      ]).flat();
    const finding = use("mcp__github_inline_comment__create_inline_comment");
    expect(ctx.missingAgents([], "standard")).toBe(3);
    expect(ctx.missingAgents(agents(3), "standard")).toBe(0);
    expect(ctx.missingAgents([...agents(3), finding], "standard")).toBe(1);
    expect(ctx.missingAgents(agents(4), "deep")).toBe(0);
    expect(ctx.missingAgents([...agents(4), finding], "deep")).toBe(3);
    expect(ctx.missingAgents([finding], "light")).toBe(0);
    expect(ctx.missingAgents(agents(3, true), "standard"), "a launch that failed ran nothing").toBe(3);
    expect(ctx.missingAgents(agents(3, false, "toolu_1"), "standard"), "nested launches don't count").toBe(3);
    expect(ctx.missingAgents([], ""), "an unknown effort counts as standard").toBe(3);
  });
});

describe("review metrics", () => {
  it("count rounds to approval and the outcome on each finding", () => {
    const review = (state: string) => ({ user: bot, state });
    expect(metrics.roundsToApproval([review("COMMENTED"), review("APPROVED"), review("APPROVED")])).toBe(2);
    expect(metrics.roundsToApproval([review("COMMENTED"), review("DISMISSED"), review("COMMENTED"), review("APPROVED")])).toBe(2);
    const { counts, wrong } = metrics.outcomeTally([
      { id: 1, user: bot, body: "**Important** a" },
      { id: 2, in_reply_to_id: 1, user: { login: "me" }, body: "outcome: wrong, it's handled" },
      { id: 3, user: bot, body: "**Nit** b" },
    ]);
    expect(counts.wrong).toBe(1);
    expect(counts.untagged).toBe(1);
    expect(wrong).toEqual(["**Important** a"]);
  });
});

describe("ADR numbers", () => {
  it("fail only an added ADR that reuses a number, and name the next free one", () => {
    const base = ["adrs/01000-a.md", "adrs/01001-b.md", "adrs/README.md"];
    expect(adrs.findCollisions(base, [...base, "adrs/01002-c.md"])).toEqual([]);
    const [clash] = adrs.findCollisions([...base, "adrs/01002-theirs.md"], [...base, "adrs/01002-mine.md"], base);
    expect(clash).toMatchObject({ file: "adrs/01002-mine.md", number: "01002", others: ["adrs/01002-theirs.md"], next: "01003" });
    // A renumbering is an add plus a delete, so the old name doesn't collide.
    expect(adrs.findCollisions(base, ["adrs/01000-a.md", "adrs/01002-b.md"])).toEqual([]);
  });
});

describe("the review workflow", () => {
  const review = job("claude-pr-review.yml", "review");
  const security = job("claude-pr-review.yml", "security-review");

  it("can't request changes, and dismisses an approval the context didn't allow", () => {
    expect(review).toMatch(/REVIEW\.md/);
    expect(review).toMatch(/steps\.ctx\.outputs\.approve_allowed/);
    expect(review).not.toMatch(/event\s*=\s*REQUEST_CHANGES/);
    expect(review).toContain("if: always() && (steps.ctx.outputs.approve_allowed != 'true' || steps.agents.outcome != 'success')");
    expect(review).toContain("if: ${{ !cancelled() && steps.claude.outputs.execution_file != '' }}");
    expect(review).toMatch(/review-context\.mjs" agents "\$LOG" "\$EFFORT"/);
    const order = ["id: ctx", "id: claude", "id: agents", "id: approval-guard"].map((id) => review.indexOf(id));
    expect(order.every((at) => at > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(review).toMatch(/checks: read/);
    expect(review).toMatch(/dismissals/);
  });

  it("runs the security pass first, uses the action's own tool names, and fails if nothing was posted", () => {
    // The action starts its own github MCP server. Calls to a newer release's
    // names are refused, and its pending-review tools fail from the bot's second
    // review on a PR.
    const tools = /^mcp__github(__get_(pull_request(_diff|_review_comments)?|issue)|__create_and_submit_pull_request_review|_inline_comment__create_inline_comment)$/;
    expect(review).toMatch(/needs: security-review/);
    for (const [name, text] of [["review", review], ["security-review", security]] as const) {
      const allowed = text.match(/--allowedTools "([^"]+)"/)?.[1] ?? "";
      expect(allowed, name).not.toBe("");
      for (const tool of text.match(/mcp__github\w+/g) ?? []) {
        expect(tool, name).toMatch(tools);
        expect(allowed.split(","), `${name}: ${tool}`).toContain(tool);
      }
      expect(text, name).toContain("name: Fail if no review was posted");
      expect(text, name).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    }
  });
});

describe("CODEOWNERS", () => {
  it("covers the gate, has no catch-all, and names only paths that exist", () => {
    const paths = read(".github/CODEOWNERS")
      .split("\n")
      .filter((l) => l.trim() && !l.startsWith("#"))
      .map((l) => l.split(/\s+/)[0] ?? "");
    for (const p of ["/.github/workflows/", "/.github/CODEOWNERS", "/scripts/review-context.mjs", "/scripts/all-checks.mjs"]) {
      expect(paths).toContain(p);
    }
    expect(paths).not.toContain("*");
    for (const p of paths.filter((p) => !p.includes("*"))) expect(existsSync(`.${p}`), p).toBe(true);
  });
});
