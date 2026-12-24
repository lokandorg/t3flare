// The scripts that make a worktree Workspace (step 2b, plan section 3.2), kept pure so Node tests run them on real git:
// a clone without checkout in the worktree's Container (its tips answered), a bundle of what that clone lacks in the
// project's Container, and the checkout in the worktree's. Paths are parameters (the DO passes `/workspace/repo`).
import { isFullRefName } from "@t3flare/workspace-client";

import { shellWord } from "./checkpointScripts.ts";

const isObjectId = (value: string) => /^[0-9a-f]{40,64}$/.test(value);

/** In the worktree's Container: a fresh repo (clone without checkout, or `git init` with no remote); prints `TIPS` then its tips. */
export const worktreeCloneScript = (input: {
  readonly repo: string;
  readonly url: string | null;
  readonly helper: string;
  readonly name: string;
  readonly email: string;
}): string =>
  [
    "set -eu",
    // Provisioning starts from nothing: a failed earlier attempt left at most a partial clone.
    `rm -rf ${shellWord(input.repo)}`,
    input.url === null
      ? `git init -q ${shellWord(input.repo)}`
      : `git -c credential.helper= -c ${shellWord(`credential.helper=${input.helper}`)} clone --no-checkout --quiet -- ${shellWord(input.url)} ${shellWord(input.repo)}`,
    `cd ${shellWord(input.repo)}`,
    `git config credential.helper ${shellWord(input.helper)}`,
    `git config user.name ${shellWord(input.name)}`,
    `git config user.email ${shellWord(input.email)}`,
    "echo TIPS",
    "git for-each-ref --format='%(objectname)' | sort -u",
  ].join("\n");

export const parseTips = (stdout: string): ReadonlyArray<string> =>
  stdout
    .slice(stdout.indexOf("TIPS") + 4)
    .split("\n")
    .map((line) => line.trim())
    .filter(isObjectId);

/**
 * In the project's Container: `ref`'s commit, and a bundle of what the new clone lacks: `ref` without the clone's
 * actual tips that this repo has (review F7: not `--not --remotes`, which trusts stale remote-tracking refs), else the
 * whole of `ref`. No bundle when one of the clone's tips already reaches the commit. Prints `COMMIT`, `BUNDLE` and
 * `ref`'s `branch.<ref>.*` config as `CONFIG` lines.
 */
export const worktreeBundleScript = (input: {
  readonly ref: string;
  readonly tips: ReadonlyArray<string>;
  readonly bundle: string;
  readonly extraRefs?: ReadonlyArray<string>;
}): string => {
  const bundle = shellWord(input.bundle);
  const extras = (input.extraRefs ?? []).filter(isFullRefName);
  return [
    "set -u",
    'tmp_ref=""',
    'cleanup() { [ -n "$tmp_ref" ] && git update-ref -d "$tmp_ref" 2>/dev/null || true; }',
    "trap cleanup EXIT",
    "trap 'cleanup; exit 130' INT",
    "trap 'cleanup; exit 143' TERM",
    `ref=${shellWord(input.ref)}`,
    `commit=$(git rev-parse --verify --quiet "$ref^{commit}") || { echo "fatal: invalid reference: $ref" >&2; exit 128; }`,
    `mkdir -p "$(dirname ${bundle})" && rm -f ${bundle}`,
    `tips=${shellWord(input.tips.filter(isObjectId).join(" "))}`,
    'exclude=""',
    // One git process for every tip: a remote with hundreds of branches made one per tip cost many seconds.
    `for tip in $(printf '%s^{commit}\\n' $tips | git cat-file --batch-check='%(objectname) %(objecttype)' | sed -n 's/ commit$//p'); do exclude="$exclude ^$tip"; done`,
    `is_branch=0; git show-ref --verify --quiet "refs/heads/$ref" && is_branch=1`,
    `lacking=$(git rev-list --max-count=1 "$commit" $exclude) || lacking=$commit`,
    `have=0; [ -z "$lacking" ] && have=1`,
    'refs=""',
    `if [ $have = 0 ]; then`,
    `  if [ $is_branch = 1 ]; then refs="$refs refs/heads/$ref";`,
    `  else tmp_ref="refs/t3flare/wt-seed-$$"; git update-ref "$tmp_ref" "$commit" || exit 128; refs="$refs $tmp_ref"; fi`,
    `fi`,
    ...extras.map(
      (extra) =>
        `git rev-parse --verify --quiet ${shellWord(`${extra}^{commit}`)} >/dev/null && refs="$refs "${shellWord(extra)}`,
    ),
    `if [ -n "$refs" ]; then git bundle create --quiet ${bundle} $refs $exclude 2>/dev/null || git bundle create --quiet ${bundle} $refs >&2 || exit 128; fi`,
    `echo "COMMIT $commit"`,
    `[ -f ${bundle} ] && echo "BUNDLE"`,
    `if [ $is_branch = 1 ]; then git config --get-regexp "^branch\\.$(printf '%s' "$ref" | sed 's/[.[\\*^$]/\\\\&/g')\\." | sed 's/^/CONFIG /'; fi`,
    "exit 0",
  ].join("\n");
};

