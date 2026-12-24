// Worktree provisioning and carry-home git scripts on real git repos: local-only bundle prerequisites, stale
// remote-tracking ref regression (review F7), and carry-home fast-forward/diverged/stash/checked-out safety (review F8).
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  carryInScript,
  carryOutScript,
  DEEPEN_SCRIPT,
  parseBundleAnswer,
  parseCarryOut,
  parseShallowSeed,
  parseTips,
  worktreeBundleScript,
  worktreeCloneScript,
  worktreeFinishScript,
  worktreeShallowScript,
  worktreeShallowSeedScript,
} from "../src/workspace/worktreeScripts.ts";

let dir: string;
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_NOSYSTEM: "1",
};

// The Container's `sh` is dash: bash would accept arrays that fail there.
const sh = (cwd: string, script: string) => {
  const result = spawnSync("dash", ["-c", script], { cwd, encoding: "utf8", env });
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
};
const git = (cwd: string, args: string) => {
  const result = sh(cwd, `git ${args}`);
  if (result.code !== 0) throw new Error(`git ${args}: ${result.stderr}`);
  return result.stdout.trim();
};
const commit = (repo: string, file: string, text: string) => {
  fs.writeFileSync(path.join(repo, file), text);
  git(repo, `add ${file}`);
  git(repo, `commit -qm ${file}`);
  return git(repo, "rev-parse HEAD");
};

const provision = (project: string, url: string | null, ref: string) => {
  const worktree = path.join(dir, "worktree-repo");
  const cloned = sh(dir, worktreeCloneScript({ repo: worktree, url, helper: "", name: "t3flare", email: "t3flare@x" }));
  expect(cloned.code, cloned.stderr).toBe(0);
  const tips = parseTips(cloned.stdout);
  const bundlePath = path.join(dir, "project-tmp", "wt.bundle");
  const bundled = sh(project, worktreeBundleScript({ ref, tips, bundle: bundlePath }));
  expect(bundled.code, bundled.stderr).toBe(0);
  const answer = parseBundleAnswer(bundled.stdout);
  const seed = path.join(dir, "worktree-seed.bundle");
  if (answer.bundled) fs.copyFileSync(bundlePath, seed);
  const finished = sh(
    worktree,
    worktreeFinishScript({ bundle: answer.bundled ? seed : null, ref, commit: answer.commit!, config: answer.config }),
  );
  return { worktree, answer, finished };
};

