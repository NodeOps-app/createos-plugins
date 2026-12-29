// Code between the folder an agent works in and a sandbox, as git bundles read and written through Pi: nothing is
// pushed, the sandbox needs no login, and no git ever runs here on a repository a sandbox wrote.
//
// `send` puts the last commit and the uncommitted changes there, uncommitted there too, and refuses to overwrite work
// done in the sandbox. `bring` fetches the sandbox's new commits and fast-forwards; when it can't, they stay on a branch.
// In the sandbox, refs/pi/head is the commit last sent and refs/pi/work the files as they were sent.

import { type Context, invalid } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** `script` run by bash on `env` with `args`: its standard output, or its error thrown. */
async function bash(
  env: ExecutionEnv,
  script: string,
  args: readonly string[],
  context: Context,
): Promise<string> {
  let out = "";
  let error = "";
  const ran = await env.exec(
    `bash -c ${[`set -euo pipefail\n${script}`, "createos", ...args].map(quote).join(" ")}`,
    {
      onOutput: (text, _context, { stream }) =>
        stream === "stderr" ? (error += text) : (out += text),
    },
    context,
  );
  if (got(ran).exitCode !== 0)
    throw invalid("args", `createos: ${(error || out).trim().slice(-2000)}`);
  return out.trim();
}

function got<T>(result: { ok: true; value: T } | { ok: false; error: Error }): T {
  if (!result.ok) throw result.error;
  return result.value;
}

/** File `from` on `a` as file `to` on `b`. */
async function copy(
  a: ExecutionEnv,
  from: string,
  b: ExecutionEnv,
  to: string,
  context: Context,
): Promise<void> {
  // shortcut: the whole file in memory; read and write it in pieces once repositories of several GB are sent.
  const bytes = got(await a.readBinaryFile(from, context));
  got(await b.writeFile(to, bytes, context));
}

const PACK = `
given=$1; cd "$1"; cd "$(git rev-parse --show-toplevel)"; name=$2; known=$3; shift 3
main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
here=(); home=(); there=(); for file; do
  file=\${file#"$PWD/"}; file=\${file#"$given/"}
  case $file in
    "~/"*) home+=("\${file#"~/"}") ;;
    /* | ../* | */../* | . | "$given") echo "files: $file is no file inside $PWD: name it from the repository's top (.env), or from your home (~/.npmrc). The repository itself goes without naming it." >&2; exit 1 ;;
    *) # A worktree has no ignored files of its own: the main checkout's then.
      if [ -e "$file" ]; then here+=("$file"); elif [ -e "$main/$file" ]; then there+=("$file"); else echo "files: there is no $file in $PWD" >&2; exit 1; fi ;;
  esac; done
head=$(git rev-parse --verify HEAD); dir=$(mktemp -d)
# The files as they are, as a commit made beside the real index and on no branch.
index=$dir/index; cp -p "$(git rev-parse --git-path index)" "$index" 2>/dev/null || true
export GIT_INDEX_FILE=$index
git add -A
work=$(git -c user.name=pi -c user.email=pi@localhost -c commit.gpgsign=false commit-tree "$(git write-tree)" -p "$head" -m work)
unset GIT_INDEX_FILE; rm -f "$index"
ref=refs/pi-sandbox/$name-$$-$RANDOM; git update-ref "$ref" "$work"; trap 'code=$?; git update-ref -d "$ref"; [ $code = 0 ] || rm -rf "$dir"' EXIT
not=(); [ -n "$known" ] && git cat-file -e "$known^{commit}" 2>/dev/null && not=("^$known")
git bundle create -q "$dir/code" "$ref" "\${not[@]+"\${not[@]}"}"
export COPYFILE_DISABLE=1
[ \${#here[@]} = 0 ] || tar -czf "$dir/here" -- "\${here[@]}"
[ \${#there[@]} = 0 ] || tar -czf "$dir/main" -C "$main" -- "\${there[@]}"
[ \${#home[@]} = 0 ] || tar -czf "$dir/home" -C "$HOME" -- "\${home[@]}"
echo "$dir"; basename "$PWD"; git symbolic-ref -q --short HEAD || echo work; echo "$head"
(git config user.name || echo pi) | head -1; (git config user.email || echo pi@localhost) | head -1
for one in here main home; do [ ! -f "$dir/$one" ] || echo $one; done`;

/**
 * bash: the named files git ignores, as they were sent (`hash<tab>path`): `named list` notes those in the file `list`,
 * `edited` tells whether one is different now, or gone.
 */
export const NAMED = `
named() {
  local at old; at=$(git rev-parse --git-path pi-named); old=$(cat "$at" 2>/dev/null || true)
  { awk -F'\\t' 'NR==FNR { sent[$0]; next } NF > 1 && !($2 in sent)' "$1" - <<<"$old"
    paste <(git hash-object --no-filters --stdin-paths <"$1") "$1"; } >"$at.new"; mv -f "$at.new" "$at"; }
edited() { local at; at=$(git rev-parse --git-path pi-named); [ -e "$at" ] || return 1
  [ "$(cut -f1 "$at")" != "$(cut -f2- "$at" | git hash-object --no-filters --stdin-paths 2>/dev/null)" ]; }
`;