export const parseBundleAnswer = (
  stdout: string,
): { readonly commit: string | null; readonly bundled: boolean; readonly config: ReadonlyArray<string> } => {
  const lines = stdout.split("\n");
  const commit =
    lines
      .find((line) => line.startsWith("COMMIT "))
      ?.slice(7)
      .trim() ?? null;
  return {
    commit: commit !== null && isObjectId(commit) ? commit : null,
    bundled: lines.includes("BUNDLE"),
    config: lines.filter((line) => line.startsWith("CONFIG ")).map((line) => line.slice(7)),
  };
};

/** What a shallow worktree fetches from the remote: `base`, and the branches it keeps as remote-tracking refs. */
export interface ShallowSource {
  readonly url: string;
  readonly base: string;
  readonly defaultBranch: string | null;
  readonly upstream: string | null;
}

/**
 * In the project's Container, for a shallow worktree: `ref`'s commit, `BASE` (the one pushed commit everything unpushed in
 * `ref` sits on, or the commit itself), and a bundle of what is unpushed. No `BASE` when the unpushed commits sit on
 * several pushed ones: a clone of depth 1 cannot hold them, so the caller makes a full clone.
 */
export const worktreeShallowSeedScript = (input: { readonly ref: string; readonly bundle: string }): string => {
  const bundle = shellWord(input.bundle);
  return [
    "set -u",
    'tmp_ref=""',
    'cleanup() { [ -n "$tmp_ref" ] && git update-ref -d "$tmp_ref" 2>/dev/null || true; }',
    "trap cleanup EXIT",
    "trap 'cleanup; exit 130' INT",
    "trap 'cleanup; exit 143' TERM",
    `ref=${shellWord(input.ref)}`,
    `commit=$(git rev-parse --verify --quiet "$ref^{commit}") || { echo "fatal: invalid reference: $ref" >&2; exit 128; }`,
    `mkdir -p "$(dirname ${bundle})" && rm -f ${bundle}`,
    `is_branch=0; git show-ref --verify --quiet "refs/heads/$ref" && is_branch=1`,
    `unpushed=$(git rev-list --boundary "$commit" --not --remotes=origin) || exit 128`,
    `base=$commit`,
    `if [ -n "$unpushed" ]; then`,
    `  base=$(printf '%s\n' "$unpushed" | sed -n 's/^-//p' | sort -u)`,
    `  [ "$(printf '%s' "$base" | wc -w)" -eq 1 ] && ! printf '%s\n' "$unpushed" | grep -v '^-' | git rev-list --stdin --no-walk --max-parents=0 | grep -q . || base=""`,
    `fi`,
    `echo "COMMIT $commit"`,
    `[ -n "$base" ] || exit 0`,
    `if [ "$base" != "$commit" ]; then`,
    `  if [ $is_branch = 1 ]; then seed="refs/heads/$ref"; else tmp_ref="refs/t3flare/wt-seed-$$"; git update-ref "$tmp_ref" "$commit" || exit 128; seed=$tmp_ref; fi`,
    // A bitmap would leave out whatever the base's history holds, which a clone of depth 1 lacks.
    `  git -c pack.useBitmaps=false bundle create --quiet ${bundle} "$seed" "^$base" >&2 || exit 128`,
    `  echo BUNDLE`,
    `fi`,
    `echo "BASE $base"`,
    `head=$(git symbolic-ref --quiet refs/remotes/origin/HEAD) && echo "DEFAULT \${head#refs/remotes/origin/}"`,
    `if [ $is_branch = 1 ] && [ "$(git config "branch.$ref.remote")" = origin ]; then`,
    `  up=$(git config "branch.$ref.merge"); up=\${up#refs/heads/}`,
    `  [ -n "$up" ] && git show-ref --verify --quiet "refs/remotes/origin/$up" && echo "UPSTREAM $up"`,
    `fi`,
    `if [ $is_branch = 1 ]; then git config --get-regexp "^branch\\.$(printf '%s' "$ref" | sed 's/[.[\\*^$]/\\\\&/g')\\." | sed 's/^/CONFIG /'; fi`,
    "exit 0",
  ].join("\n");
};