const remoteAndProject = () => {
  const seed = path.join(dir, "seed");
  fs.mkdirSync(seed);
  git(seed, "init -q -b main");
  commit(seed, "a", "a");
  const remote = path.join(dir, "remote.git");
  git(dir, `clone -q --bare ${seed} ${remote}`);
  const project = path.join(dir, "project");
  git(dir, `clone -q ${remote} ${project}`);
  return { remote, project };
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-wt-provision-")));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("worktree provisioning & carry-home scripts", { timeout: 30_000 }, () => {
  it("bundles only local-only commits missing from the clone and cleans up temporary refs", () => {
    const { remote, project } = remoteAndProject();
    git(project, "checkout -q -b local");
    commit(project, "b", "b");
    const head = commit(project, "c", "c");
    const { worktree, answer, finished } = provision(project, remote, "local");
    expect(answer.bundled).toBe(true);
    const header = fs.readFileSync(path.join(dir, "project-tmp", "wt.bundle"), "latin1").split("\n\n")[0]!;
    expect(header.split("\n").filter((line) => line.startsWith("-"))).toEqual([
      `-${git(project, "rev-parse origin/main")} a`,
    ]);
    expect(finished.code, finished.stderr).toBe(0);
    expect(git(worktree, "rev-parse HEAD")).toBe(head);
    expect(git(worktree, "for-each-ref refs/t3flare")).toBe("");
  });

  it("does not trust stale remote-tracking refs after remote history rewrite (review F7)", () => {
    const { remote, project } = remoteAndProject();
    git(project, "checkout -q -b local");
    const head = commit(project, "b", "b");
    const other = path.join(dir, "other");
    git(dir, `clone -q ${remote} ${other}`);
    git(other, "commit -q --amend -m rewritten");
    git(other, "push -q --force origin main");
    const { worktree, answer, finished } = provision(project, `file://${remote}`, "local");
    expect(answer.bundled).toBe(true);
    expect(finished.code, finished.stderr).toBe(0);
    expect(git(worktree, "rev-parse HEAD")).toBe(head);
  });

  it("carries work home safely: fast-forwards, creates new branches, sidelines diverged/stash/checked-out refs, and flags dirty state", () => {
    const { remote, project } = remoteAndProject();
    git(project, "branch --track feature origin/main");
    git(project, "branch other origin/main");
    git(project, "branch checked origin/main");
    const { worktree } = provision(project, remote, "feature");

    const feature = commit(worktree, "f", "f");
    git(worktree, "checkout -q -b only-here");
    const onlyHere = commit(worktree, "o", "o");
    git(worktree, "checkout -q -b other origin/main");
    const other = commit(worktree, "w", "w");
    git(worktree, "checkout -q -b checked origin/main");
    const checked = commit(worktree, "c", "c");
    git(project, "checkout -q other");
    commit(project, "p", "p");
    git(project, "checkout -q checked");
    fs.writeFileSync(path.join(worktree, "c"), "stashed");
    git(worktree, "stash -q");
    fs.writeFileSync(path.join(worktree, "untracked.txt"), "x");

    const tips = git(project, "for-each-ref --format='%(objectname)'").split("\n");
    const bundle = path.join(dir, "carry.bundle");
    const out = sh(worktree, carryOutScript({ projectTips: tips, bundle }));
    expect(out.code, out.stderr).toBe(0);
    const answer = parseCarryOut(out.stdout);
    expect(answer.dirty).toBe(true);
    const home = sh(project, carryInScript({ bundle, dir: "feat-0123", carried: answer.carried }));
    expect(home.code, home.stderr).toBe(0);
    expect(home.stdout.trim().split("\n").toSorted()).toEqual([
      "CREATED refs/heads/only-here",
      "FASTFORWARD refs/heads/feature",
      "KEPT refs/heads/checked refs/t3flare/worktrees/feat-0123/heads/checked",
      "KEPT refs/heads/other refs/t3flare/worktrees/feat-0123/heads/other",
      "KEPT refs/stash refs/t3flare/worktrees/feat-0123/stash",
    ]);
    expect(git(project, "rev-parse feature")).toBe(feature);
    expect(git(project, "rev-parse only-here")).toBe(onlyHere);
    expect(git(project, "rev-parse refs/t3flare/worktrees/feat-0123/heads/other")).toBe(other);
    expect(git(project, "rev-parse refs/t3flare/worktrees/feat-0123/heads/checked")).toBe(checked);
    expect(git(project, "rev-parse checked")).not.toBe(checked);
    expect(git(project, "for-each-ref refs/t3flare/carry")).toBe("");
  });

  it("bundles detached commit SHAs, extraRefs, and carryBranches without leaving temporary refs or checking out when noCheckout is set", () => {
    const { remote, project } = remoteAndProject();
    const unpushed = commit(project, "b", "b");
    const extra = commit(project, "snap", "snapshot");
    git(project, `update-ref refs/t3code/handoff/h1/snapshot ${extra}`);
    git(project, `reset --hard ${unpushed}`);
    git(project, "checkout -q -b t3code/moved/1-sub");
    const subCommit = commit(project, "sub", "subagent");
    git(project, `checkout -q main`);

    const worktree = path.join(dir, "worktree-detached");
    const cloned = sh(
      dir,
      worktreeCloneScript({ repo: worktree, url: remote, helper: "", name: "t3flare", email: "t3flare@x" }),
    );
    expect(cloned.code, cloned.stderr).toBe(0);
    const tips = parseTips(cloned.stdout);

    const bundlePath = path.join(dir, "project-tmp", "wt-detached.bundle");
    const bundled = sh(
      project,
      worktreeBundleScript({
        ref: unpushed,
        tips,
        bundle: bundlePath,
        extraRefs: ["refs/t3code/handoff/h1/snapshot", "refs/heads/t3code/moved/1-sub", "refs/heads/$(evil)"],
      }),
    );
    expect(bundled.code, bundled.stderr).toBe(0);
    const answer = parseBundleAnswer(bundled.stdout);
    expect(answer.commit).toBe(unpushed);
    expect(answer.bundled).toBe(true);
    expect(git(project, "for-each-ref refs/t3flare")).toBe("");

    const seed = path.join(dir, "worktree-detached-seed.bundle");
    fs.copyFileSync(bundlePath, seed);
    const finished = sh(
      worktree,
      worktreeFinishScript({
        bundle: seed,
        ref: unpushed,
        commit: answer.commit!,
        config: answer.config,
        detach: true,
        noCheckout: true,
        carryBranches: [
          { branch: "t3code/moved/1-sub", commit: subCommit },
          { branch: "$(evil)", commit: subCommit },
        ],
      }),
    );
    expect(finished.code, finished.stderr).toBe(0);
    expect(git(worktree, "rev-parse HEAD")).toBe(unpushed);
    expect(sh(worktree, "git symbolic-ref --quiet HEAD").code).not.toBe(0);
    expect(git(worktree, `cat-file -t ${extra}`)).toBe("commit");
    expect(git(worktree, "rev-parse refs/heads/t3code/moved/1-sub")).toBe(subCommit);
    expect(fs.existsSync(path.join(worktree, "a"))).toBe(false);
    expect(git(worktree, "for-each-ref refs/t3flare")).toBe("");
  });
});