/** bash: `unsaved`, whether a sandbox's copy has work that is neither in its last commit nor what was sent. */
export const UNSAVED = `
files() { # the files as they are, as a tree, the real index untouched; -p: git tells by its time what to look at again
  local index code; index=$(mktemp); cp -p "$(git rev-parse --git-path index)" "$index" 2>/dev/null || rm -f "$index"
  GIT_INDEX_FILE=$index git add -A && GIT_INDEX_FILE=$index git write-tree; code=$?; rm -f "$index"; return $code; }
unsaved() { # what is staged counts too: the files may be back as they were; and so does what can't be told
  local tree staged known one; tree=$(files) || return 0; staged=$(git write-tree) || return 0; known=" "
  for one in HEAD refs/pi/work refs/pi/next; do known+="$(git rev-parse -q --verify "$one^{tree}" || true) "; done
  case $known in *" $tree "*) ;; *) return 0 ;; esac
  case "$known$tree " in *" $staged "*) return 1 ;; *) return 0 ;; esac; }
`;

const UNPACK = `${UNSAVED}${NAMED}
to=$1; dir=$2; branch=$3; head=$4; got=refs/pi/new-$$-$RANDOM; new=
trap 'rm -rf "$dir"; [ -z "$new" ] || git update-ref -d "$new"' EXIT
refuse() { echo "$to in the sandbox has $1, or send to another folder" >&2; exit 1; }
mkdir -p "$to"; cd "$to"
if [ -e .git ] && { git rev-parse -q --verify HEAD || git rev-parse -q --verify refs/pi/next; } >/dev/null; then
  if unsaved; then refuse "uncommitted changes: commit them there and bring them here first"; fi
elif [ -n "$(ls -A | grep -vxF .git || true)" ] || { [ -e .git ] && [ -n "$(git ls-files | head -1)" ]; }; then
  refuse "files of its own: move them away"
fi
[ -e .git ] || git init -q
git config user.name "$5"; git config user.email "$6"
git fetch -q --no-tags --no-write-fetch-head "$dir/code" "+refs/pi-sandbox/*:$got/*"; new=$(git for-each-ref --format='%(refname)' "$got")
# Neither the commit checked out nor the branch about to move may have commits only the sandbox has.
tip=$(git rev-parse -q --verify "refs/heads/$branch" || true)
[ -z "$(git rev-list -n 1 $(git rev-parse -q --verify HEAD || true) $tip --not "$head" --glob='refs/pi/have/*')" ] ||
  refuse "commits you don't have: bring them here first"
# git would replace what it ignores there without a word: a file, one in the way of a folder, or those in a folder.
git diff --name-only --no-renames -z --diff-filter=A "$(files)" "$new" | while IFS= read -r -d '' one; do
  at=$one; while :; do
    if { [ -e "$at" ] || [ -L "$at" ]; } && { [ "$at" = "$one" ] || [ ! -d "$at" ] || [ -L "$at" ]; } &&
      [ -n "$(git --literal-pathspecs ls-files -o -i --exclude-standard -- "$at")" ]; then
      refuse "$at, which git ignores there and has here: move it away"; fi
    case $at in */*) at=\${at%/*} ;; *) break ;; esac; done; done
# shortcut: a file edited there in the moment between this check and the next lines is replaced; lock the folder once
# agents work in the one others send to.
# Known before the files change: a send cut off after this can be done again.
git update-ref refs/pi/next "$new"; git add -A; git read-tree -u --reset "$new"; git update-ref refs/pi/work "$new"
git update-ref "refs/pi/have/$head" "$head"; git update-ref refs/pi/head "$head"
# Only from the commit seen above: one made there meanwhile stays.
git update-ref "refs/heads/$branch" "$head" "$tip"; git symbolic-ref HEAD "refs/heads/$branch"; git reset -q
for one in here main; do if [ -f "$dir/$one" ]; then
  tar -xzf "$dir/$one" --no-same-owner
  tar -tzf "$dir/$one" | while IFS= read -r at; do if [ -f "$at" ] && [ ! -L "$at" ]; then printf '%s\\n' "$at"; fi; done >"$dir/names"
  if [ -s "$dir/names" ]; then named "$dir/names"; fi; fi; done
[ ! -f "$dir/home" ] || tar -xzf "$dir/home" --no-same-owner -C "$HOME"
git update-ref -d refs/pi/next
pwd`;