export const parseShallowSeed = (
  stdout: string,
): ReturnType<typeof parseBundleAnswer> & {
  readonly base: string | null;
  readonly defaultBranch: string | null;
  readonly upstream: string | null;
} => {
  const lines = stdout.split("\n");
  const value = (name: string) => lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1) ?? null;
  const branch = (name: string | null) => (name !== null && isFullRefName(`refs/heads/${name}`) ? name : null);
  const base = value("BASE");
  return {
    ...parseBundleAnswer(stdout),
    base: base !== null && isObjectId(base) ? base : null,
    defaultBranch: branch(value("DEFAULT")),
    upstream: branch(value("UPSTREAM")),
  };
};

/** In the worktree's Container, before `worktreeFinishScript`: a repo of depth 1 at `base`, as a clone would leave its refs. */
export const worktreeShallowScript = (input: {
  readonly repo: string;
  readonly source: ShallowSource;
  readonly ref: string;
  readonly helper: string;
  readonly name: string;
  readonly email: string;
}): string => {
  const { url, base, defaultBranch, upstream } = input.source;
  if (!isObjectId(base)) throw new Error(`t3flare: not a commit: ${base}`);
  const branches = [...new Set([defaultBranch, upstream].filter((branch) => branch !== null))];
  const refspecs = branches.map((branch) => shellWord(`+refs/heads/${branch}:refs/remotes/origin/${branch}`));
  const main = defaultBranch === null ? null : shellWord(defaultBranch);
  return [
    "set -eu",
    `rm -rf ${shellWord(input.repo)}`,
    `git init -q ${shellWord(input.repo)}`,
    `cd ${shellWord(input.repo)}`,
    `git config credential.helper ${shellWord(input.helper)}`,
    `git config user.name ${shellWord(input.name)}`,
    `git config user.email ${shellWord(input.email)}`,
    `git remote add origin ${shellWord(url)}`,
    `git -c credential.helper= -c ${shellWord(`credential.helper=${input.helper}`)} fetch --quiet --depth=1 --no-tags origin ${[base, ...refspecs].join(" ")}`,
    ...(main === null ? [] : [`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/${main}`]),
    // A clone makes the default branch locally too.
    ...(main === null || defaultBranch === input.ref
      ? []
      : [
          `git update-ref refs/heads/${main} refs/remotes/origin/${main}`,
          `git config branch.${main}.remote origin`,
          `git config branch.${main}.merge refs/heads/${main}`,
        ]),
  ].join("\n");
};

