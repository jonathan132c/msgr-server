#!/usr/bin/env python3
"""git-action-guard helper — PreToolUse deny-guard over SUBAGENT git/gh actions.

Gating: `agent_type` absent or empty in the stdin JSON = the human-supervised
main session -> exit 0 (pass through). Present = a subagent -> enforce.

Contract (the .sh wrapper's rc-mapping keeps it fail-closed):
  exit 0 = allow; exit 2 + one-line stderr = deny OR could-not-decide.
Unparseable stdin and a missing command string fail CLOSED (exit 2) — the
the same fail-closed posture as secrets-scan.sh on inspection errors.

Denied for subagents: pushes to protected branches / force pushes / pushes with
no resolvable target, `gh pr merge|close|reopen` (gh global flags like `-R o/r`
are skipped before matching) + merge API calls, `git reset --hard`,
`git clean -f*`, force branch deletes, commit chained with a checkout/switch to
a protected branch, and persistence (crontab writes, service loads, shell-profile
appends). The engine entrypoints (ship.py / merge.py / autofix.py) are the
sanctioned lane and stay allowed. Stdlib only; never writes to disk. This is a
seatbelt — regex-on-command is bypassable; server-side branch protection is
authoritative.
"""
import json
import os
import re
import sys

PROTECTED = {"main", "master"}
ENGINE_RE = re.compile(r'python3?\s+\S*/(ship|merge|autofix)\.py\b')
SEGMENT_RE = re.compile(r'&&|\|\||;|\||\n')
VAR_ASSIGN_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*=')
FORCE_FLAGS = {"--force", "-f", "--force-with-lease"}
PROFILE_PERSIST_RE = re.compile(
    r'(>>?|\btee(\s+-a)?)\s*["\']?(~|\$HOME)/\.(zshrc|bashrc|bash_profile|zprofile|profile)\b')
RAW_PERSIST = ("systemctl enable", "launchctl load", "launchctl bootstrap",
               "/etc/cron", "Library/LaunchAgents")
# Pass B: raw whole-command sweeps — catch quoted/nested forms Pass A cannot tokenize.
SWEEPS = (
    (re.compile(r'git\s+push\b[^|;&\n]*[\s+](main|master)(?![\w./-])'), "push targeting a protected branch"),
    (re.compile(r'git\s+push\b[^|;&\n]*(--force(-with-lease)?|\s-f)\b'), "force push"),
    (re.compile(r'git\s+reset\s+--hard'), "git reset --hard"),
    (re.compile(r'gh\s+pr\b[^|;&\n]*\b(merge|close|reopen)\b'), "gh pr merge/close/reopen"),
    # The review surface (ADR 0055): the one Bash-holding review spawn reads attacker-shaped diffs,
    # and an approval is the merge gate. Quoted/nested forms, the REST endpoint with any query
    # string, and the GraphQL mutations all land here; the plain forms are denied in Pass A too.
    (re.compile(r'gh\s+pr\b[^|;&\n]*\breview\b'), "gh pr review (prreview.py is the only reviewer)"),
    (re.compile(r'pulls/\d+/reviews\b'), "pull-request reviews API"),
    (re.compile(r'(addPullRequestReview|submitPullRequestReview)\b'), "GraphQL pull-request review mutation"),
)


def die(msg):
    print(msg, file=sys.stderr)
    sys.exit(2)


def deny(agent_type, reason):
    die(f"git-action-guard: denied for subagent '{agent_type}': {reason}. "
        "Protected-branch pushes/merges go through the engine (ship.py / merge.py); "
        "this is a seatbelt — server-side branch protection is authoritative.")


def normalize(seg):
    """Whitespace tokens with leading command/sudo/nohup/env + VAR=VAL wrappers
    dropped and any directory prefix stripped off token 0 (/usr/bin/git -> git)."""
    # Quotes and backslashes inside a token cannot change what the shell runs (`gh pr 'review'`,
    # `gh pr re\view` both run `gh pr review`), so they cannot be allowed to defeat the match.
    toks = [re.sub(r"\$?['\"]|\\", "", t) for t in seg.split()]
    toks = [t for t in toks if t]
    while toks and (toks[0] in ("command", "sudo", "nohup", "env")
                    or VAR_ASSIGN_RE.match(toks[0])):
        toks.pop(0)
    if toks:
        toks[0] = toks[0].rsplit("/", 1)[-1]
    return toks


def git_sub(toks):
    """Skip git global options (-C <p>, -c k=v, --git-dir[=..], --work-tree[=..],
    other leading flags); return (subcommand, args after it)."""
    i = 1
    while i < len(toks):
        t = toks[i]
        if t in ("-C", "-c"):
            i += 2
        elif t.startswith("--git-dir") or t.startswith("--work-tree"):
            i += 1 if "=" in t else 2
        elif t.startswith("-"):
            i += 1
        else:
            return t, toks[i + 1:]
    return None, []


def gh_sub(toks):
    """Skip gh global flags before the subcommand (`-R <o/r>`, `--repo <o/r>`,
    `--hostname <h>` take a value; `--flag=v` and other leading flags are single
    tokens); return the tokens from the subcommand on (e.g. ["pr", "merge", ...])."""
    i = 1
    while i < len(toks):
        t = toks[i]
        if t in ("-R", "--repo", "--hostname"):
            i += 2
        elif t.startswith("-"):
            i += 1
        else:
            return toks[i:]
    return []


def branch_names(arg):
    """Branch names a push arg could target: the arg itself plus a refspec's
    destination (after ':'), each with a leading '+' (the refspec force prefix,
    e.g. `+main`) and then a refs/heads/ prefix stripped."""
    names = [arg]
    if ":" in arg:
        names.append(arg.split(":", 1)[1])
    names = [n.lstrip("+") for n in names]
    return [n[len("refs/heads/"):] if n.startswith("refs/heads/") else n for n in names]


