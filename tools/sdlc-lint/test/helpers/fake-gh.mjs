import { mkdtempSync, realpathSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

const PROTECT = `#!/bin/sh
while read old new ref; do
  if [ "$ref" = "refs/heads/main" ] && [ "$FAKE_GH_MERGE" != "1" ]; then
    echo "main is protected: changes must go through a pull request" >&2
    exit 1
  fi
done
`;

export function protectMain(bareRepo) {
  const hook = join(bareRepo, "hooks", "pre-receive");
  writeFileSync(hook, PROTECT);
  chmodSync(hook, 0o755);
}

function git(cwd, args, extraEnv = {}) {
  const r = spawnSync("git", args, { cwd, env: { ...process.env, ...extraEnv }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`fake gh: git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

export function fakeGh() {
  const prs = [];
  const policy = { autoAllowed: true, directAllowed: true, methods: ["merge", "squash", "rebase"] };
  const calls = [];

  const repoOf = (cwd) => real(git(cwd, ["config", "--get", "remote.origin.url"]));
  const find = (repo, ref) => {
    const mine = prs.filter((p) => p.repo === repo);
    if (/^\d+$/.test(String(ref))) return mine.find((p) => p.number === Number(ref));
    return mine.filter((p) => p.head === ref).at(-1);
  };
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  const no = (stderr) => ({ status: 1, stdout: "", stderr });

  const headOf = (pr) => {
    const r = spawnSync("git", ["--git-dir", pr.repo, "rev-parse", "-q", "--verify", `refs/heads/${pr.head}`], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  };

  function merge(pr) {
    pr.headOid = headOf(pr);
    const work = mkdtempSync(join(tmpdir(), "fake-gh-"));
    try {
      git(work, ["clone", "-q", "--no-recurse-submodules", pr.repo, "w"]);
      const w = join(work, "w");
      git(w, ["checkout", "-q", "-B", pr.base, `origin/${pr.base}`]);
      if (pr.method === "squash") {
        git(w, ["merge", "--squash", `origin/${pr.head}`]);
        git(w, ["commit", "-m", `${pr.title} (#${pr.number})`]);
      } else {
        git(w, ["merge", "--no-ff", "-m", `Merge pull request #${pr.number} from ${pr.head}`, `origin/${pr.head}`]);
      }
      git(w, ["push", "-q", "origin", `HEAD:refs/heads/${pr.base}`], { FAKE_GH_MERGE: "1" });
      pr.mergeCommit = git(w, ["rev-parse", "HEAD"]);
      if (pr.deleteBranch) git(w, ["push", "-q", "origin", `:refs/heads/${pr.head}`]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    pr.state = "MERGED";
    pr.auto = false;
  }

  function exec(cmd, args, { cwd } = {}) {
    if (cmd !== "gh" || args[0] !== "pr") return { status: 127, error: Object.assign(new Error("not gh"), { code: "ENOENT" }) };
    const repo = repoOf(cwd);
    const [, verb, ref] = args;
    calls.push({ repo, args });
    const flag = (name) => {
      const i = args.indexOf(name);
      return i < 0 ? undefined : args[i + 1];
    };
    if (verb === "view") {
      const pr = find(repo, ref);
      if (!pr) return no(`no pull requests found for branch "${ref}"`);
      return ok(JSON.stringify({
        number: pr.number, state: pr.state, url: pr.url, headRefName: pr.head, baseRefName: pr.base,
        headRefOid: pr.headOid ?? headOf(pr), isCrossRepository: pr.cross === true,
        mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null, autoMergeRequest: pr.auto ? {} : null,
        mergeable: pr.mergeable ?? "MERGEABLE", reviewDecision: "", statusCheckRollup: [],
      }));
    }
    if (verb === "list") {
      const head = flag("--head");
      const base = flag("--base");
      const rows = prs.filter((p) => p.repo === repo && p.head === head && p.base === base);
      return ok(JSON.stringify(rows.map((p) => ({ number: p.number, state: p.state, isCrossRepository: p.cross === true }))));
    }
    if (verb === "create") {
      const pr = open({ repo, base: flag("--base"), head: flag("--head"), title: flag("--title") });
      return ok(`${pr.url}\n`);
    }
    const pr = find(repo, ref);
    if (!pr) return no(`no pull request ${ref}`);
    if (verb === "close") {
      pr.state = "CLOSED";
      pr.auto = false;
      return ok();
    }
    if (verb === "merge") {
      if (args.includes("--disable-auto")) {
        pr.auto = false;
        return ok();
      }
      if (pr.state !== "OPEN") return no(`pull request #${pr.number} is not open`);
      pr.method = ["merge", "squash", "rebase"].find((m) => args.includes(`--${m}`)) ?? "merge";
      pr.deleteBranch = args.includes("--delete-branch");
      if (!policy.methods.includes(pr.method)) return no(`GraphQL: ${pr.method} merges are not allowed on this repository`);
      if (args.includes("--auto")) {
        if (!policy.autoAllowed) return no("GraphQL: Auto merge is not allowed for this repository");
        pr.auto = true;
        return ok();
      }
      if (!policy.directAllowed) return no("GraphQL: base branch policy prohibits the merge");
      merge(pr);
      return ok();
    }
    return no(`fake gh does not know pr ${verb}`);
  }

  function open({ repo, base = "main", head, title = head }) {
    const number = prs.length + 1;
    const pr = { number, repo: real(repo), base, head, title, state: "OPEN", url: `https://example.test/${repo.split("/").pop()}/pull/${number}`, auto: false, mergeCommit: null };
    prs.push(pr);
    return pr;
  }

  const complete = (number) => {
    const pr = prs.find((p) => p.number === number);
    if (!pr?.auto) throw new Error(`fake gh: PR #${number} has no auto-merge to complete`);
    merge(pr);
  };

  return { exec, open, complete, prs, policy, calls, byHead: (head) => prs.filter((p) => p.head === head) };
}