/** In a shallow worktree's Container: the history its first fetch left out. Nothing to do once the repo is complete. */
export const DEEPEN_SCRIPT = [
  `shallow="$(git rev-parse --git-dir)/shallow"`,
  `[ -s "$shallow" ] || exit 0`,
  // The shallow commits themselves, so no branch moves under the agent.
  `git fetch --quiet --unshallow --tags --no-write-fetch-head --no-auto-gc origin $(cat "$shallow")`,
].join("\n");

/** In the worktree's Container: fetch the bundle (when there is one), check `ref` out at `commit`, copy the branch config; prints HEAD. */
export const worktreeFinishScript = (input: {
  readonly bundle: string | null;
  readonly ref: string;
  readonly commit: string;
  readonly config: ReadonlyArray<string>;
  readonly detach?: boolean;
  readonly noCheckout?: boolean;
  readonly carryBranches?: ReadonlyArray<{ readonly branch: string; readonly commit: string }>;
}): string => {
  if (!isObjectId(input.commit)) throw new Error(`t3flare: not a commit: ${input.commit}`);
  const gitPrefix =
    input.noCheckout === true
      ? "git -c core.hooksPath=/dev/null -c hook.reference-transaction.enabled=false -c hook.post-checkout.enabled=false"
      : "git";
  const config =
    input.detach === true
      ? []
      : input.config.flatMap((line) => {
          const at = line.indexOf(" ");
          return at > 0 && line.startsWith("branch.")
            ? [`git config ${shellWord(line.slice(0, at))} ${shellWord(line.slice(at + 1))}`]
            : [];
        });
  const headSetup =
    input.noCheckout === true
      ? input.detach === true
        ? [`${gitPrefix} update-ref --no-deref HEAD ${input.commit}`]
        : [
            `${gitPrefix} update-ref ${shellWord(`refs/heads/${input.ref}`)} ${input.commit}`,
            `${gitPrefix} symbolic-ref HEAD ${shellWord(`refs/heads/${input.ref}`)}`,
          ]
      : input.detach === true
        ? [`git checkout --quiet --detach ${input.commit}`]
        : [`git checkout --quiet -B ${shellWord(input.ref)} ${input.commit}`];
  const carried = (input.carryBranches ?? [])
    .filter(({ branch, commit }) => isFullRefName(`refs/heads/${branch}`) && isObjectId(commit))
    .map(({ branch, commit }) => `${gitPrefix} update-ref ${shellWord(`refs/heads/${branch}`)} ${commit}`);
  return [
    "set -eu",
    ...(input.bundle === null
      ? []
      : [
          `${gitPrefix} fetch --quiet ${shellWord(input.bundle)} '+refs/*:refs/t3flare/seed/*' 2>/dev/null || ${gitPrefix} fetch --quiet ${shellWord(input.bundle)} ${input.commit}`,
          `rm -f ${shellWord(input.bundle)}`,
        ]),
    ...headSetup,
    ...carried,
    `git for-each-ref --format='%(refname)' refs/t3flare/seed | while read -r seed; do ${gitPrefix} update-ref -d "$seed"; done`,
    ...config,
    "git rev-parse HEAD",
  ].join("\n");
};

// ---------------------------------------------------------------------------------------------------------------------
// Removal (step 2b, plan section 3.3; review F8): carrying the worktree's work home to its project before a purge.

/**
 * In the worktree's Container: whether it has uncommitted work (`DIRTY`), and a bundle of every `refs/heads/*` and
 * `refs/stash` the project cannot reach (`CARRY <ref> <sha>` each, then `BUNDLE`), less the project's tips it has.
 */