/** Puts the repository of `folder` on `here`, and `files` git ignores, in `to` on `there`; the folder there. */
export async function send(
  here: ExecutionEnv,
  there: ExecutionEnv,
  args: { folder: string; name: string; to?: string; files: readonly string[] },
  context: Context,
): Promise<{ folder: string }> {
  const name =
    args.to ??
    (await bash(
      here,
      `cd "$1"; basename "$(git rev-parse --show-toplevel)"`,
      [args.folder],
      context,
    ));
  // What it has already isn't sent again.
  const [target, known = ""] = (
    await bash(
      there,
      `cd; mkdir -p "$1"; cd "$1"; pwd; git rev-parse -q --verify refs/pi/head || true`,
      [name],
      context,
    )
  ).split("\n");
  const packed = await bash(here, PACK, [args.folder, args.name, known, ...args.files], context);
  const [dir, , branch, head, author, email, ...more] = packed.split("\n") as [string, ...string[]];
  let inbox = "";
  try {
    inbox = await bash(there, "mktemp -d", [], context);
    await Promise.all(
      ["code", ...more].map((one) =>
        copy(here, `${dir}/${one}`, there, `${inbox}/${one}`, context),
      ),
    );
  } catch (error) {
    if (inbox !== "") await there.remove(inbox, { recursive: true, force: true }, context);
    throw error;
  } finally {
    // The named files are in it: secrets too.
    await here.remove(dir, { recursive: true, force: true }, context);
  }
  const folder = await bash(
    there,
    UNPACK,
    [target!, inbox, branch!, head!, author!, email!],
    context,
  );
  return { folder };
}

const COLLECT = `${UNSAVED}
cd "$1"; sent=$(git rev-parse --verify refs/pi/head); head=$(git rev-parse HEAD)
if unsaved; then echo "$1 in the sandbox has uncommitted changes: commit them there first" >&2; git status --short | head -20 >&2; exit 1; fi
[ "$head" != "$sent" ] || exit 0
# A ref of its own: what is committed there meanwhile comes the next time.
git update-ref refs/pi/out "$head"; dir=$(mktemp -d); git bundle create -q "$dir/code" refs/pi/head..refs/pi/out
echo "$dir/code"; echo "$head"`;

const ACCEPT = `
# No hook runs, in none of these steps: a tracked one may have come with these commits.
git() { command git -c core.hooksPath=/dev/null "$@"; }
bundle=$2; name=$3; head=$4; cd "$1"; ref=refs/pi-sandbox/in-$$-$RANDOM; trap 'rm -rf "$(dirname "$bundle")"; git update-ref -d "$ref"' EXIT
# A ref of its own: others may be brought at the same moment, and FETCH_HEAD is one for all.
git fetch -q --no-tags --no-write-fetch-head "$bundle" "refs/pi/out:$ref"; new=$(git rev-parse --verify "$ref")
[ "$new" = "$head" ] || { echo "the sandbox sent another commit than it named: bring again" >&2; exit 1; }
git rev-list --count "HEAD..$new"
# On a branch named by its commit, so it never replaces another's work: when no branch is checked out, when the one that is
# has commits of its own, or when a file here is in the way, an ignored one too.
if git symbolic-ref -q HEAD >/dev/null; then why=$(git merge -q --ff-only --no-overwrite-ignore "$new" 2>&1) && exit 0; else why="No branch is checked out."; fi
branch=sandbox/$name-$(git rev-parse --short "$new"); # One made before may have been worked on: it stays as it is when it has the commit.
git branch "$branch" "$new" 2>/dev/null || git merge-base --is-ancestor "$new" "$branch" || { branch=$branch-$$; git branch "$branch" "$new"; }
echo "$branch"; echo "$why"`;

/** Brings the new commits of `from` on `there` to the repository of `folder` on `here`. */
export async function bring(
  here: ExecutionEnv,
  there: ExecutionEnv,
  args: { folder: string; name: string; from: string },
  context: Context,
): Promise<{ commits: number; branch: string | null; why: string }> {
  const [bundle, head] = (await bash(there, COLLECT, [args.from], context)).split("\n");
  if (!bundle || !head) return { commits: 0, branch: null, why: "" };
  let count: string;
  let branch: string | undefined;
  let why: string[];
  try {
    const dir = await bash(here, "mktemp -d", [], context);
    await copy(there, bundle, here, `${dir}/code`, context);
    [count = "0", branch, ...why] = (
      await bash(here, ACCEPT, [args.folder, `${dir}/code`, args.name, head], context)
    ).split("\n");
  } finally {
    await there.remove(
      bundle.slice(0, bundle.lastIndexOf("/")),
      { recursive: true, force: true },
      context,
    );
  }
  // The next `send` then knows the sandbox's commits are here.
  await bash(
    there,
    `cd "$1"; git update-ref "refs/pi/have/$2" "$2"; git update-ref refs/pi/head "$2"; git update-ref refs/pi/work "$2"; git update-ref -d refs/pi/next`,
    [args.from, head],
    context,
  );
  return { commits: Number(count), branch: branch ?? null, why: why.join("\n") };
}