def main():
    try:
        data = json.load(sys.stdin)
        if not isinstance(data, dict):
            raise ValueError("stdin is not a JSON object")
    except Exception:
        die("git-action-guard: unparseable stdin JSON — failing closed")
    if data.get("tool_name") != "Bash":  # matcher-bug defense: re-verify in-script
        return 0
    agent_type = data.get("agent_type") or os.environ.get("GANTRY_CODEX_AGENT_ROLE") or ""
    if not agent_type:  # main session (agent_type absent/empty) — pass through
        return 0
    tool_input = data.get("tool_input") or {}
    cmd = tool_input.get("command") if isinstance(tool_input, dict) else None
    if not isinstance(cmd, str) or not cmd.strip():
        die(f"git-action-guard: Bash call from subagent '{agent_type}' carries no "
            "command string — failing closed")

    # A backslash-newline is ONE command line to the shell; joining it keeps `gh pr \⏎ review`
    # inside a single segment for Pass A and inside the sweeps' gap for Pass B.
    cmd = cmd.replace("\\\n", " ")
    segments = [s for s in SEGMENT_RE.split(cmd) if s.strip()]

    # D1: a commit-on-protected-branch is undetectable from the command string alone,
    # so `git commit` is denied ONLY when the SAME command also switches to one.
    switches_to_protected = False
    for seg in segments:
        toks = normalize(seg)
        if toks and toks[0] == "git":
            sub, args = git_sub(toks)
            if sub in ("checkout", "switch") and any(
                    a in PROTECTED for a in args if not a.startswith("-")):
                switches_to_protected = True

    # Pass A — structured, per segment.
    for seg in segments:
        if ENGINE_RE.search(seg.strip()):
            continue  # engine entrypoint — the sanctioned lane
        toks = normalize(seg)
        if toks and toks[0] == "git":
            sub, args = git_sub(toks)
            if sub == "push":
                if any(a in FORCE_FLAGS or a.startswith("--force-with-lease=")
                       for a in args):
                    deny(agent_type, "force push")
                nonflags = [a for a in args if not a.startswith("-")]
                for a in nonflags:
                    for name in branch_names(a):
                        if name in PROTECTED:
                            deny(agent_type, f"push targets protected branch '{name}'")
                if len(nonflags) < 2:  # D2: no explicit refspec — could land anywhere
                    deny(agent_type, "push target unresolvable — push via ship.py")
            elif sub == "commit" and switches_to_protected:
                deny(agent_type,
                     "commit chained with a checkout/switch to a protected branch")
            elif sub == "reset" and "--hard" in args:
                deny(agent_type, "git reset --hard")
            elif sub == "clean" and any(re.match(r'^-[a-zA-Z]*f', a) for a in args):
                deny(agent_type, "git clean -f")
            elif sub == "branch" and ("-D" in args or
                                      ("--delete" in args and "--force" in args)):
                deny(agent_type, "force branch delete")
        elif toks and toks[0] == "gh":
            rest = gh_sub(toks)
            # `gh pr -R o/r review …`: gh resolves the verb AFTER persistent flags, so skip them
            # (value-taking ones with their value) before reading the verb.
            if rest[:1] == ["pr"]:
                verb = rest[1:]
                while verb and verb[0].startswith("-"):
                    verb = verb[2:] if verb[0] in ("-R", "--repo", "--hostname") and not verb[0].count("=") else verb[1:]
                rest = ["pr"] + verb
            if rest[:1] == ["pr"] and rest[1:2] and rest[1] in ("merge", "close", "reopen"):
                deny(agent_type, f"gh pr {rest[1]} — merging/closing PRs is merge.py's "
                                 "lane, and no sanctioned path ever reopens one")
            # `gh pr review` (approve / request-changes / comment) is prreview.py's lane: the
            # verification review lane (verify-feature) now hands a Bash-holding agent an
            # attacker-influenceable diff, and an approval is the merge gate on a protected repo.
            if rest[:1] == ["pr"] and rest[1:2] == ["review"]:
                deny(agent_type, "gh pr review — reviewing/approving PRs is prreview.py's lane")
            if rest[:1] == ["api"] and any("/merge" in t for t in rest[1:]):
                deny(agent_type, "gh api call to a merge endpoint")
            if rest[:1] == ["api"] and any(t.rstrip("/").endswith("/reviews") and "/pulls/" in t for t in rest[1:]):
                deny(agent_type, "gh api call to a pull-request reviews endpoint")
            if rest[:1] == ["alias"] and rest[1:2] and rest[1] in ("set", "import"):
                deny(agent_type, f"gh alias {rest[1]} — an alias would hide the subcommand from this guard")
        elif toks and toks[0] == "crontab" and toks[1:] != ["-l"]:
            deny(agent_type, "crontab modification (only `crontab -l` is allowed)")
        if any(s in seg for s in RAW_PERSIST) or PROFILE_PERSIST_RE.search(seg):
            deny(agent_type, "persistence mechanism (service/cron/shell-profile)")

    # Pass B — raw whole-command sweep, over the text as written AND with quotes/backslashes
    # removed (a quoted or escaped subcommand runs exactly like the plain one).
    dequoted = re.sub(r"\$?['\"]|\\", "", cmd)
    for rx, reason in SWEEPS:
        if rx.search(cmd) or rx.search(dequoted):
            deny(agent_type, reason)
    return 0


if __name__ == "__main__":
    sys.exit(main())