export const carryOutScript = (input: {
  readonly projectTips: ReadonlyArray<string>;
  readonly bundle: string;
}): string => {
  const bundle = shellWord(input.bundle);
  return [
    "set -u",
    `mkdir -p "$(dirname ${bundle})" && rm -f ${bundle}`,
    // A bundle made from a shallow repo would lack history its project may not have.
    `( ${DEEPEN_SCRIPT} ) >&2 || true`,
    `[ -n "$(git status --porcelain --untracked-files=normal 2>/dev/null | head -c 4096)" ] && echo DIRTY`,
    `tips=${shellWord(input.projectTips.filter(isObjectId).join(" "))}`,
    `have=""; for t in $tips; do git cat-file -e "$t^{commit}" 2>/dev/null && have="$have $t"; done`,
    `refs=""`,
    `for r in $(git for-each-ref --format='%(refname)' refs/heads refs/stash); do`,
    `  reach=0; for t in $have; do git merge-base --is-ancestor "$r" "$t" 2>/dev/null && reach=1 && break; done`,
    `  if [ $reach = 0 ]; then refs="$refs $r"; echo "CARRY $r $(git rev-parse "$r")"; fi`,
    `done`,
    `exclude=""; for t in $have; do exclude="$exclude ^$t"; done`,
    `if [ -n "$refs" ]; then git bundle create --quiet ${bundle} $refs $exclude 2>/dev/null || git bundle create --quiet ${bundle} $refs >&2 || exit 128; echo BUNDLE; fi`,
    "exit 0",
  ].join("\n");
};

export const parseCarryOut = (
  stdout: string,
): {
  readonly dirty: boolean;
  readonly carried: ReadonlyArray<{ readonly ref: string; readonly sha: string }>;
  readonly bundled: boolean;
} => {
  const lines = stdout.split("\n");
  return {
    dirty: lines.includes("DIRTY"),
    carried: lines
      .filter((line) => line.startsWith("CARRY "))
      .map((line) => {
        const [, ref = "", sha = ""] = line.split(" ");
        return { ref, sha };
      })
      .filter((carry) => isObjectId(carry.sha)),
    bundled: lines.includes("BUNDLE"),
  };
};

/**
 * In the project's Container: fetch the carried refs from the bundle and give each a home. A branch the project lacks
 * is created; one it has fast-forwards when that is a fast-forward and it is not the project's checked-out branch;
 * anything else (a diverged branch, the stash) is kept at `refs/t3flare/worktrees/<dir>/…`. Prints one line per ref.
 */
export const carryInScript = (input: {
  readonly bundle: string;
  readonly dir: string;
  readonly carried: ReadonlyArray<{ readonly ref: string; readonly sha: string }>;
}): string => {
  const keep = (rest: string) =>
    shellWord(`refs/t3flare/worktrees/${input.dir.replace(/[^A-Za-z0-9._-]/g, "_")}/${rest}`);
  return [
    "set -eu",
    `git fetch --quiet ${shellWord(input.bundle)} '+refs/*:refs/t3flare/carry/*'`,
    `cur=$(git symbolic-ref --quiet HEAD || true)`,
    ...input.carried
      .filter((carry) => isObjectId(carry.sha))
      .map((carry) => {
        if (!carry.ref.startsWith("refs/heads/"))
          return `git update-ref ${keep(carry.ref.replace(/^refs\//, ""))} ${carry.sha} && echo "KEPT ${carry.ref} ${keep(carry.ref.replace(/^refs\//, "")).slice(1, -1)}"`;
        const ref = shellWord(carry.ref);
        return [
          `if ! git show-ref --verify --quiet ${ref}; then git update-ref ${ref} ${carry.sha} && echo "CREATED ${carry.ref}";`,
          `elif [ ${ref} != "$cur" ] && git merge-base --is-ancestor ${ref} ${carry.sha}; then git update-ref ${ref} ${carry.sha} && echo "FASTFORWARD ${carry.ref}";`,
          `else git update-ref ${keep(carry.ref.replace(/^refs\//, ""))} ${carry.sha} && echo "KEPT ${carry.ref} ${keep(carry.ref.replace(/^refs\//, "")).slice(1, -1)}"; fi`,
        ].join(" ");
      }),
    `git for-each-ref --format='%(refname)' refs/t3flare/carry | while read -r r; do git update-ref -d "$r"; done`,
    `rm -f ${shellWord(input.bundle)}`,
  ].join("\n");
};