describe("shallow worktrees", { timeout: 30_000 }, () => {
  const shallow = (project: string, remote: string, ref: string) => {
    const bundle = path.join(dir, "project-tmp", "shallow.bundle");
    const seeded = sh(project, worktreeShallowSeedScript({ ref, bundle }));
    expect(seeded.code, seeded.stderr).toBe(0);
    const { base, defaultBranch, upstream, ...answer } = parseShallowSeed(seeded.stdout);
    if (base === null) return { answer, base, worktree: null };
    const worktree = path.join(dir, "shallow-repo");
    const source = { url: `file://${remote}`, base, defaultBranch, upstream };
    const script = [
      worktreeShallowScript({ repo: worktree, source, ref, helper: "", name: "t3flare", email: "t3flare@x" }),
      worktreeFinishScript({
        bundle: answer.bundled ? bundle : null,
        ref,
        commit: answer.commit!,
        config: answer.config,
      }),
    ].join("\n");
    const made = sh(dir, script);
    expect(made.code, made.stderr).toBe(0);
    return { answer, base, worktree };
  };
  const history = (remote: string) => {
    const other = path.join(dir, "history");
    git(dir, `clone -q ${remote} ${other}`);
    for (const text of ["1", "2", "3"]) commit(other, "h", text);
    git(other, "tag v1");
    git(other, "push -q origin main v1");
  };

  it("fetches one commit, then the whole history, without moving a branch", () => {
    const { remote, project } = remoteAndProject();
    history(remote);
    git(project, "pull -q");
    git(project, "branch --track feature origin/main");
    const { answer, worktree } = shallow(project, remote, "feature");
    expect(answer.bundled).toBe(false);
    expect(git(worktree!, "rev-list --count HEAD")).toBe("1");
    expect(git(worktree!, "status --porcelain")).toBe("");
    expect(git(worktree!, "rev-parse --abbrev-ref feature@{upstream}")).toBe("origin/main");
    expect(git(worktree!, "rev-parse main origin/HEAD").split("\n")).toEqual([answer.commit, answer.commit]);

    const local = commit(worktree!, "w", "w");
    const refs = git(worktree!, "for-each-ref refs/heads refs/remotes");
    const deepened = sh(worktree!, DEEPEN_SCRIPT);
    expect(deepened.code, deepened.stderr).toBe(0);
    expect(git(worktree!, "rev-parse HEAD")).toBe(local);
    expect(git(worktree!, "rev-list --count HEAD")).toBe("5");
    expect(git(worktree!, "rev-parse --is-shallow-repository")).toBe("false");
    expect(git(worktree!, "for-each-ref refs/heads refs/remotes")).toBe(refs);
    expect(git(worktree!, "tag")).toBe("v1");
    expect(sh(worktree!, DEEPEN_SCRIPT).code).toBe(0);
  });

  it("carries unpushed commits, one that brings back a file only the older history holds included", () => {
    const { remote, project } = remoteAndProject();
    history(remote);
    git(project, "pull -q");
    git(project, "checkout -q -b local");
    commit(project, "b", "b");
    const head = commit(project, "h", "1");
    const { answer, base, worktree } = shallow(project, remote, "local");
    expect(answer.bundled).toBe(true);
    expect(base).toBe(git(project, "rev-parse origin/main"));
    expect(git(worktree!, "rev-parse HEAD")).toBe(head);
    expect(fs.readFileSync(path.join(worktree!, "h"), "utf8")).toBe("1");
    expect(git(worktree!, "for-each-ref refs/t3flare")).toBe("");
    expect(git(project, "for-each-ref refs/t3flare")).toBe("");
    git(worktree!, "fsck --connectivity-only");
  });

  it("starts at an older pushed commit the default branch has moved past", () => {
    const { remote, project } = remoteAndProject();
    history(remote);
    git(project, "fetch -q");
    const old = git(project, "rev-parse main");
    const { answer, worktree } = shallow(project, remote, "main");
    expect(answer.commit).toBe(old);
    expect(git(worktree!, "rev-parse HEAD")).toBe(old);
    expect(sh(worktree!, DEEPEN_SCRIPT).code).toBe(0);
    expect(git(worktree!, "merge-base HEAD origin/main")).toBe(old);
  });

  it("asks for a full clone when unpushed work sits on several pushed commits or on none", () => {
    const { remote, project } = remoteAndProject();
    git(project, "checkout -q -b local");
    commit(project, "b", "b");
    history(remote);
    git(project, "fetch -q");
    git(project, "merge -q --no-edit origin/main");
    expect(shallow(project, remote, "local").base).toBeNull();
    git(project, "checkout -q --orphan alone");
    git(project, "commit -q -m alone");
    expect(shallow(project, remote, "alone").base).toBeNull();
  });

  it("carries work home from a worktree still shallow", () => {
    const { remote, project } = remoteAndProject();
    history(remote);
    git(project, "pull -q");
    git(project, "branch feature origin/main~1");
    const { worktree } = shallow(project, remote, "feature");
    const work = commit(worktree!, "f", "f");
    const bundle = path.join(dir, "carry.bundle");
    const tips = git(project, "for-each-ref --format='%(objectname)'").split("\n");
    const out = sh(worktree!, carryOutScript({ projectTips: tips, bundle }));
    expect(out.code, out.stderr).toBe(0);
    const { carried, bundled } = parseCarryOut(out.stdout);
    expect(bundled).toBe(true);
    const home = sh(project, carryInScript({ bundle, dir: "feature", carried }));
    expect(home.code, home.stderr).toBe(0);
    expect(git(project, "rev-parse feature")).toBe(work);
  });
});
