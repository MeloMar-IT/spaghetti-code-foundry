#!/bin/sh
# Stand-in for the GitHub CLI. Logs every call to $FAKE_GH_LOG; "repo clone <url> <folder> -- <git flags>" clones $FAKE_GH_REMOTE into the folder.
# State lives next to the log: $FAKE_GH_LOG.pr (PR url once created), $FAKE_GH_LOG.checks (CI call count), $FAKE_GH_LOG.prs.json (open PRs;
# "pr list" honours --head and --limit on it), $FAKE_GH_LOG.bodies.json ({url: {title, body}}: set by "pr create" and "pr edit --body-file -",
# read by "pr view --json title,body").
# "pr edit --add-reviewer <handle>" only records the handle in $FAKE_GH_LOG.reviewers.json ({url: [handles]}); "pr view --json reviewRequests,reviews"
# answers from it ($FAKE_GH_REVIEWERS_FAIL=1 makes that view fail).
# $FAKE_GH_AUTH_LOG=<file>: every call appends one line, tab separated: GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN (each "-" when unset),
# $FAKE_GH_OVERRULE_SEARCH: the answer of "issue list --search 'overrule in:comments …'" (the /overrule sweep); default [].
# "repo create <owner/name|name> --private|--public" logs "--- repo create <owner/name> <flag>" and keeps the name in $FAKE_GH_LOG.repos (a bare name gets
# $FAKE_GH_LOGIN, default foundry-owner); a name that is kept already, or $FAKE_GH_REPO_EXISTS=1, fails with "Name already exists".
# "repo view <owner/name> --json name" succeeds for a kept name or with $FAKE_GH_REPO_EXISTS=1, else "Could not resolve to a Repository"; $FAKE_GH_VIEW_ERROR=1 fails it with HTTP 401.
# $FAKE_GH_ISSUES_PER_REPO=1: the paged "api repos/R/issues?…&page=N" answer keeps only issues whose html_url starts with https://github.com/R/issues/,
# so issues the POST made in other repositories are not shown. $FAKE_GH_PAGES_FULL=1: every such page answers exactly per_page items (filler issues
# pad it). Without them nothing changes.
# $FAKE_GH_LIST_LIMIT=<n>: "issue list" (not --search, not --state closed) returns at most the first n issues.
# "host" when GH_CONFIG_DIR is unset (else the number of entries in that folder), and the arguments.
# $FAKE_GH_PR_MERGE_STATE (JSON): the answer of "pr view <branch> --json state,headRefOid,baseRefName,reviewDecision,reviews" (story pr-merge-state); unset: no pull
# request is found. $FAKE_GH_HANG=1: that call never answers (a timeout test).
# $FAKE_GH_CONTRACT=1 (the store contract, tests/store-contract.ts; with FAKE_GH_STORIES): a story that does not exist is not found ("issue
# view|comment|edit|close", and the graphql state is null with NOT_FOUND), "api …/pulls/<n>" falls back to the pull requests of "pr create" in
# $FAKE_GH_LOG.prs.json (OPEN, CLOSED or MERGED), and "pr merge <n>" marks that one MERGED. Without it nothing here changes.
if [ -n "$FAKE_GH_AUTH_LOG" ]; then
  if [ -z "${GH_CONFIG_DIR+x}" ]; then cfg=host; else cfg=$(ls -A "$GH_CONFIG_DIR" 2>/dev/null | wc -l | tr -d ' '); fi
  printf '%s\t%s\t%s\t%s\t%s\n' "${GH_TOKEN:--}" "${GITHUB_TOKEN:--}" "${GH_ENTERPRISE_TOKEN:--}" "$cfg" "$*" >> "$FAKE_GH_AUTH_LOG"
fi
# $FAKE_GH_HOST_LOG=<file>: every call appends one line, tab separated: GH_HOST, SSL_CERT_FILE (each "-" when unset) and the arguments.
if [ -n "$FAKE_GH_HOST_LOG" ]; then printf '%s\t%s\t%s\n' "${GH_HOST:--}" "${SSL_CERT_FILE:--}" "$*" >> "$FAKE_GH_HOST_LOG"; fi
echo "gh $*" >> "$FAKE_GH_LOG"
# $FAKE_GH_LOG.raw: the same lines written with printf, so the backslashes of an argument (a jq program) stay as they are.
printf 'gh %s\n' "$*" >> "$FAKE_GH_LOG.raw"
# "--version" prints the two lines of the real tool. $FAKE_GH_SIGNED_OUT=1: every other call fails like gh without a login (exit 4).
if [ "$1" = "--version" ]; then echo "gh version 2.0.0 (2024-01-01)"; echo "https://github.com/cli/cli/releases/tag/v2.0.0"; exit 0; fi
if [ -n "$FAKE_GH_SIGNED_OUT" ]; then printf 'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n' >&2; exit 4; fi
# $FAKE_GH_TOKEN_BY_REPO (JSON {"owner/name": "token"} or {"owner/name": ["token", …]}): a call for a listed repository whose GH_TOKEN is not
# accepted fails with 401. The repository is the --repo value, "api repos/<o>/<n>/…" or "repo view <o/n>".
if [ -n "$FAKE_GH_TOKEN_BY_REPO" ]; then
  tr_repo=""; tr_prev=""; for a in "$@"; do [ "$tr_prev" = "--repo" ] && tr_repo="$a"; tr_prev="$a"; done
  case "$1 $2" in "api repos/"*) tr_repo=${2#repos/}; tr_repo=$(echo "$tr_repo" | cut -d/ -f1-2) ;; "repo view") tr_repo=$3 ;; esac
  if [ -n "$tr_repo" ] && ! node -e 'const m=JSON.parse(process.env.FAKE_GH_TOKEN_BY_REPO)[process.argv[1]];if(m===undefined)process.exit(0);process.exit([].concat(m).includes(process.env.GH_TOKEN||"")?0:1)' "$tr_repo"; then
    echo "HTTP 401: Bad credentials (https://api.github.com/graphql)" >&2; exit 1
  fi
fi
# $FAKE_GH_NO_USER=1: "api user" fails like it does for an app installation token.
if [ -n "$FAKE_GH_NO_USER" ] && [ "$1 $2" = "api user" ]; then echo "HTTP 403: Resource not accessible by integration (https://api.github.com/user)" >&2; exit 1; fi
# $FAKE_GH_EXPECT_TOKEN (set, also when empty): a call whose GH_TOKEN differs fails like GitHub does for a bad token.
if [ -n "${FAKE_GH_EXPECT_TOKEN+x}" ] && [ "$GH_TOKEN" != "$FAKE_GH_EXPECT_TOKEN" ]; then echo "HTTP 401: Bad credentials (https://api.github.com/graphql)" >&2; exit 1; fi
if [ -n "$FAKE_GH_SLEEP" ]; then sleep "$FAKE_GH_SLEEP"; fi
# $FAKE_GH_PIDFILE=<file>: the call writes its process id there first (a test checks that the process is gone).
[ -n "$FAKE_GH_PIDFILE" ] && echo $$ > "$FAKE_GH_PIDFILE"
# $FAKE_GH_CHILD_PIDFILE=<file>: the call starts a long-lived child (sleep 300) and writes its process id there (a test checks that the children die too).
if [ -n "$FAKE_GH_CHILD_PIDFILE" ]; then sleep 300 > /dev/null 2>&1 & echo $! > "$FAKE_GH_CHILD_PIDFILE"; fi
# $FAKE_GH_HOLD=<file>: the call waits while that file exists; $FAKE_GH_HOLD_ON=<text>: only a call with this text waits (empty: every call).
if [ -n "$FAKE_GH_HOLD" ]; then case "$*" in *"$FAKE_GH_HOLD_ON"*) while [ -e "$FAKE_GH_HOLD" ]; do sleep 0.05; done ;; esac; fi
# $FAKE_GH_HOLD2=<file> and $FAKE_GH_HOLD2_ON=<text>: the same, a second hold, so a test can release one call and keep another.
if [ -n "$FAKE_GH_HOLD2" ]; then case "$*" in *"$FAKE_GH_HOLD2_ON"*) while [ -e "$FAKE_GH_HOLD2" ]; do sleep 0.05; done ;; esac; fi
# $FAKE_GH_FAIL="issue list": that call prints $FAKE_GH_FAIL_TEXT (default "boom") to stderr and fails.
# $FAKE_GH_FAIL_TIMES=<n>: with $FAKE_GH_FAIL or $FAKE_GH_FAIL_ON only the first n matching calls fail (counted in $FAKE_GH_LOG.fails); later ones go on.
# $FAKE_GH_FAIL_FROM=<n>: with $FAKE_GH_FAIL or $FAKE_GH_FAIL_ON the first n-1 matching calls go on, calls from the nth fail (counted in $FAKE_GH_LOG.failfrom).
fail_now() {
  if [ -n "$FAKE_GH_FAIL_FROM" ]; then
    ff=$(($(cat "$FAKE_GH_LOG.failfrom" 2>/dev/null || echo 0) + 1)); echo "$ff" > "$FAKE_GH_LOG.failfrom"
    [ "$ff" -lt "$FAKE_GH_FAIL_FROM" ] && return 0
  fi
  if [ -n "$FAKE_GH_FAIL_TIMES" ]; then
    fc=$(cat "$FAKE_GH_LOG.fails" 2>/dev/null || echo 0)
    [ "$fc" -ge "$FAKE_GH_FAIL_TIMES" ] && return 0
    echo $((fc + 1)) > "$FAKE_GH_LOG.fails"
  fi
  printf '%s\n' "${FAKE_GH_FAIL_TEXT:-boom}" >&2; exit 1
}
if [ -n "$FAKE_GH_FAIL" ] && [ "$FAKE_GH_FAIL" = "$1 $2" ]; then fail_now; fi
# "issue view <n> --repo R --json number,title,state,body" answers {number,title,state (upper-case),body} from $FAKE_GH_ISSUES (or the --repo list), or exits 1
# with "Could not resolve to an Issue". "issue edit <n> --body-file -" is logged as before and also stored in $FAKE_GH_LOG.issue-bodies.json
# ({"<repo>#<n>": body}, <repo> is the --repo value), so a later view shows the new body.
# $FAKE_GH_ISSUE_JSON: the answer of "issue view <n> --json body,number,title,updatedAt" (pull_ticket saves it as issue.json); unset or empty: 404 on stderr, exit 1.
# $FAKE_GH_ISSUE_COMMENTS_JSONL (set, also when empty): the answer of "api --paginate repos/<o>/<n>/issues/<n>/comments…" (issue-comments.jsonl); unset: 404.
# $FAKE_GH_FOUNDRY_COMMENTS_JSON (set, also when empty): the answer of "issue view <n> --json comments --jq …" (issue-foundry-comments.json); unset: 404.
# $FAKE_GH_FAIL_ON=<text>: a call whose arguments contain this text prints $FAKE_GH_FAIL_TEXT (default "boom") to stderr and fails.
# $FAKE_GH_VIEW_ISSUES: the list "issue view <n> --json number,title,state,body[,labels]" answers from instead of $FAKE_GH_ISSUES (what the issue looks like now).
# $FAKE_GH_FAIL_EDIT_AFTER=<n>: the issue body edits after the first n fail with $FAKE_GH_FAIL_TEXT (default "boom"); counted in $FAKE_GH_LOG.edits.
# $FAKE_GH_FAIL_PR_READY=1:"pr ready" (also with --undo) fails.
# $FAKE_GH_CI_FAILS=<n>: the first n "pr checks" calls fail with exit code $FAKE_GH_CI_EXIT (default 1); $FAKE_GH_CI_SIGNAL=<name> (TERM…): "pr checks" kills itself with that signal.
if [ -n "$FAKE_GH_FAIL_ON" ]; then case "$*" in *"$FAKE_GH_FAIL_ON"*) fail_now ;; esac; fi
# $FAKE_GH_CLI_ISSUES=1: "issue create --repo R --title T --body-file - [--label L]…" keeps {number (101, 102, …), repo, title, body, labels, state OPEN, url}
# in $FAKE_GH_LOG.cli-issues.json and prints the url; "issue list --repo R --state open …" prints the OPEN issues of R from that file. A test closes an
# issue by setting its "state" to "CLOSED" in the file (or plants issues there). Both come after $FAKE_GH_FAIL / $FAKE_GH_FAIL_ON.
if [ -n "$FAKE_GH_CLI_ISSUES" ]; then
  case "$1 $2" in
    "issue create"|"issue list")
      cat > "$FAKE_GH_LOG.cli-stdin"
      node -e 'const fs=require("fs");const [mode,f,stdin,...a]=process.argv.slice(1);const l=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[];
let repo="",title="",state="",labels=[];for(let i=2;i<a.length;i++){if(a[i]==="--repo")repo=a[++i];else if(a[i]==="--title")title=a[++i];else if(a[i]==="--state")state=a[++i];else if(a[i]==="--label")labels.push(a[++i])}
if(mode==="create"){const n=Math.max(100,...l.map(x=>x.number))+1;const url="https://github.com/"+repo+"/issues/"+n;l.push({number:n,repo,title,body:fs.readFileSync(stdin,"utf8"),labels:labels.map(name=>({name})),state:"OPEN",url});fs.writeFileSync(f,JSON.stringify(l));console.log(url)}
else console.log(JSON.stringify(l.filter(x=>x.repo===repo&&(state!=="open"||x.state==="OPEN")).map(x=>({number:x.number,title:x.title,body:x.body,state:x.state}))))' "${2}" "$FAKE_GH_LOG.cli-issues.json" "$FAKE_GH_LOG.cli-stdin" "$@"
      exit $? ;;
  esac
fi
# $FAKE_GH_LABEL_FILTER=1: a plain "issue list --label X" answers only the issues of $FAKE_GH_ISSUES that carry label X (else all of them).
# $FAKE_GH_ISSUES_BY_REPO (JSON {"owner/name": [issues]}): the issue lists and issue states are those of the --repo value.
# $FAKE_GH_COMMENTS_BY_ISSUE (JSON {"owner/name#4": {"comments": [...]}}): "issue view <n> --json comments,labels" and "pr view <n> --json comments" answer with that entry.
# $FAKE_GH_COMMENTS_FROM_LOG=1: the same answer is built from the comments logged in $FAKE_GH_LOG when none of the above is set; its labels are those of the issue in $FAKE_GH_LOG.issues.json.
# $FAKE_GH_COMMENTS_PLUS_LOG=1: the answer is the comments of $FAKE_GH_COMMENTS followed by the comments logged in $FAKE_GH_LOG (comments_from_log), merged.
# $FAKE_GH_PERMISSION=fail: the permission lookup ("api repos/…/collaborators/<login>/permission") prints "gh: Bad Gateway (HTTP 502)" to stderr and fails.
# $FAKE_GH_NOACCESS (logins separated by spaces): the permission lookup answers "none" for these logins; $FAKE_GH_READONLY answers "read".
# A comment edit is logged as "--- comment edit <id>:", the body, then "--- end comment edit"; comments_from_log shows the latest edit of each comment.
# With $FAKE_GH_STORIES, the "api graphql" issue state of a number not in the lists comes from the issues of $FAKE_GH_LOG.issues.json.
# comments_from_log <number> <1 with labels | 0 without>: that answer.
comments_from_log() {
  node -e 'const t=require("fs").readFileSync(process.argv[1],"utf8");const issue=process.argv[2];const gone=new Set([...t.matchAll(/^--- comment delete (\d+)$/gm)].map(m=>m[1]));const edits={};for(const m of t.matchAll(/^--- comment edit (\d+):\n([\s\S]*?)\n--- end comment edit$/gm))edits[m[1]]=m[2];let n=0;const out=[];for(const m of t.matchAll(/^--- comment on #(\d+):\n([\s\S]*?)\n--- end comment$/gm)){n++;if(m[1]!==issue||gone.has(String(n)))continue;out.push({body:edits[n]!==undefined?edits[n]:m[2],url:"https://github.com/owner/repo/issues/"+issue+"#issuecomment-"+n,viewerDidAuthor:true})}let labels=[];try{const l=JSON.parse(require("fs").readFileSync(process.argv[1]+".issues.json","utf8"));labels=(l.find(x=>x.number===Number(issue))||{}).labels||[]}catch{}console.log(JSON.stringify(process.argv[3]==="1"?{comments:out,labels}:{comments:out}))' "$FAKE_GH_LOG" "$1" "$2"
}
fake_repo=""; prev=""; for a in "$@"; do [ "$prev" = "--repo" ] && fake_repo="$a"; prev="$a"; done
if [ -n "$FAKE_GH_ISSUES_BY_REPO" ] && [ -n "$fake_repo" ]; then
  FAKE_GH_ISSUES=$(node -e 'const m=JSON.parse(process.env.FAKE_GH_ISSUES_BY_REPO);console.log(JSON.stringify(m[process.argv[1]]||[]))' "$fake_repo"); export FAKE_GH_ISSUES; unset FAKE_GH_FRESH
fi
# Edit or delete of a comment (gh api repos/…/issues/comments/<id> [-X DELETE]): logged, the edit with the body field of the JSON on stdin.
all="$*"
# Review of a pull request (the pr-review flow). "pr view <n> --json number,state,title,body,baseRefName,headRefOid" answers the object in
# $FAKE_GH_LOG.pr-view.json (404 when it is missing); "api --paginate repos/R/pulls/<n>/reviews?per_page=100 --jq …" prints one {body,commitId,login}
# per line from the list in $FAKE_GH_LOG.pr-reviews.json; "api -X POST repos/R/pulls/<n>/reviews --input -" logs "--- pr review:", the JSON from stdin and
# "--- end pr review", and keeps it in that list (login $FAKE_GH_LOGIN, default foundry-owner). $FAKE_GH_FAIL_API=review: rejected, nothing kept;
# $FAKE_GH_FAIL_API=review-lost: kept, then the call fails (the answer got lost). "api user" with $FAKE_GH_NO_USER=1 models a token without a login.
# The review list also gives each review an "id" (its 1-based place in the list). "api graphql --paginate … reviewThreads …" prints the threads of
# $FAKE_GH_LOG.pr-threads.json (already flat: id, isResolved, isOutdated, path, line, comments, author, body, reviewId), one per line;
# "api graphql … reviewThreads …" without --paginate (one page) prints {"next": cursor or null}, then $FAKE_GH_PAGE_SIZE (default 100) threads from
# "-f endCursor=<n>" (the cursor is the place in the list). $FAKE_GH_FAIL_API=threads makes it fail; each printed thread carries "mine" (as planted; default: its author is $FAKE_GH_LOGIN). "api graphql
# --paginate … reviews(first: …" (the own-reviews query, viewerDidAuthor) prints the ids of the reviews by $FAKE_GH_LOGIN, one per line ("null" for a
# planted id null); $FAKE_GH_FAIL_API=own-reviews makes it fail. "api graphql … resolveReviewThread … -f id=<id>" logs "--- resolve thread <id>", sets isResolved in that
# file and prints true; $FAKE_GH_FAIL_API=resolve fails it (nothing changes), =resolve-after-one lets the first resolve work and fails the rest,
# $FAKE_GH_LOSE_RESPONSE=resolve does the change and then fails (the answer got lost). $FAKE_GH_REPLY_AFTER_READ=<id>: after each read of the
# threads, that thread has a second comment (a person replied meanwhile). $FAKE_GH_HEAD_AFTER_RESOLVE=<sha>: after each resolve the pull request
# view has that head (a push came meanwhile).
# "api -X POST repos/R/statuses/<sha> --input -" logs
# "--- commit status <sha>:", the JSON from stdin and "--- end commit status"; $FAKE_GH_FAIL_API=status: rejected, nothing logged. $FAKE_GH_BREAK_TMP=<path>: after a status that was set, makes <path> a folder, so the next receipt write fails. "api user" with $FAKE_GH_NO_USER=1 models a token without a login.
PRV_JS='const fs=require("fs"),e=process.env;const f=e.FAKE_GH_LOG+".pr-reviews.json";const read=(p,d)=>fs.existsSync(p)?JSON.parse(fs.readFileSync(p,"utf8")):d;const what=process.argv[1];
if(what==="view"){const p=e.FAKE_GH_LOG+".pr-view.json";if(!fs.existsSync(p)){console.error("GraphQL: Could not resolve to a PullRequest");process.exit(1)}console.log(JSON.stringify(read(p,{})))}
if(what==="list"){read(f,[]).forEach((r,i)=>console.log(JSON.stringify({id:i+1,...r})))}
if(what==="own"){if(e.FAKE_GH_FAIL_API==="own-reviews"){console.error(e.FAKE_GH_FAIL_TEXT||"boom");process.exit(1)}const me=e.FAKE_GH_LOGIN||"foundry-owner";read(f,[]).forEach((r,i)=>console.log(JSON.stringify({fullDatabaseId:r.id===null?null:String(r.id??i+1),viewerDidAuthor:r.login===me})))}
if(what==="status"){const s=fs.readFileSync(0,"utf8");if(e.FAKE_GH_FAIL_API==="status"){console.error(e.FAKE_GH_FAIL_TEXT||"boom");process.exit(1)}
 fs.appendFileSync(e.FAKE_GH_LOG,"--- commit status "+process.argv[2]+":\n"+s+"\n--- end commit status\n");
 if(e.FAKE_GH_BREAK_TMP){fs.mkdirSync(e.FAKE_GH_BREAK_TMP)}console.log("{\"id\":1}")}
if(what==="threads"){if(e.FAKE_GH_FAIL_API==="threads"){console.error(e.FAKE_GH_FAIL_TEXT||"boom");process.exit(1)}const tp=e.FAKE_GH_LOG+".pr-threads.json";const all=read(tp,[]);for(const t of all)console.log(JSON.stringify({...t,mine:t.mine??t.author===(e.FAKE_GH_LOGIN||"foundry-owner")}));
 if(e.FAKE_GH_REPLY_AFTER_READ){const t=all.find((x)=>x.id===e.FAKE_GH_REPLY_AFTER_READ);if(t){t.comments=2;fs.writeFileSync(tp,JSON.stringify(all))}}}
if(what==="threadpage"){if(e.FAKE_GH_FAIL_API==="threads"){console.error(e.FAKE_GH_FAIL_TEXT||"boom");process.exit(1)}const a=process.argv.slice(2);let from=0;a.forEach((x,i)=>{if(a[i-1]==="-f"&&x.startsWith("endCursor="))from=Number(x.slice(10))});
 const all=read(e.FAKE_GH_LOG+".pr-threads.json",[]);const to=from+Number(e.FAKE_GH_PAGE_SIZE||100);console.log(JSON.stringify({next:to<all.length?String(to):null}));for(const t of all.slice(from,to))console.log(JSON.stringify({...t,mine:t.mine??t.author===(e.FAKE_GH_LOGIN||"foundry-owner")}))}
if(what==="resolve"){const a=process.argv.slice(2);let id="";a.forEach((x,i)=>{if(a[i-1]==="-f"&&x.startsWith("id="))id=x.slice(3)});const mode=e.FAKE_GH_FAIL_API;const cf=e.FAKE_GH_LOG+".resolves";const n=fs.existsSync(cf)?Number(fs.readFileSync(cf,"utf8")):0;
 if(mode==="resolve"||(mode==="resolve-after-one"&&n>=1)){console.error(e.FAKE_GH_FAIL_TEXT||"boom");process.exit(1)}
 const p=e.FAKE_GH_LOG+".pr-threads.json";const l=read(p,[]);const t=l.find((x)=>x.id===id);if(!t){console.error("Could not resolve to a node with the global id of \x27"+id+"\x27");process.exit(1)}
 t.isResolved=true;t.resolvedBy=e.FAKE_GH_LOGIN||"foundry-owner";fs.writeFileSync(p,JSON.stringify(l));fs.writeFileSync(cf,String(n+1));fs.appendFileSync(e.FAKE_GH_LOG,"--- resolve thread "+id+"\n");
 if(e.FAKE_GH_HEAD_AFTER_RESOLVE){const vp=e.FAKE_GH_LOG+".pr-view.json";if(fs.existsSync(vp)){const v=read(vp,{});v.headRefOid=e.FAKE_GH_HEAD_AFTER_RESOLVE;fs.writeFileSync(vp,JSON.stringify(v))}}
 if(e.FAKE_GH_LOSE_RESPONSE==="resolve"){console.error("connection lost");process.exit(1)}console.log("true")}
if(what==="post"){const j=JSON.parse(fs.readFileSync(0,"utf8"));const mode=e.FAKE_GH_FAIL_API;if(mode==="review"){console.error(e.FAKE_GH_FAIL_TEXT||"boom");process.exit(1)}
 fs.appendFileSync(e.FAKE_GH_LOG,"--- pr review:\n"+JSON.stringify(j)+"\n--- end pr review\n");const l=read(f,[]);l.push({body:j.body,commitId:j.commit_id,login:e.FAKE_GH_LOGIN||"foundry-owner"});fs.writeFileSync(f,JSON.stringify(l));
 if(mode==="review-lost"){console.error("connection lost");process.exit(1)}console.log(JSON.stringify({id:l.length,html_url:"https://github.com/owner/repo/pull/7#pullrequestreview-"+l.length}))}'
# The /fix command of the pr-review watcher and the pr-fix flow (#1735):
# $FAKE_GH_REVIEW_COMMENTS (JSON list, or @file): the REST review comments of the repository; the replies posted with
# "api -X POST repos/R/pulls/<n>/comments/<id>/replies --input -" are kept in $FAKE_GH_LOG.review-replies.json (login $FAKE_GH_LOGIN, default
# foundry-owner; the review id of their root) and logged as "--- review reply <id>:", the JSON, "--- end review reply". $FAKE_GH_FAIL_API=reply rejects the post.
# "api repos/R/pulls/comments?…&per_page=N&page=P": one page of the list and the replies. "api repos/R/pulls/comments/<id>": one comment, or 404.
# $FAKE_GH_REVIEWS_BY_ID (JSON {"<id>": {body, user: {login}}}): "api repos/R/pulls/<n>/reviews/<id>".
# $FAKE_GH_PR_FIX_VIEW (JSON object): "pr view <n> --json number,state,headRefName,headRefOid,baseRefName,isCrossRepository,title"; 404 without it.
PRF_JS='const fs=require("fs"),e=process.env;const rd=(n)=>{const v=e[n]||"[]";return JSON.parse(v[0]==="@"?fs.readFileSync(v.slice(1),"utf8"):v)};const f=e.FAKE_GH_LOG+".review-replies.json";const reps=()=>fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[];
const die=(m)=>{console.error(m);process.exit(1)};const a=process.argv.slice(1);const what=a[0];const all=()=>rd("FAKE_GH_REVIEW_COMMENTS").concat(reps());
if(what==="list"){const u=new URL("https://x/"+a[1]);const per=Number(u.searchParams.get("per_page")||30),page=Number(u.searchParams.get("page")||1);console.log(JSON.stringify(all().slice((page-1)*per,page*per)))}
if(what==="one"){const id=Number(a[1].split("/").pop());const c=all().find(x=>x.id===id);if(!c)die("gh: Not Found (HTTP 404)");console.log(JSON.stringify(c))}
if(what==="review"){const id=a[1].split("/").pop();const r=JSON.parse(e.FAKE_GH_REVIEWS_BY_ID||"{}")[id];if(!r)die("gh: Not Found (HTTP 404)");console.log(JSON.stringify(r))}
// "api repos/R/pulls/<n>/comments?…": one page of the review comments of that pull request (its pull_request_url ends with /pulls/<n>).
if(what==="prlist"){const m=/^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/comments\?(.*)$/.exec(a[1]);const q=new URLSearchParams(m[2]);const per=Number(q.get("per_page")||30),page=Number(q.get("page")||1);const l=all().filter(c=>String(c.pull_request_url).endsWith("/pulls/"+m[1]));console.log(JSON.stringify(l.slice((page-1)*per,page*per)))}
if(what==="view"){if(!e.FAKE_GH_PR_FIX_VIEW)die("GraphQL: Could not resolve to a PullRequest");console.log(e.FAKE_GH_PR_FIX_VIEW)}
if(what==="reply"){const m=/^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(a[1]);if(e.FAKE_GH_FAIL_API==="reply")die(e.FAKE_GH_FAIL_TEXT||"boom");const j=JSON.parse(fs.readFileSync(0,"utf8"));const root=all().find(x=>x.id===Number(m[3]));if(!root)die("gh: Not Found (HTTP 404)");
 const l=reps();const id=9000+l.length+1;fs.appendFileSync(e.FAKE_GH_LOG,"--- review reply "+id+":\n"+JSON.stringify(j)+"\n--- end review reply\n");
 l.push({id,body:j.body,in_reply_to_id:root.id,pull_request_review_id:root.pull_request_review_id,pull_request_url:"https://api.github.com/repos/"+m[1]+"/pulls/"+m[2],user:{login:e.FAKE_GH_LOGIN||"foundry-owner",type:"User"},created_at:new Date().toISOString(),path:root.path,line:root.line});fs.writeFileSync(f,JSON.stringify(l));
 console.log(JSON.stringify({id,html_url:"https://github.com/"+m[1]+"/pull/"+m[2]+"#discussion_r"+id}))}'
case "$all" in
  "api repos/"*"/pulls/comments?"*) node -e "$PRF_JS" list "$2"; exit $? ;;
  "api repos/"*"/pulls/comments/"[0-9]*) node -e "$PRF_JS" one "$2"; exit $? ;;
  "api repos/"*"/pulls/"[0-9]*"/comments?"*) node -e "$PRF_JS" prlist "$2"; exit $? ;;
  "api repos/"*"/pulls/"[0-9]*"/reviews/"[0-9]*) node -e "$PRF_JS" review "$2"; exit $? ;;
  "api -X POST repos/"*"/pulls/"*"/comments/"*"/replies --input -") node -e "$PRF_JS" reply "$4"; exit $? ;;
  "pr view "*"--json number,state,headRefName,headRefOid,baseRefName,isCrossRepository,title") node -e "$PRF_JS" view; exit $? ;;
esac
case "$all" in
  "pr view "*"--json number,state,title,body,baseRefName,headRefOid") node -e "$PRV_JS" view; exit $? ;;
  "api --paginate repos/"*"/pulls/"*"/reviews?per_page=100 --jq "*) node -e "$PRV_JS" list; exit $? ;;
  "api -X POST repos/"*"/pulls/"*"/reviews --input -") node -e "$PRV_JS" post; exit $? ;;
  "api graphql --paginate "*"reviews(first:"*) node -e "$PRV_JS" own; exit $? ;;
  "api graphql --paginate "*reviewThreads*) node -e "$PRV_JS" threads; exit $? ;;
  "api graphql "*reviewThreads*) node -e "$PRV_JS" threadpage "$@"; exit $? ;;
  "api graphql "*resolveReviewThread*) node -e "$PRV_JS" resolve "$@"; exit $? ;;
  "api -X POST repos/"*"/statuses/"*" --input -") sha=${all##*/statuses/}; sha=${sha%% *}; node -e "$PRV_JS" status "$sha"; exit $? ;;
esac
# Read of one comment ("api repos/…/issues/comments/<id>", nothing else): its author is $FAKE_GH_LOGIN ("name[bot]" for an app), default foundry-owner.
case "$all" in "api repos/"*"/issues/comments/"*)
  id=${all##*/issues/comments/}; id=${id%% *}
  if [ "$#" -eq 2 ]; then node -e 'console.log(JSON.stringify({id:Number(process.argv[1]),user:{login:process.env.FAKE_GH_LOGIN||"foundry-owner"}}))' "$id"; exit 0; fi
  case "$all" in
    *DELETE*) echo "--- comment delete $id" >> "$FAKE_GH_LOG" ;;
    *) echo "--- comment edit $id:" >> "$FAKE_GH_LOG"
       node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).body))' >> "$FAKE_GH_LOG"
       echo "--- end comment edit" >> "$FAKE_GH_LOG" ;;
  esac
  echo '{}'; exit 0 ;;
esac
# Release tags (queue/release-tags.ts). Tags made here are kept in $FAKE_GH_LOG.tags.json ([{name, sha, commit}]); $FAKE_GH_TAGS (JSON {name: commit})
# are lightweight tags that exist already; $FAKE_GH_TAGS_UNLISTED (the same) exist too but the listing does not show them (made meanwhile).
# "pr list … --json number,body,headRefName,isCrossRepository,mergedAt,mergeCommit" answers $FAKE_GH_MERGED_PRS, honouring --head, --base (an entry
# without baseRefName has "main") and --limit. "api --paginate …/git/matching-refs/tags/<prefix>" prints "<ref> <type> <sha>" lines;
# "api …/git/tags -X POST" logs "--- tag object <json>"; "api …/git/refs -X POST" logs "--- tag <name> <tag sha>" or fails with
# "Reference already exists"; "api …/git/ref/tags/<name>" and "api …/git/tags/<sha>" answer from the same tags.
TAGS_JS='const fs=require("fs"),crypto=require("crypto"),e=process.env;const [what,...a]=process.argv.slice(1);const f=e.FAKE_GH_LOG+".tags.json",objs=e.FAKE_GH_LOG+".tagobjects.json";
const read=(p,d)=>fs.existsSync(p)?JSON.parse(fs.readFileSync(p,"utf8")):d;const env=(n)=>Object.entries(JSON.parse(e[n]||"{}")).map(([name,commit])=>({name,sha:commit,commit,type:"commit"}));
const made=read(f,[]).map(t=>({...t,type:"tag"}));const die=(m)=>{console.error(m);process.exit(1)};const nf=()=>die("gh: Not Found (HTTP 404)");const body=()=>JSON.parse(fs.readFileSync(0,"utf8"));
const opt=(n)=>{const i=a.indexOf(n);return i<0?undefined:a[i+1]};
if(what==="prs"){const l=JSON.parse(e.FAKE_GH_MERGED_PRS||"[]").filter(p=>p.headRefName===opt("--head")&&(p.baseRefName||"main")===opt("--base"));console.log(JSON.stringify(l.slice(0,Number(opt("--limit")||30))))}
if(what==="list"){const prefix=decodeURIComponent(a[0]);for(const t of [...env("FAKE_GH_TAGS"),...made])if(t.name.startsWith(prefix))console.log("refs/tags/"+t.name+" "+t.type+" "+t.sha)}
if(what==="object"){const j=body();fs.appendFileSync(e.FAKE_GH_LOG,"--- tag object "+JSON.stringify(j)+"\n");const sha=crypto.createHash("sha1").update(j.tag+j.object).digest("hex");const m=read(objs,{});m[sha]=j.object;fs.writeFileSync(objs,JSON.stringify(m));console.log(JSON.stringify({sha}))}
if(what==="ref"){const j=body();const name=j.ref.replace("refs/tags/","");if([...env("FAKE_GH_TAGS"),...env("FAKE_GH_TAGS_UNLISTED"),...made].some(t=>t.name===name))die("gh: Reference already exists (HTTP 422)");
 const l=read(f,[]);l.push({name,sha:j.sha,commit:read(objs,{})[j.sha]});fs.writeFileSync(f,JSON.stringify(l));fs.appendFileSync(e.FAKE_GH_LOG,"--- tag "+name+" "+j.sha+"\n");console.log(JSON.stringify({ref:j.ref,object:{sha:j.sha,type:"tag"}}))}
if(what==="get"){const t=[...env("FAKE_GH_TAGS"),...env("FAKE_GH_TAGS_UNLISTED"),...made].find(x=>x.name===a[0]);if(!t)nf();console.log(JSON.stringify({ref:"refs/tags/"+t.name,object:{sha:t.sha,type:t.type}}))}
if(what==="tag"){const t=made.find(x=>x.sha===a[0]);if(!t)nf();console.log(JSON.stringify({sha:t.sha,tag:t.name,object:{sha:t.commit,type:"commit"}}))}'
case "$all" in
  "pr list "*"--json number,body,headRefName,isCrossRepository,mergedAt,mergeCommit") node -e "$TAGS_JS" prs "$@"; exit $? ;;
  "api --paginate repos/"*"/git/matching-refs/tags/"*) p=${3#*/git/matching-refs/tags/}; node -e "$TAGS_JS" list "$p"; exit $? ;;
  "api repos/"*"/git/tags -X POST --input -") node -e "$TAGS_JS" object; exit $? ;;
  "api repos/"*"/git/refs -X POST --input -") node -e "$TAGS_JS" ref; exit $? ;;
  "api repos/"*"/git/ref/tags/"*) node -e "$TAGS_JS" get "${2#*/git/ref/tags/}"; exit $? ;;
  "api repos/"*"/git/tags/"*) node -e "$TAGS_JS" tag "${2#*/git/tags/}"; exit $? ;;
esac
# The look-ups of Ask Foundry (their own field lists and paths; nothing else is changed by these):
# $FAKE_GH_LOOKUP_PULLS (JSON {"owner/name#n": <a pr list entry>}): "api repos/R/pulls/n --method GET" answers that pull request, and a
#   "pr list --head B" finds it by its branch too, although it is not in $FAKE_GH_LOOKUP_PRS (the newest 100 of the list).
# $FAKE_GH_ISSUE_VIEW (JSON {"owner/name#4": {number,title,state,labels,comments}}): "issue view <n> --json number,title,state,labels,comments".
# $FAKE_GH_CLOSING (JSON {"owner/name#4": [references]}, default none): "issue view <n> --json closedByPullRequestsReferences"; an issue that is
#   neither there nor in $FAKE_GH_ISSUE_VIEW is "Could not resolve to an Issue". $FAKE_GH_CLOSING_UNKNOWN=1: an old gh, "Unknown JSON field".
# $FAKE_GH_TIMELINE (JSON {"owner/name#4": [events]}, default none): "api repos/o/n/issues/4/timeline?per_page=100&page=P --method GET", one page.
# A value "@<file>" is read from that file (Linux limits one variable to 128 KiB).
# $FAKE_GH_LOOKUP_PRS (JSON {"owner/name": [pull requests, newest first]}): "pr list --json …isCrossRepository" and "…statusCheckRollup". It
#   honours --head, --limit and --state (without --state only open ones), answers only the asked fields, and fails on --search.
LOOKUP_JS='const [what,...a]=process.argv.slice(1),e=process.env;const read=(n)=>{const v=e[n]||"{}";return JSON.parse(v[0]==="@"?require("node:fs").readFileSync(v.slice(1),"utf8"):v)};const die=(m)=>{console.error(m);process.exit(1)};
const opt=(n)=>{const i=a.indexOf(n);return i<0?undefined:a[i+1]};
const none=(n)=>die("GraphQL: Could not resolve to an Issue with the number of "+n+". (repository.issue)");
if(what==="view"){const k=opt("--repo")+"#"+a[2];const i=read("FAKE_GH_ISSUE_VIEW")[k];
 if(opt("--json")==="closedByPullRequestsReferences"){if(e.FAKE_GH_CLOSING_UNKNOWN)die("Unknown JSON field: \"closedByPullRequestsReferences\"");const c=read("FAKE_GH_CLOSING")[k];if(c===undefined&&i===undefined)none(a[2]);console.log(JSON.stringify({closedByPullRequestsReferences:c||[]}))}
 else{if(i===undefined)none(a[2]);console.log(JSON.stringify(i))}}
if(what==="timeline"){const m=/^repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/timeline\?(.*)$/.exec(a[1]);const q=new URLSearchParams(m[3]);const pp=Number(q.get("per_page")||30),p=Number(q.get("page")||1);
 console.log(JSON.stringify((read("FAKE_GH_TIMELINE")[m[1]+"#"+m[2]]||[]).slice((p-1)*pp,p*pp)))}
if(what==="pull"){const m=/^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(a[1]);const p=m&&read("FAKE_GH_LOOKUP_PULLS")[m[1]+"#"+m[2]];if(!p){console.error("gh: Not Found (HTTP 404)");process.exit(1)}
 console.log(JSON.stringify({number:p.number,state:String(p.state).toLowerCase(),merged_at:p.state==="MERGED"?"2026-01-01T00:00:00Z":null,title:p.title,head:{ref:p.headRefName}}))}
if(what==="pulls"){if(a.includes("--search"))die("fake gh: --search is not supported here");const repo=opt("--repo");const all=read("FAKE_GH_LOOKUP_PRS")[repo];if(all===undefined)die("GraphQL: Could not resolve to a Repository with the name. (repository)");
 const state=opt("--state")||"open",head=opt("--head"),fields=opt("--json").split(",");
 const pool=head===undefined?all:all.concat(Object.keys(read("FAKE_GH_LOOKUP_PULLS")).filter(k=>k.startsWith(repo+"#")).map(k=>read("FAKE_GH_LOOKUP_PULLS")[k]));
 const l=pool.filter(x=>(state==="all"||String(x.state).toLowerCase()===state)&&(head===undefined||x.headRefName===head)).slice(0,Number(opt("--limit")||30));
 console.log(JSON.stringify(l.map(x=>Object.fromEntries(fields.map(f=>[f,x[f]])))))}'
# $FAKE_GH_PULLS (JSON {"owner/name": [pull requests in REST form, oldest first]}, or "@<file>" holding it: an environment variable is
# limited to 128 KB): "api repos/R/pulls?…" answers one page (per_page, page).
PULLS_JS='const u=new URL("https://x/"+process.argv[2]);const repo=u.pathname.replace(/^\/repos\//,"").replace(/\/pulls$/,"");const per=Number(u.searchParams.get("per_page")||30),page=Number(u.searchParams.get("page")||1);
const raw=process.env.FAKE_GH_PULLS||"{}";const all=JSON.parse(raw[0]==="@"?require("fs").readFileSync(raw.slice(1),"utf8"):raw)[repo]||[];console.log(JSON.stringify(all.slice((page-1)*per,page*per)))'
case "$1 $2 $*" in
  "api repos/"*"/pulls?state=open&sort=created&direction=asc&per_page="*) node -e "$PULLS_JS" "$@"; exit $? ;;
  "issue view "*"--json number,title,state,labels,comments"|"issue view "*"--json closedByPullRequestsReferences") node -e "$LOOKUP_JS" view "$@"; exit $? ;;
  "api repos/"*"/timeline?per_page="*" --method GET") node -e "$LOOKUP_JS" timeline "$@"; exit $? ;;
  "api repos/"*"/pulls/"[0-9]*" --method GET") node -e "$LOOKUP_JS" pull "$@"; exit $? ;;
  "pr list "*"isCrossRepository"*|"pr list "*"--json number,statusCheckRollup"|"pr list "*"headRefName,url,statusCheckRollup") node -e "$LOOKUP_JS" pulls "$@"; exit $? ;;
esac
# $FAKE_GH_JQ=1 (with FAKE_GH_STORIES and FAKE_GH_COMMENTS_FROM_LOG): the text steps run the REAL jq programs, as gh does. Needs a jq binary.
#   "issue view <n> --json F [--jq|-q P]" for an issue of $FAKE_GH_LOG.issues.json builds the object gh builds for the fields F
#   (number, title, body, url, state, labels, createdAt, updatedAt, closedAt, comments; sorted keys; comments with all the fields gh exports,
#   written by $FAKE_GH_LOGIN, default foundry-owner, with viewerDidAuthor true) and prints it as compact JSON, or pipes it through `jq -rc P`.
#   "api --paginate repos/R/issues/<n>/comments… --jq P" pipes the REST comments {id, html_url, created_at, updated_at, body, user} through `jq -rc P`.
JQ_JS='const fs=require("fs"),cp=require("child_process");const [mode,log,num,fields,prog,cj]=process.argv.slice(1);
let l=[];try{l=JSON.parse(fs.readFileSync(log+".issues.json","utf8"))}catch{}
const i=l.find(x=>x.number===Number(num));if(!i)process.exit(3);
const login=process.env.FAKE_GH_LOGIN||"foundry-owner",at=i.created_at,cs=JSON.parse(cj).comments;
const sort=(x)=>Array.isArray(x)?x.map(sort):x&&typeof x==="object"?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sort(x[k])])):x;
let out;
if(mode==="view"){const all={number:i.number,title:i.title,body:i.body,url:i.html_url,state:String(i.state).toUpperCase(),labels:(i.labels||[]).map(x=>({id:"",name:x.name,description:"",color:"ededed"})),createdAt:at,updatedAt:i.updated_at||at,closedAt:i.closed_at||null,
comments:cs.map(c=>({id:"IC_"+c.url.split("-").pop(),author:{login},authorAssociation:"NONE",body:c.body,createdAt:at,includesCreatedEdit:false,isMinimized:false,minimizedReason:"",reactionGroups:[],url:c.url,viewerDidAuthor:true}))};
out={};for(const f of fields.split(",")){if(!(f in all)){console.error("Unknown JSON field: \""+f+"\"");process.exit(1)}out[f]=all[f]}out=sort(out)}
else out=cs.map(c=>({id:Number(c.url.split("-").pop()),html_url:c.url,created_at:at,updated_at:at,body:c.body,user:{login}}));
if(!prog){console.log(JSON.stringify(out));process.exit(0)}
const r=cp.spawnSync("jq",["-rc",prog],{input:JSON.stringify(out),encoding:"utf8"});process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exit(r.status===null?1:r.status)'
if [ -n "$FAKE_GH_JQ" ]; then
  jq_fields=""; jq_prog=""; prev=""
  for a in "$@"; do case "$prev" in --json) jq_fields="$a" ;; --jq|-q) jq_prog="$a" ;; esac; prev="$a"; done
  jq_comments='{"comments":[]}'
  case "$1 $2" in
    "issue view") [ -f "$FAKE_GH_LOG" ] && jq_comments=$(comments_from_log "$3" 0)
      node -e "$JQ_JS" view "$FAKE_GH_LOG" "$3" "$jq_fields" "$jq_prog" "$jq_comments"; rc=$?; [ "$rc" -ne 3 ] && exit "$rc" ;;
    "api --paginate") case "$3" in "repos/"*"/issues/"[0-9]*"/comments"*)
      n=${3#*/issues/}; n=${n%%/*}; [ -f "$FAKE_GH_LOG" ] && jq_comments=$(comments_from_log "$n" 0)
      node -e "$JQ_JS" comments "$FAKE_GH_LOG" "$n" "" "$jq_prog" "$jq_comments"; rc=$?; [ "$rc" -ne 3 ] && exit "$rc" ;; esac ;;
  esac
fi
# Repository visibility: exactly "api repos/<owner>/<name>" answers by $FAKE_GH_REPO_VISIBILITY: "private" gives {"private":true,...}, "public" gives
# {"private":false,...}; unset or "fail" prints "gh: Not Found (HTTP 404)" and exits 1.
case "$all" in
  "api repos/"*)
    vis_rest=${all#api repos/}
    case "$vis_rest" in
      */*/* | *" "*) ;;
      */*)
        case "$FAKE_GH_REPO_VISIBILITY" in
          private) echo '{"private":true,"visibility":"private"}'; exit 0 ;;
          public) echo '{"private":false,"visibility":"public"}'; exit 0 ;;
          *) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
        esac ;;
    esac ;;
esac
# Issue search (product fault stories, #1804): "api --method GET search/issues?q=…" answers the issues of $FAKE_GH_LOG.issues.json whose body
# holds the 24-hex word of q, in the repository named by "repo:<o/n>" in q (not pull requests). Without a stored issue: no items.
case "$all" in
  "api --method GET search/issues?"*)
    node -e 'const u=new URL("http://x/"+process.argv[1]);const q=u.searchParams.get("q")||"";const r=/repo:(\S+)/.exec(q);const h=/\b[0-9a-f]{24}\b/.exec(q);const f=process.env.FAKE_GH_LOG+".issues.json";const l=require("fs").existsSync(f)?JSON.parse(require("fs").readFileSync(f,"utf8")):[];console.log(JSON.stringify({total_count:0,items:l.filter((i)=>r&&h&&!i.pull_request&&i.html_url.startsWith("https://github.com/"+r[1]+"/")&&(i.body||"").includes(h[0]))}))' "${all#api --method GET }"
    exit 0 ;;
esac
# REST calls for bug stories. State: $FAKE_GH_LOG.issues.json (issues made by the POST). $FAKE_GH_FAIL_API=list|read|create|update|ci makes that call fail.
# "api repos/…/issues/<n> -X PATCH --input -" sets the title and body of that issue and logs "--- updated issue <n> (api):" with the JSON from stdin.
# $FAKE_GH_LOSE_RESPONSE=create keeps the issue and loses the answer; $FAKE_GH_AFTER_CREATE_BLOCK=<path> puts a folder at <path> after a kept create (see below).
# $FAKE_GH_FAIL_CREATE_AT=<n>: the nth create call (the count is kept in $FAKE_GH_LOG.creates) fails with $FAKE_GH_FAIL_TEXT (default "boom").
api_fail() { [ "$FAKE_GH_FAIL_API" = "$1" ] && { printf '%s\n' "${FAKE_GH_FAIL_TEXT:-boom}" >&2; exit 1; }; }
# "api repos/R/actions/runs?branch=…" (story ci-last) answers $FAKE_GH_CI_RUNS (the JSON of the runs list), or no runs when it is unset;
# $FAKE_GH_FAIL_API=ci makes it fail. A query with status=failure (story ci-failed-run) answers run 123 when $FAKE_GH_CI_RUNS is unset
# (like "run list" below).
# "run list" (the old step text) prints $FAKE_GH_RUN_IDS when it is set (also empty), else 123. "run view <id> … --json workflowName,headSha,headBranch,url"
# prints $FAKE_GH_RUN_SUMMARY (default: four lines, workflow CI); any other "run view" prints $FAKE_GH_FAILED_LOG (default: one FAIL line).
case "$all" in
  "api repos/"*"/actions/runs?"*)
    api_fail ci
    # $FAKE_GH_ACTION_RUNS (the CI watch, further down) answers per branch: leave the call to it
    if [ -n "$FAKE_GH_ACTION_RUNS" ] && [ -z "$FAKE_GH_CI_RUNS" ]; then :; else
      if [ -n "$FAKE_GH_CI_RUNS" ]; then printf '%s\n' "$FAKE_GH_CI_RUNS"
      else case "$all" in *"status=failure"*) echo '{"total_count":1,"workflow_runs":[{"id":123,"conclusion":"failure"}]}' ;; *) echo '{"total_count":0,"workflow_runs":[]}' ;; esac; fi
      exit 0
    fi ;;
  "api repos/"*"/issues -X POST --input -")
    api_fail create
    if [ -n "$FAKE_GH_FAIL_CREATE_AT" ]; then
      cn=$(($(cat "$FAKE_GH_LOG.creates" 2>/dev/null || echo 0) + 1)); echo "$cn" > "$FAKE_GH_LOG.creates"
      if [ "$cn" = "$FAKE_GH_FAIL_CREATE_AT" ]; then printf '%s\n' "${FAKE_GH_FAIL_TEXT:-boom}" >&2; exit 1; fi
    fi
    repo=${all#api repos/}; repo=${repo%%/issues*}
    created=$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const f=process.argv[1],fs=require("fs");const l=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[];const b=JSON.parse(s);const n=Math.max(100,...l.map(x=>x.number))+1;const i={number:n,state:"open",state_reason:null,title:b.title,body:b.body,labels:(b.labels||[]).map(name=>({name})),html_url:"https://github.com/"+process.argv[2]+"/issues/"+n,created_at:new Date().toISOString(),updated_at:new Date().toISOString(),closed_at:null};l.push(i);fs.writeFileSync(f,JSON.stringify(l));fs.appendFileSync(process.env.FAKE_GH_LOG,"--- created issue (api):\n"+s+"\n--- end issue\n");console.log(JSON.stringify(i))})' "$FAKE_GH_LOG.issues.json" "$repo")
    # $FAKE_GH_LOSE_RESPONSE=create: the issue is kept but the answer is lost (the call fails like a dropped connection).
    if [ "$FAKE_GH_LOSE_RESPONSE" = "create" ]; then printf 'connection lost\n' >&2; exit 1; fi
    # $FAKE_GH_AFTER_CREATE_BLOCK=<path>: after a kept create that path moves to <path>.aside and a folder takes its place (a local save that fails).
    if [ -n "$FAKE_GH_AFTER_CREATE_BLOCK" ] && [ ! -d "$FAKE_GH_AFTER_CREATE_BLOCK" ]; then
      [ -e "$FAKE_GH_AFTER_CREATE_BLOCK" ] && mv "$FAKE_GH_AFTER_CREATE_BLOCK" "$FAKE_GH_AFTER_CREATE_BLOCK.aside"
      mkdir "$FAKE_GH_AFTER_CREATE_BLOCK"
    fi
    printf '%s\n' "$created"
    exit 0 ;;
  "api repos/"*"/issues?"*)
    api_fail list
    # A real page= parameter (not the one inside per_page=): filter by state=open, sort by number (direction=desc: highest first), slice.
    # state=all: starts with the issues of $FAKE_GH_ISSUES_BY_REPO[owner/name] (from the path), else $FAKE_GH_ISSUES, in the REST shape,
    # labels=a,b does the same merge, keeps only issues that carry every label, then applies state=open.
    # a stateReason in $FAKE_GH_ISSUES becomes the REST state_reason (lower case).
    # then adds the bug issues above whose number is not there yet, unchanged (so a test can plant a malformed one).
    case "$all" in *"?page="*|*"&page="*)
      node -e 'const fs=require("fs");const f=process.argv[1];const a=process.argv[2];const q=new URLSearchParams(a.slice(a.indexOf("?")+1));
let l=process.env.FAKE_GH_BUG_ISSUES?JSON.parse(process.env.FAKE_GH_BUG_ISSUES):fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[];
// $FAKE_GH_CLI_ISSUES: the issues made by "issue create" are listed here too, in the REST shape (state lower case, author = the fake login).
if(process.env.FAKE_GH_CLI_ISSUES&&fs.existsSync(process.env.FAKE_GH_LOG+".cli-issues.json")){const rp="https://github.com/"+a.slice(6).split("/").slice(0,2).join("/")+"/issues/";const c=JSON.parse(fs.readFileSync(process.env.FAKE_GH_LOG+".cli-issues.json","utf8"));l=[...l,...c.filter(x=>x&&typeof x.url==="string"&&x.url.startsWith(rp)).map(x=>({number:x.number,title:x.title,body:x.body,labels:x.labels||[],state:String(x.state).toLowerCase(),state_reason:null,closed_at:null,created_at:"2026-01-01T00:00:00Z",html_url:x.url,user:{login:x.author||process.env.FAKE_GH_LOGIN||"foundry-owner"}}))]}
if(q.get("state")==="all"||q.get("labels")){const repo=a.slice(6).split("/").slice(0,2).join("/");let base=[];
try{const by=process.env.FAKE_GH_ISSUES_BY_REPO?JSON.parse(process.env.FAKE_GH_ISSUES_BY_REPO)[repo]:undefined;base=by!==undefined?by:JSON.parse(process.env.FAKE_GH_ISSUES||"[]")}catch(e){base=[]}
if(!Array.isArray(base))base=[];
base=base.map(x=>({number:x.number,title:x.title,body:x.body,labels:x.labels||[],state:String(x.state||"open").toLowerCase(),state_reason:x.state_reason??(x.stateReason?String(x.stateReason).toLowerCase():null),closed_at:null,created_at:x.createdAt||"2026-01-01T00:00:00Z",html_url:"https://github.com/"+repo+"/issues/"+x.number}));
const have=new Set(base.map(x=>x.number));l=[...base,...l.filter(x=>!have.has(x&&x.number))]}
if(process.env.FAKE_GH_ISSUES_PER_REPO){const pre="https://github.com/"+a.slice(6).split("/").slice(0,2).join("/")+"/issues/";l=l.filter(x=>x&&typeof x.html_url==="string"&&x.html_url.startsWith(pre))}
if(q.get("labels")){const w=q.get("labels").split(",");l=l.filter(x=>w.every(n=>(x&&Array.isArray(x.labels)?x.labels:[]).some(y=>(typeof y==="string"?y:y&&y.name)===n)))}
if(q.get("state")==="open")l=l.filter(x=>x.state==="open");
const dir=q.get("direction")==="desc"?-1:1;l=l.slice().sort((x,y)=>dir*(((x&&x.number)||0)-((y&&y.number)||0)));const pp=Number(q.get("per_page")||30),p=Number(q.get("page"));let out=l.slice((p-1)*pp,p*pp);
if(process.env.FAKE_GH_PAGES_FULL){let k=0;while(out.length<pp){k++;const n=900000+(p-1)*pp+k;out.push({number:n,title:"filler",body:"",labels:[],state:"open",state_reason:null,closed_at:null,created_at:"2026-01-01T00:00:00Z",html_url:"https://github.com/filler/filler/issues/"+n})}}
console.log(JSON.stringify(out))' "$FAKE_GH_LOG.issues.json" "$2"
      exit 0 ;;
    esac
    if [ -n "$FAKE_GH_BUG_ISSUES" ]; then printf '%s\n' "$FAKE_GH_BUG_ISSUES"
    # Like the paged form, this one keeps only the issues that carry every label of labels=a,b, and gives at most per_page of them.
    elif [ -f "$FAKE_GH_LOG.issues.json" ]; then node -e 'const q=new URLSearchParams(process.argv[2].slice(process.argv[2].indexOf("?")+1));const w=q.get("labels")?q.get("labels").split(","):[];console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).reverse().filter(x=>w.every(n=>(x&&Array.isArray(x.labels)?x.labels:[]).some(y=>(typeof y==="string"?y:y&&y.name)===n))).slice(0,Number(q.get("per_page")||30))))' "$FAKE_GH_LOG.issues.json" "$2"
    else echo '[]'; fi
    exit 0 ;;
  # Changes the title and text of an issue of $FAKE_GH_LOG.issues.json from the JSON on stdin (404 when it is not there). $FAKE_GH_FAIL_API=update fails it.
  "api repos/"*"/issues/"[0-9]*" -X PATCH --input -")
    api_fail update
    num=${all#*/issues/}; num=${num%% *}
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const f=process.argv[1],fs=require("fs");const l=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[];const i=l.find(x=>x.number===Number(process.argv[2]));if(!i){console.error("gh: Not Found (HTTP 404)");process.exit(1)}const b=JSON.parse(s);if(b.title!==undefined)i.title=b.title;if(b.body!==undefined)i.body=b.body;const now=new Date().toISOString();if(b.state!==undefined){i.state=b.state;i.state_reason=b.state_reason??(b.state==="closed"?"completed":null);i.closed_at=b.state==="closed"?now:null}i.updated_at=now;fs.writeFileSync(f,JSON.stringify(l));fs.appendFileSync(process.env.FAKE_GH_LOG,"--- "+(b.state!==undefined?"closed":"updated")+" issue "+i.number+" (api):\n"+s+"\n--- end issue\n");console.log(JSON.stringify(i))})' "$FAKE_GH_LOG.issues.json" "$num"
    exit $? ;;
  # $FAKE_GH_REPO_ISSUES (JSON {"owner/name": [RestIssue, …]}): a read of an issue of a listed repository answers from its list (404 when it is not there).
  "api repos/"*"/issues/"[0-9]*)
    api_fail read
    if [ -n "$FAKE_GH_REPO_ISSUES" ]; then
      ri_repo=${all#api repos/}; ri_repo=$(echo "$ri_repo" | cut -d/ -f1-2)
      node -e 'const m=JSON.parse(process.env.FAKE_GH_REPO_ISSUES);const l=m[process.argv[1]];if(l===undefined)process.exit(3);const i=l.find(x=>x.number===Number(process.argv[2]));if(!i){console.error("gh: Not Found (HTTP 404)");process.exit(1)}console.log(JSON.stringify(i))' "$ri_repo" "${all##*/issues/}"
      rc=$?; [ "$rc" -ne 3 ] && exit "$rc"
    fi
    node -e 'const f=process.argv[1],fs=require("fs");const l=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[];const i=l.find(x=>x.number===Number(process.argv[2]));if(!i){console.error("gh: Not Found (HTTP 404)");process.exit(1)}console.log(JSON.stringify(i))' "$FAKE_GH_LOG.issues.json" "${all##*/issues/}"
    exit $? ;;
  # A pull request by number, from $FAKE_GH_LOG.pulls.json (a list of { number, state, merged }); 404 when the number is not in it.
  "api repos/"*"/pulls/"*[!0-9]*) ;; # a sub-path of a pull request (comments, …) is not answered here
  "api repos/"*"/pulls/"[0-9]*)
    api_fail read
    # $FAKE_GH_CONTRACT: a number that pulls.json does not have is looked up among the pull requests of "pr create" (prs.json).
    node -e 'const f=process.argv[1],fs=require("fs");const l=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[];const n=Number(process.argv[2]);let p=l.find(x=>x.number===n);
if(!p&&process.env.FAKE_GH_CONTRACT&&fs.existsSync(process.argv[3])){const q=JSON.parse(fs.readFileSync(process.argv[3],"utf8")).find(x=>x.number===n);if(q){const merged=q.state==="MERGED";p={number:q.number,state:q.state==="OPEN"?"open":"closed",merged}}}
if(!p){console.error("gh: Not Found (HTTP 404)");process.exit(1)}console.log(JSON.stringify({number:p.number,state:p.state,merged:p.merged===true,merged_at:p.merged===true?"2026-01-01T00:00:00Z":null}))' "$FAKE_GH_LOG.pulls.json" "${all##*/pulls/}" "$FAKE_GH_LOG.prs.json"
    exit $? ;;
  # pull_ticket saves the comments: answers $FAKE_GH_ISSUE_COMMENTS_JSONL as it is (set, also when empty), else 404.
  "api --paginate repos/"*"/issues/"[0-9]*"/comments"*)
    if [ -n "${FAKE_GH_ISSUE_COMMENTS_JSONL+x}" ]; then printf '%s' "$FAKE_GH_ISSUE_COMMENTS_JSONL"; exit 0; fi
    echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
esac
# Main branch: "api repos/R/git/ref/heads/<branch>" answers $FAKE_GH_MAIN_SHA as the commit (404 when it is unset).
# "api repos/R/contents/.factory/release-build.yaml?ref=<sha>" answers a file when $FAKE_GH_RECIPE=1, else 404.
# $FAKE_GH_REF_FROM_REMOTE=1: instead of $FAKE_GH_MAIN_SHA, the head of that branch in $FAKE_GH_REMOTE (404 when it is not there).
case "$1 $2" in
  "api repos/"*"/git/ref/heads/"*)
    if [ -n "$FAKE_GH_REF_FROM_REMOTE" ]; then
      ref_sha=$(git --git-dir="$FAKE_GH_REMOTE" rev-parse -q --verify "refs/heads/${2##*/git/ref/heads/}^{commit}") || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
      printf '{"ref":"refs/heads/x","object":{"sha":"%s","type":"commit"}}\n' "$ref_sha"; exit 0
    fi
    if [ -z "$FAKE_GH_MAIN_SHA" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
    printf '{"ref":"refs/heads/x","object":{"sha":"%s","type":"commit"}}\n' "$FAKE_GH_MAIN_SHA"; exit 0 ;;
  "api repos/"*"/compare/"*)
    # $FAKE_GH_COMPARE_GIT=<bare repository>: the status comes from its history (identical, behind, ahead or diverged), and a
    # head or base that the repository does not have (a deleted branch) is 404. Branch names are not percent-decoded here.
    if [ -n "$FAKE_GH_COMPARE_GIT" ]; then
      spec="${2##*/compare/}"; spec="${spec%%\?*}"; cbase="${spec%%...*}"; chead="${spec#*...}"
      hs=$(git --git-dir="$FAKE_GH_COMPARE_GIT" rev-parse -q --verify "refs/heads/$chead^{commit}" 2>/dev/null || git --git-dir="$FAKE_GH_COMPARE_GIT" rev-parse -q --verify "$chead^{commit}" 2>/dev/null)
      bs=$(git --git-dir="$FAKE_GH_COMPARE_GIT" rev-parse -q --verify "refs/heads/$cbase^{commit}" 2>/dev/null)
      [ -n "$hs" ] && [ -n "$bs" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
      if [ "$hs" = "$bs" ]; then st=identical
      elif git --git-dir="$FAKE_GH_COMPARE_GIT" merge-base --is-ancestor "$hs" "$bs"; then st=behind
      elif git --git-dir="$FAKE_GH_COMPARE_GIT" merge-base --is-ancestor "$bs" "$hs"; then st=ahead
      else st=diverged; fi
      printf '{"status":"%s"}\n' "$st"; exit 0
    fi
    # Commits between two ids: $FAKE_GH_COMPARE (JSON) or an empty result.
    if [ -n "$FAKE_GH_COMPARE" ]; then printf '%s\n' "$FAKE_GH_COMPARE"; else echo '{"commits":[],"total_commits":0}'; fi; exit 0 ;;
  "api repos/"*"/contents/.factory/release-build.yaml?ref="*)
    if [ "$FAKE_GH_RECIPE" != 1 ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
    echo '{"type":"file","path":".factory/release-build.yaml"}'; exit 0 ;;
  # "api repos/R/contents/<path>[?ref=<branch>]": a file when $FAKE_GH_FILES (a JSON list of "<branch>:<path>", `default` without ?ref=) holds the decoded ref and path,
  # a directory (a JSON list, as the real API answers) when $FAKE_GH_DIRS holds it the same way, else 404.
  "api repos/"*"/contents/"*)
    # Percent decoding in awk: sh on Linux (dash) has no ${x//a/b} and no \x in printf.
    decode() { printf '%s' "$1" | LC_ALL=C awk '{ s=$0; o=""; h="0123456789abcdef"; while (match(s, /%[0-9A-Fa-f][0-9A-Fa-f]/)) { c=tolower(substr(s,RSTART+1,2)); o=o substr(s,1,RSTART-1) sprintf("%c", (index(h,substr(c,1,1))-1)*16 + index(h,substr(c,2,1))-1); s=substr(s,RSTART+3) } printf "%s%s", o, s }'; }
    url="${2#*/contents/}"; cpath="${url%%\?*}"; cref=default
    case "$url" in *"?ref="*) cref="${url#*\?ref=}" ;; esac
    cpath=$(decode "$cpath"); cref=$(decode "$cref")
    case "${FAKE_GH_DIRS:-[]}" in
      *"\"$cref:$cpath\""*) echo '[{"type":"file","path":"x"}]'; exit 0 ;;
    esac
    case "${FAKE_GH_FILES:-[]}" in
      *"\"$cref:$cpath\""*) printf '{"type":"file","path":"%s"}\n' "$cpath"; exit 0 ;;
    esac
    echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
esac
# Open pull requests (src/bot-prs.ts): "api repos/R/pulls?state=open…" answers $FAKE_GH_OPEN_PULLS (a JSON list), default [].
case "$1 $2" in
  "api repos/"*"/pulls?state=open"*) printf '%s\n' "${FAKE_GH_OPEN_PULLS:-[]}"; exit 0 ;;
esac
# Deployments (src/environments/read.ts): $FAKE_GH_DEPLOYMENTS is JSON {"owner/name": {"<environment>": [{ id, sha, created_at, statuses: [{ state,
# created_at, environment_url }] }, …newest first]}}. "api repos/R/deployments?environment=E&per_page=N&page=P" answers page P without the
# statuses; "api repos/R/deployments/<id>/statuses?per_page=N" answers the first N statuses of that deployment, or 404 ("statuses": "fail" on the
# deployment: a server error). Unset: no deployments.
case "$1 $2" in
  "api repos/"*"/deployments/"[0-9]*"/statuses?"*)
    node -e 'const [p,s]=process.argv[1].split("?");const q=new URLSearchParams(s);const m=/^repos\/(.+)\/deployments\/(\d+)\/statuses$/.exec(p);const all=JSON.parse(process.env.FAKE_GH_DEPLOYMENTS||"{}")[m[1]]||{};let f;for(const l of Object.values(all))for(const d of l)if(String(d.id)===m[2])f=d;if(!f){console.error("gh: Not Found (HTTP 404)");process.exit(1)}if(f.statuses==="fail"){console.error("gh: Server Error (HTTP 500)");process.exit(1)}console.log(JSON.stringify((f.statuses||[]).slice(0,+q.get("per_page")||30)))' "$2"; exit $? ;;
  "api repos/"*"/deployments?"*)
    node -e 'const [p,s]=process.argv[1].split("?");const q=new URLSearchParams(s);const r=p.slice(6,-12);const l=(JSON.parse(process.env.FAKE_GH_DEPLOYMENTS||"{}")[r]||{})[q.get("environment")]||[];const n=+q.get("per_page")||30;const i=((+q.get("page")||1)-1)*n;console.log(JSON.stringify(l.slice(i,i+n).map(({statuses,...d})=>d)))' "$2"; exit $? ;;
esac
# GitHub Actions (src/ci-watch.ts): "api repos/R/actions/runs?branch=B…" answers from $FAKE_GH_ACTION_RUNS (JSON {"branch": [runs]}), else no runs;
# ".../actions/runs/<id>/jobs" answers $FAKE_GH_ACTION_JOBS (default {"jobs":[]}); ".../actions/jobs/<id>/logs" prints $FAKE_GH_JOB_LOG, else 404.
# "api repos/R/actions/workflows/<file>/runs?…&per_page=N&page=P" (src/monitor/incident-check.ts) answers page P from $FAKE_GH_WORKFLOW_RUNS
# (JSON {"<file>": [runs, newest first]}), else no runs.
# Deploys (src/environments/deploy.ts): "api repos/R/actions/workflows/<file>/dispatches -X POST … --input -" appends the JSON of stdin as one line to
# $FAKE_GH_LOG.dispatches and answers {workflow_run_id, run_url, html_url} with the id $FAKE_GH_DISPATCH_RUN_ID (default 4242), or with nothing
# when $FAKE_GH_DISPATCH_NO_RUN is set. It fails through $FAKE_GH_FAIL_ON=dispatches and $FAKE_GH_FAIL_TEXT like any call.
# "api repos/R/actions/runs/<id> --method GET" answers the run with that id from the lists of $FAKE_GH_WORKFLOW_RUNS (else the answer below).
case "$1 $2" in
  "api repos/"*"/actions/workflows/"*"/dispatches")
    cat >> "$FAKE_GH_LOG.dispatches"; echo >> "$FAKE_GH_LOG.dispatches"
    if [ -n "${FAKE_GH_DISPATCH_NO_RUN:-}" ]; then exit 0; fi
    did=${FAKE_GH_DISPATCH_RUN_ID:-4242}; drepo=${2#repos/}; drepo=${drepo%%/actions/*}
    printf '{"workflow_run_id":%s,"run_url":"https://api.github.com/repos/%s/actions/runs/%s","html_url":"https://github.com/%s/actions/runs/%s"}\n' "$did" "$drepo" "$did" "$drepo" "$did"; exit 0 ;;
  "api repos/"*"/actions/workflows/"*"/runs?"*)
    if [ -z "${FAKE_GH_WORKFLOW_RUNS:-}" ]; then echo '{"total_count":0,"workflow_runs":[]}'; exit 0; fi
    node -e 'const [p,s]=process.argv[1].split("?");const q=new URLSearchParams(s);const f=p.split("workflows/")[1].split("/")[0];const l=JSON.parse(process.env.FAKE_GH_WORKFLOW_RUNS)[f]||[];const n=+q.get("per_page")||30;const i=((+q.get("page")||1)-1)*n;console.log(JSON.stringify({total_count:l.length,workflow_runs:l.slice(i,i+n)}))' "$2"; exit $? ;;
  "api repos/"*"/actions/runs?"*)
    if [ -z "${FAKE_GH_ACTION_RUNS:-}" ]; then echo '{"total_count":0,"workflow_runs":[]}'; exit 0; fi
    node -e 'const b=new URLSearchParams(process.argv[1].split("?")[1]).get("branch");const l=JSON.parse(process.env.FAKE_GH_ACTION_RUNS)[b]||[];console.log(JSON.stringify({total_count:l.length,workflow_runs:l}))' "$2"; exit $? ;;
  # "actions/runs/<id>/artifacts?…" (src/environments/deploy-github.ts) prints $FAKE_GH_RUN_ARTIFACTS, else {"total_count":0,"artifacts":[]}; fails through $FAKE_GH_FAIL_ON=artifacts.
  "api repos/"*"/actions/runs/"[0-9]*"/artifacts?"*)
    if [ -n "${FAKE_GH_RUN_ARTIFACTS:-}" ]; then printf '%s\n' "$FAKE_GH_RUN_ARTIFACTS"; else echo '{"total_count":0,"artifacts":[]}'; fi; exit 0 ;;
  "api repos/"*"/actions/runs/"[0-9]*"/jobs"*)
    if [ -n "${FAKE_GH_ACTION_JOBS:-}" ]; then printf '%s\n' "$FAKE_GH_ACTION_JOBS"; else echo '{"jobs":[]}'; fi; exit 0 ;;
  "api repos/"*"/actions/jobs/"[0-9]*"/logs")
    if [ -z "${FAKE_GH_JOB_LOG:-}" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
    printf '%s\n' "$FAKE_GH_JOB_LOG"; exit 0 ;;
  # "actions/runs/<id>/logs" (the log of a whole run) answers $FAKE_GH_RUN_LOG, else 404; "actions/runs/<id>" answers {"id": <id>, "conclusion": "failure"}.
  "api repos/"*"/actions/runs/"[0-9]*"/logs")
    if [ -z "${FAKE_GH_RUN_LOG:-}" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
    printf '%s\n' "$FAKE_GH_RUN_LOG"; exit 0 ;;
  "api repos/"*"/actions/runs/"[0-9]*)
    if [ -n "${FAKE_GH_WORKFLOW_RUNS:-}" ]; then
      node -e 'const id=+process.argv[1].split("/actions/runs/")[1];const r=Object.values(JSON.parse(process.env.FAKE_GH_WORKFLOW_RUNS)).flat().find(x=>x&&x.id===id);if(!r)process.exit(3);console.log(JSON.stringify(r))' "$2" && exit 0
      echo "gh: Not Found (HTTP 404)" >&2; exit 1
    fi
    id=${2##*/actions/runs/}; printf '{"id":%s,"conclusion":"failure"}\n' "$id"; exit 0 ;;
esac
# Releases. State: $FAKE_GH_LOG.releases.json, a list of { id, tag_name, draft, prerelease, created_at, body, html_url, upload_url, name, target_commitish,
# assets: [{ id, name, size, text? }] } (a test may write it first). Calls: "api --paginate repos/R/releases?per_page=100 --jq …" (one compact JSON line per
# release, ordered by $FAKE_GH_RELEASE_ORDER: newest (default), oldest or reverse-id), "api repos/R/releases/<id>" (404 when unknown), "api -X POST repos/R/releases
# -f/-F fields", "api -X DELETE repos/R/releases/<id>" and ".../releases/assets/<id>", and "api -X POST https://uploads.github.com/repos/R/releases/<id>/assets?name=X
# --input <file>" (an existing name: 422 already_exists). "release list|view|create|upload|delete" work on the same state; like the real gh, view, upload and delete
# find a tag among the PUBLISHED releases only. $FAKE_GH_FAIL_API=release-list|release-upload|release-delete makes that call fail.
# "api repos/R/releases/latest" answers {"tag_name": T, "draft": false, "prerelease": false} with T from $FAKE_GH_LATEST_RELEASES (JSON {"owner/name": "v4.2.0"}); an unknown
# repository gives "gh: Not Found (HTTP 404)" and exit 1. "api repos/R/commits/TAG --jq .sha" prints the SHA in $FAKE_GH_TAG_SHAS (JSON {"owner/name@TAG": "<40 hex>"}), else 404.
# $FAKE_GH_FAIL_API=release-latest|commit makes those calls fail.
# "api -X PATCH repos/R/releases/assets/<id> -f name=X -f label=" renames an asset (and sets its label) and answers {id,name,size,label,state} (422 already_exists when the release has that name;
# $FAKE_GH_FAIL_API=release-rename makes it fail). An upload with "&label=L" keeps the label and the answer shows it.
REL_JS='const fs=require("fs");const f=process.argv[1];const a=process.argv.slice(2);
const load=()=>fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[];const save=(l)=>fs.writeFileSync(f,JSON.stringify(l,null,1));
const die=(m,c)=>{console.error(m);process.exit(c||1)};const failOn=(n)=>{if(process.env.FAKE_GH_FAIL_API===n)die(process.env.FAKE_GH_FAIL_TEXT||"boom")};
const l=load();const nextId=()=>Math.max(999,...l.map((x)=>x.id))+1;const nextAsset=()=>Math.max(4999,...l.flatMap((x)=>x.assets.map((y)=>y.id)))+1;
const stamp=()=>{const newest=Math.max(0,...l.map((x)=>Date.parse(x.created_at)));return new Date(Math.max(Date.now(),newest+1000)).toISOString()};
const view=(r)=>({id:r.id,tag_name:r.tag_name,draft:r.draft,prerelease:r.prerelease,created_at:r.created_at,html_url:r.html_url,upload_url:r.upload_url,body:r.body,assets:r.assets.map((x)=>({id:x.id,name:x.name,size:x.size,...(x.label!==undefined?{label:x.label}:{}),...(x.state!==undefined?{state:x.state}:{})}))});
const mk=(repo,o)=>{const id=nextId();const r={id,tag_name:o.tag,name:o.name||o.tag,target_commitish:o.target||"",draft:o.draft,prerelease:o.prerelease,created_at:stamp(),body:o.body||"",
 html_url:"https://github.com/"+repo+"/releases/tag/"+(o.draft?"untagged-"+id:o.tag),upload_url:"https://uploads.github.com/repos/"+repo+"/releases/"+id+"/assets{?name,label}",assets:[]};l.push(r);return r};
const addAsset=(r,name,file)=>{const st=fs.statSync(file);const x={id:nextAsset(),name,size:st.size};if(st.size<100000)x.text=fs.readFileSync(file,"utf8");r.assets.push(x);return x};
if(a[0]==="release"){const sub=a[1];const pos=[];const flags={};const files=[];
 for(let i=2;i<a.length;i++){const x=a[i];if(x==="--target"||x==="--notes"||x==="--title"||x==="-t"||x==="-n"||x==="--repo"||x==="-R"){flags[x]=a[++i]}else if(x.startsWith("-"))flags[x]=true;else pos.push(x)}
 const repo=flags["--repo"]||flags["-R"]||"owner/repo";
 if(sub==="list"){failOn("release-list");for(const r of l)console.log([r.name||r.tag_name,r.draft?"Draft":r.prerelease?"Pre-release":"Latest",r.tag_name,r.created_at].join("\t"));process.exit(0)}
 if(sub==="create"){const r=mk(repo,{tag:pos[0],draft:!!flags["--draft"],prerelease:!!flags["--prerelease"],target:flags["--target"],body:flags["--notes"],name:flags["--title"]});
  for(const p of pos.slice(1))addAsset(r,p.split("/").pop(),p);save(l);console.log(r.html_url);process.exit(0)}
 const pub=l.find((r)=>!r.draft&&r.tag_name===pos[0]);if(!pub)die("release not found");
 if(sub==="view"){console.log("title:\t"+pub.name+"\ntag:\t"+pub.tag_name+"\nurl:\t"+pub.html_url);process.exit(0)}
 if(sub==="upload"){failOn("release-upload");for(const p of pos.slice(1)){const name=p.split("/").pop();const old=pub.assets.findIndex((x)=>x.name===name);
   if(old>=0){if(!flags["--clobber"])die("a release asset named "+name+" already exists");pub.assets.splice(old,1)}addAsset(pub,name,p)}save(l);process.exit(0)}
 if(sub==="delete"){failOn("release-delete");save(l.filter((r)=>r!==pub));process.exit(0)}
 process.exit(99)}
let method="GET",path="",paginate=false,input="";const fields={};
for(let i=1;i<a.length;i++){const x=a[i];if(x==="-X")method=a[++i];else if(x==="-f"||x==="-F"){const kv=a[++i];const k=kv.indexOf("=");fields[kv.slice(0,k)]=kv.slice(k+1)}
 else if(x==="--paginate")paginate=true;else if(x==="--jq"||x==="-H"||x==="--hostname")i++;else if(x==="--input")input=a[++i];else path=x}
if(Object.keys(fields).length&&method==="GET")method="POST";
let m;const nf=()=>die("gh: Not Found (HTTP 404)");
if(m=/^https:\/\/uploads\.github\.com\/repos\/([^/]+\/[^/]+)\/releases\/(\d+)\/assets\?(.*)$/.exec(path)){failOn("release-upload");
 const r=l.find((x)=>x.id===Number(m[2]));if(!r)nf();const name=new URLSearchParams(m[3]).get("name");
 if(!input||!fs.existsSync(input))die("gh: no such file: "+input);
 if(r.assets.some((x)=>x.name===name))die("gh: Validation Failed (HTTP 422)\n{\"errors\":[{\"code\":\"already_exists\",\"field\":\"name\"}]}");
 const x=addAsset(r,name,input);const label=new URLSearchParams(m[3]).get("label");if(label!==null)x.label=label;save(l);console.log(JSON.stringify({id:x.id,name:x.name,size:x.size,label:x.label===undefined?"":x.label,state:"uploaded"}));process.exit(0)}
if(m=/^repos\/([^/]+\/[^/]+)\/releases\?per_page=100$/.exec(path)){failOn("release-list");const order=process.env.FAKE_GH_RELEASE_ORDER||"newest";
 const s=l.slice().sort((x,y)=>order==="oldest"?Date.parse(x.created_at)-Date.parse(y.created_at):order==="reverse-id"?y.id-x.id:Date.parse(y.created_at)-Date.parse(x.created_at));
 for(const r of s)console.log(JSON.stringify(view(r)));process.exit(0)}
if(m=/^repos\/([^/]+\/[^/]+)\/releases$/.exec(path)){if(method!=="POST")process.exit(99);
 const r=mk(m[1],{tag:fields.tag_name,name:fields.name,target:fields.target_commitish,body:fields.body,draft:fields.draft==="true",prerelease:fields.prerelease==="true"});save(l);console.log(JSON.stringify(view(r)));process.exit(0)}
if((m=/^repos\/([^/]+\/[^/]+)\/releases\/assets\/(\d+)$/.exec(path))&&method==="PATCH"){failOn("release-rename");
 const r=l.find((x)=>x.assets.some((y)=>y.id===Number(m[2])));if(!r)nf();const y=r.assets.find((z)=>z.id===Number(m[2]));
 if(r.assets.some((z)=>z!==y&&z.name===fields.name))die("gh: Validation Failed (HTTP 422)\n{\"errors\":[{\"code\":\"already_exists\",\"field\":\"name\"}]}");
 y.name=fields.name;if(fields.label!==undefined)y.label=fields.label;save(l);console.log(JSON.stringify({id:y.id,name:y.name,size:y.size,label:y.label===undefined?"":y.label,state:"uploaded"}));process.exit(0)}
if(m=/^repos\/([^/]+\/[^/]+)\/releases\/assets\/(\d+)$/.exec(path)){if(method!=="DELETE")process.exit(99);failOn("release-delete");
 const r=l.find((x)=>x.assets.some((y)=>y.id===Number(m[2])));if(!r)nf();r.assets=r.assets.filter((y)=>y.id!==Number(m[2]));save(l);process.exit(0)}
if(m=/^repos\/([^/]+\/[^/]+)\/releases\/(\d+)$/.exec(path)){const r=l.find((x)=>x.id===Number(m[2]));
 if(method==="DELETE"){failOn("release-delete");if(!r)nf();save(l.filter((x)=>x!==r));process.exit(0)}
 if(method!=="GET")process.exit(99);if(!r)nf();console.log(JSON.stringify(view(r)));process.exit(0)}
if(m=/^repos\/([^/]+\/[^/]+)\/releases\/latest$/.exec(path)){failOn("release-latest");const t=JSON.parse(process.env.FAKE_GH_LATEST_RELEASES||"{}")[m[1]];if(!t)nf();
 console.log(JSON.stringify({tag_name:t,draft:false,prerelease:false}));process.exit(0)}
if(m=/^repos\/([^/]+\/[^/]+)\/commits\/([^/]+)$/.exec(path)){failOn("commit");const s=JSON.parse(process.env.FAKE_GH_TAG_SHAS||"{}")[m[1]+"@"+m[2]];if(!s)nf();console.log(s);process.exit(0)}
process.exit(99)'
case "$all" in "release "*|"api "*"releases"*|"api repos/"*"/commits/"*)
  node -e "$REL_JS" "$FAKE_GH_LOG.releases.json" "$@"; rc=$?
  [ "$rc" -ne 99 ] && exit "$rc" ;;
esac
# $FAKE_GH_STORIES=1: the issues made by the REST POST (bug stories) are real to "issue list/view/close" too. Without it, nothing here runs.
# list: $FAKE_GH_ISSUES plus the open stories with the --label; view/close: for a number found in $FAKE_GH_LOG.issues.json.
STORY_JS='const fs=require("fs"),f=process.argv[1],[mode,...a]=process.argv.slice(2);const l=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[];const i=l.find(x=>x.number===Number(a[0]));
if(mode==="has")process.exit(i?0:1);
if(mode==="list"){const base=JSON.parse(process.env.FAKE_GH_ISSUES||"[]");const extra=l.filter(x=>x.state==="open"&&x.labels.some(y=>y.name===a[0])).map(x=>({number:x.number,title:x.title,body:x.body,labels:x.labels,createdAt:x.created_at,state:"OPEN"}));console.log(JSON.stringify([...base,...extra]))}
if(mode==="labels")console.log(i.labels.map(y=>y.name).join("\n"));
if(mode==="title")console.log(i.title);
if(mode==="text")console.log("# #"+i.number+": "+i.title+"\n"+i.html_url+"\nLabels: "+i.labels.map(y=>y.name).join(", ")+"\n\n"+i.body);
if(mode==="body")console.log(i.body);
if(mode==="close"){i.state="closed";i.state_reason=a[1]||"completed";i.closed_at=new Date().toISOString();fs.writeFileSync(f,JSON.stringify(l))}'
story() { node -e "$STORY_JS" "$FAKE_GH_LOG.issues.json" "$@"; }
if [ -n "$FAKE_GH_STORIES" ]; then
  if [ -n "$FAKE_GH_CONTRACT" ]; then
    case "$1 $2" in "issue view"|"issue comment"|"issue edit"|"issue close")
      if ! story has "$3" 2>/dev/null; then echo "GraphQL: Could not resolve to an Issue with the number of $3. (repository.issue)" >&2; exit 1; fi ;;
    esac
  fi
  case "$1 $2" in
    "issue list") case "$*" in *"--state closed"*|*"--search"*) ;;
      *) lab=""; prev=""; for a in "$@"; do [ "$prev" = "--label" ] && lab="$a"; prev="$a"; done
         story list "$lab"; exit 0 ;; esac ;;
    "issue view") if story has "$3" 2>/dev/null; then
      case "$*" in *"--json labels --jq"*) story labels "$3"; exit 0 ;; *"-q .title"*) story title "$3"; exit 0 ;;
        *"--json number,title,body"*) story text "$3"; exit 0 ;; # pull_ticket (its jq would build this text)
        *"--json body --jq .body"*) story body "$3"; exit 0 ;;
        *"--json"*) ;; *) story text "$3"; exit 0 ;; esac; fi ;;
    "issue close") if story has "$3" 2>/dev/null; then
      reason=completed; prev=""; for a in "$@"; do [ "$prev" = "--reason" ] && reason="$a"; prev="$a"; done
      story close "$3" "$reason"; exit 0; fi ;;
  esac
fi
# "api graphql --input -": issue states. Answers every alias i<N> from $FAKE_GH_FRESH, else $FAKE_GH_ISSUES_BY_REPO[owner/name], else $FAKE_GH_ISSUES; default OPEN.
# $FAKE_GH_GRAPHQL_MISSING="7 9": those aliases are null with a NOT_FOUND error, as gh prints it (exit 1). $FAKE_GH_GRAPHQL_MAX=<n>: a query with more aliases is refused.
# $FAKE_GH_GRAPHQL_FAIL_AFTER=<n>: the calls after the first n fail. $FAKE_GH_GRAPHQL_LOG=<file>: every request body (query and variables) is appended there, one JSON per line.
# "pr close <n|url>" appends its argument to $FAKE_GH_LOG.prclosed.
# "pr create" records the author of the PR: $FAKE_GH_PR_AUTHOR (another account got there first), else $FAKE_GH_LOGIN, default foundry-owner.
# "api graphql … {viewerDidAuthor}": did the acting account write the issue? Prints $FAKE_GH_ISSUE_MINE (default true); "fail" exits 1.
case "$all" in "api graphql"*"{viewerDidAuthor}"*)
  if [ "$FAKE_GH_ISSUE_MINE" = fail ]; then echo "gh: HTTP 502" >&2; exit 1; fi
  echo "${FAKE_GH_ISSUE_MINE-true}"; exit 0 ;;
esac
# "api graphql … editor{login} …": the author and last editor of an issue, as "<author> <editor>".
# $FAKE_GH_ISSUE_AUTHOR (default foundry-owner; "fail" = the call prints an error on stdout and fails with HTTP 502), $FAKE_GH_ISSUE_EDITOR (default none).
# An Issue has no field lastEditedBy: like GitHub, the fake answers it with the error (on stdout too) and exit 1.
case "$all" in "api graphql"*lastEditedBy*)
  echo "Field 'lastEditedBy' doesn't exist on type 'Issue'"; echo "gh: Field 'lastEditedBy' doesn't exist on type 'Issue'" >&2; exit 1 ;;
esac
case "$all" in "api graphql"*"editor{login}"*)
  if [ "$FAKE_GH_ISSUE_AUTHOR" = fail ]; then echo "Field does not exist on type"; echo "gh: HTTP 502" >&2; exit 1; fi
  echo "${FAKE_GH_ISSUE_AUTHOR-foundry-owner} ${FAKE_GH_ISSUE_EDITOR}"; exit 0 ;;
esac
case "$all" in "api graphql"*)
  gn=$(($(cat "$FAKE_GH_LOG.graphql" 2>/dev/null || echo 0) + 1)); echo "$gn" > "$FAKE_GH_LOG.graphql"
  if [ -n "$FAKE_GH_GRAPHQL_FAIL_AFTER" ] && [ "$gn" -gt "$FAKE_GH_GRAPHQL_FAIL_AFTER" ]; then echo "gh: HTTP 502" >&2; exit 1; fi
  node -e '
    const input = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const e = process.env, q = input.query || "", v = input.variables || {};
    if (e.FAKE_GH_GRAPHQL_LOG) require("fs").appendFileSync(e.FAKE_GH_GRAPHQL_LOG, JSON.stringify(input) + "\n");
    const aliases = [...q.matchAll(/i(\d+): issue\(number: (\d+)\)/g)];
    if (e.FAKE_GH_GRAPHQL_MAX && aliases.length > Number(e.FAKE_GH_GRAPHQL_MAX)) { console.error("gh: query too large"); process.exit(1); }
    let list;
    if (e.FAKE_GH_ISSUES_BY_REPO) list = JSON.parse(e.FAKE_GH_ISSUES_BY_REPO)[v.owner + "/" + v.name] || [];
    else list = JSON.parse(e.FAKE_GH_FRESH || e.FAKE_GH_ISSUES || "[]");
    const missing = (e.FAKE_GH_GRAPHQL_MISSING || "").split(/\s+/).filter(Boolean);
    const repository = {}, errors = [];
    for (const m of aliases) {
      const n = Number(m[2]);
      if (missing.includes(String(n))) { repository["i" + n] = null; errors.push({ type: "NOT_FOUND", path: ["repository", "i" + n], message: "Could not resolve to an Issue with the number of " + n + "." }); continue; }
      const found = list.find((x) => x.number === n);
      let state = found && found.state;
      let made;
      if (!found && e.FAKE_GH_STORIES) { try { made = JSON.parse(require("fs").readFileSync(e.FAKE_GH_LOG + ".issues.json", "utf8")).find((x) => x.number === n); if (made) state = made.state; } catch {} }
      if (!found && !made && e.FAKE_GH_CONTRACT) { repository["i" + n] = null; errors.push({ type: "NOT_FOUND", path: ["repository", "i" + n], message: "Could not resolve to an Issue with the number of " + n + "." }); continue; }
      repository["i" + n] = { state: String(state || "OPEN").toUpperCase() };
    }
    const body = { data: { repository } };
    if (errors.length) { body.errors = errors; console.log(JSON.stringify(body)); console.error("gh: Could not resolve to an Issue"); process.exit(1); }
    console.log(JSON.stringify(body));
  '
  exit $? ;;
esac
# "api repos/<o>/<n>/labels?…": the label names, one per line, from $FAKE_GH_LOG.labels (nothing when the file is not there).
case "$all" in "api repos/"*"/labels?"*) cat "$FAKE_GH_LOG.labels" 2>/dev/null; exit 0 ;; esac
# "api repos/<o>/<n>/commits/<sha>/check-runs…": the JSON in $FAKE_GH_CHECK_RUNS (e.g. {"check_runs":[{"name":"build","status":"completed","conclusion":"success"}]}), else {"check_runs":[]}.
case "$all" in "api repos/"*"/commits/"*"/check-runs"*)
  if [ -n "${FAKE_GH_CHECK_RUNS:-}" ]; then printf '%s\n' "$FAKE_GH_CHECK_RUNS"; else printf '%s\n' '{"check_runs":[]}'; fi; exit 0 ;;
esac
case "$all" in "api rate_limit") if [ -n "$FAKE_GH_RATE_LIMIT" ]; then printf '%s\n' "$FAKE_GH_RATE_LIMIT"; else echo '{"resources":{}}'; fi; exit 0 ;; esac
case "$1 $2" in
  "repo view")
    case "$*" in
      *"--json name") # "repo view <owner/name> --json name": does the repository exist? (see the header)
        if [ "$FAKE_GH_VIEW_ERROR" = 1 ]; then echo "HTTP 401: Bad credentials (https://api.github.com/graphql)" >&2; exit 1; fi
        if [ "$FAKE_GH_REPO_EXISTS" = 1 ] || grep -qxF "$3" "$FAKE_GH_LOG.repos" 2>/dev/null; then echo "{\"name\":\"${3#*/}\"}"
        else echo "GraphQL: Could not resolve to a Repository with the name '$3'. (repository)" >&2; exit 1; fi ;;
      *--jq*|*nameWithOwner*) echo "repo: owner/repo"; echo "default branch: main" ;;
      *defaultBranchRef*) echo '{"defaultBranchRef":{"name":"main"}}' ;;
      *) echo "repo: owner/repo" ;;
    esac ;;
  "issue view")
    case "$*" in
      # "issue view <n> --repo R --json number,state,stateReason" (tools/waits-for, a wait on an issue of another repository):
      # from $FAKE_GH_REPO_ISSUES[R] (RestIssue form) as {number, state (upper-case), stateReason (upper-case or "")};
      # a missing repository or issue: "Could not resolve to an Issue", exit 1. $FAKE_GH_CROSS_VIEW_ERROR=1: HTTP 403, exit 1.
      *"--json number,state,stateReason"*)
        if [ "$FAKE_GH_CROSS_VIEW_ERROR" = 1 ]; then echo "HTTP 403: Resource not accessible by integration" >&2; exit 1; fi
        node -e 'const m=JSON.parse(process.env.FAKE_GH_REPO_ISSUES||"{}");const l=m[process.argv[1]]||[];const i=l.find(x=>x.number===Number(process.argv[2]));if(!i){console.error("GraphQL: Could not resolve to an Issue with the number of "+process.argv[2]+". (repository.issue)");process.exit(1)}console.log(JSON.stringify({number:i.number,state:String(i.state||"open").toUpperCase(),stateReason:i.state_reason?String(i.state_reason).toUpperCase():""}))' "$fake_repo" "$3" || exit 1 ;;
      *"--json body,number,title,updatedAt"*) if [ -n "$FAKE_GH_ISSUE_JSON" ]; then printf '%s\n' "$FAKE_GH_ISSUE_JSON"; else echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi ;;
      *"--json comments --jq"*) if [ -n "${FAKE_GH_FOUNDRY_COMMENTS_JSON+x}" ]; then printf '%s' "$FAKE_GH_FOUNDRY_COMMENTS_JSON"; else echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi ;;
      *"--json number,title,state,body"*) node -e 'const fs=require("fs");const [n,repo,f,cf]=process.argv.slice(1);const l=JSON.parse(process.env.FAKE_GH_VIEW_ISSUES||process.env.FAKE_GH_ISSUES||"[]");const i=l.find(x=>x.number===Number(n));
if(!i){console.error("GraphQL: Could not resolve to an Issue with the number of "+n+". (repository.issue)");process.exit(1)}
const m=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};const k=repo+"#"+n;
console.log(JSON.stringify({number:i.number,title:i.title,state:(fs.existsSync(cf)&&fs.readFileSync(cf,"utf8").split("\n").includes(n))?"CLOSED":String(i.state||"OPEN").toUpperCase(),...(process.argv[5].includes(",labels")?{labels:i.labels||[]}:{}),body:k in m?m[k]:(i.body||"")}))' "$3" "$fake_repo" "$FAKE_GH_LOG.issue-bodies.json" "$FAKE_GH_LOG.closed" "$*" || exit 1 ;;
      *"-q .title"*) echo "Add a feature" ;;
      *"--json labels --jq"*) [ -n "$FAKE_GH_FAIL_LABELS" ] && { echo boom >&2; exit 1; }; printf '%s\n' ${FAKE_GH_ISSUE_LABELS:-} ;;
      *"--json state") node -e 'const n=Number(process.argv[1]);const l=JSON.parse(process.env.FAKE_GH_FRESH||process.env.FAKE_GH_ISSUES||"[]");const i=l.find(x=>x.number===n)||{state:"OPEN"};console.log(JSON.stringify({state:i.state||"OPEN"}))' "$3" ;;
      *"--json state,labels"*) node -e 'const n=Number(process.argv[1]);const l=JSON.parse(process.env.FAKE_GH_FRESH||process.env.FAKE_GH_ISSUES||"[]");const i=l.find(x=>x.number===n)||{state:"OPEN",labels:[]};console.log(JSON.stringify({state:i.state||"OPEN",labels:i.labels||[]}))' "$3" ;;
      *"--json title,body,labels,comments"*) c=${FAKE_GH_PARENT:-}; [ -n "$c" ] || c='{"title":"Add a feature","body":"**Epic:** Updates\n\nPlease add feature.txt","labels":[{"name":"enhancement"},{"name":"Factory_go"},{"name":"Factory_working"}],"comments":[]}'; printf '%s' "$c" ;;
      *"--json comments,labels"*) c=""
         if [ -n "$FAKE_GH_COMMENTS_BY_ISSUE" ]; then c=$(node -e 'const v=JSON.parse(process.env.FAKE_GH_COMMENTS_BY_ISSUE)[process.argv[1]];if(v)console.log(JSON.stringify(v))' "$fake_repo#$3"); fi
         [ -n "$c" ] || c=${FAKE_GH_COMMENTS:-}
         # FAKE_GH_COMMENTS_FROM_LOG=1: the comments of issue <n> as logged by "issue comment" (numbered like the printed #issuecomment-<n>), minus deleted ones.
         if [ -z "$c" ] && [ -n "$FAKE_GH_COMMENTS_FROM_LOG" ] && [ -f "$FAKE_GH_LOG" ]; then c=$(comments_from_log "$3" 1); fi
         if [ -n "$FAKE_GH_COMMENTS_PLUS_LOG" ] && [ -f "$FAKE_GH_LOG" ]; then c=$(node -e 'const a=JSON.parse(process.argv[1]||"{}"),b=JSON.parse(process.argv[2]);console.log(JSON.stringify(Object.assign({},a,{comments:(a.comments||[]).concat(b.comments),labels:a.labels||b.labels})))' "${FAKE_GH_COMMENTS:-}" "$(comments_from_log "$3" 1)"); fi
         [ -n "$c" ] || c='{"comments":[]}'; printf '%s' "$c" ;;
      *"--json state"*) echo "${FAKE_GH_ISSUE_STATE:-OPEN}" ;;
      # FAKE_GH_ISSUE_BODIES: JSON {"<number>": "<body>"}; the body replaces "Please add feature.txt" for that issue (the pull_ticket text).
      *"--json body --jq .body"*) node -e 'const v=JSON.parse(process.env.FAKE_GH_ISSUE_BODIES||"{}")[process.argv[1]];process.stdout.write((typeof v==="string"?v:"Please add feature.txt")+"\n")' "$3" ;;
      *) b=$(node -e 'const v=JSON.parse(process.env.FAKE_GH_ISSUE_BODIES||"{}")[process.argv[1]];process.stdout.write(typeof v==="string"?v:"Please add feature.txt")' "$3")
         printf '# #%s: Add a feature\nhttps://github.com/owner/repo/issues/%s\n\n%s\n' "$3" "$3" "$b"
         if [ -n "$FAKE_GH_ISSUE_EXTRA" ]; then printf '%s\n' "$FAKE_GH_ISSUE_EXTRA"; fi ;;
    esac ;;
  "issue comment"|"pr comment") echo "--- comment on #$3:" >> "$FAKE_GH_LOG"
    case "$*" in *--body-file*) cat >> "$FAKE_GH_LOG" ;;
      *) prev=""; for a in "$@"; do [ "$prev" = "--body" ] && printf '%s\n' "$a" >> "$FAKE_GH_LOG"; prev="$a"; done ;;
    esac
    printf '\n--- end comment\n' >> "$FAKE_GH_LOG" # a body may end without a line end
    cn=$(($(cat "$FAKE_GH_LOG.comments" 2>/dev/null || echo 0) + 1)); echo "$cn" > "$FAKE_GH_LOG.comments"
    # FAKE_GH_COMMENT_MKDIR=<dir>: runs mkdir -p on that folder after logging the comment (a test points it at <runDir>/decided.json/x so the commit after the post fails).
    [ -n "$FAKE_GH_COMMENT_MKDIR" ] && mkdir -p "$FAKE_GH_COMMENT_MKDIR"
    # FAKE_GH_COMMENT_THEN_FAIL=1: the comment is logged and counted, then the call fails (GitHub took it, the answer got lost).
    if [ -n "$FAKE_GH_COMMENT_THEN_FAIL" ]; then printf '%s\n' "${FAKE_GH_FAIL_TEXT:-boom}" >&2; exit 1; fi
    echo "https://github.com/owner/repo/issues/$3#issuecomment-$cn" ;;
  "issue create") n=$(($(cat "$FAKE_GH_LOG.created" 2>/dev/null || echo 100) + 1)); echo "$n" > "$FAKE_GH_LOG.created"
                  echo "--- created issue: $*" >> "$FAKE_GH_LOG"; case "$*" in *--body-file*) cat >> "$FAKE_GH_LOG" ;; esac
                  echo "https://github.com/owner/repo/issues/$n" ;;
  "issue close") echo "$3" >> "$FAKE_GH_LOG.closed" ;; # a later "issue view <n> --json number,title,state,body" answers CLOSED
  "issue list")  case "$*" in *"overrule in:comments"*) printf '%s' "${FAKE_GH_OVERRULE_SEARCH:-[]}" ;;
                   *"--state closed"*) printf '%s' "${FAKE_GH_CLOSED_ISSUES:-[]}" ;;
                   *"--search"*) printf '%s' "${FAKE_GH_PRIORITY_ISSUES:-${FAKE_GH_ISSUES:-[]}}" ;;
                   *) if [ -n "$FAKE_GH_LABEL_FILTER" ]; then
                        lab=""; prev=""; for a in "$@"; do [ "$prev" = "--label" ] && lab="$a"; prev="$a"; done
                        node -e 'const l=JSON.parse(process.env.FAKE_GH_ISSUES||"[]"),w=process.argv[1];process.stdout.write(JSON.stringify(w?l.filter(i=>(i.labels||[]).some(y=>y.name===w)):l))' "$lab"
                      else printf '%s' "${FAKE_GH_ISSUES:-[]}"; fi | { if [ -n "$FAKE_GH_LIST_LIMIT" ]; then node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(JSON.parse(s).slice(0,Number(process.argv[1])))))' "$FAKE_GH_LIST_LIMIT"; else cat; fi; } ;; esac ;;
  "pr list")     case "$*" in *"--state merged"*) printf '%s' "${FAKE_GH_MERGED_PRS:-[]}"; exit 0 ;; esac
                 if [ -n "$FAKE_GH_PRS" ]; then printf '%s' "$FAKE_GH_PRS"; elif [ -f "$FAKE_GH_LOG.prs.json" ]; then
                   # --head <branch> keeps the PRs of that branch, --limit <n> the first n of them (the order of the file).
                   lim=""; hd=""; prev=""; for a in "$@"; do [ "$prev" = "--limit" ] && lim="$a"; [ "$prev" = "--head" ] && hd="$a"; prev="$a"; done
                   node -e 'const fs=require("fs");let l=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const [lim,hd]=[process.argv[2],process.argv[3]];if(hd)l=l.filter(x=>x.headRefName===hd);if(lim)l=l.slice(0,Number(lim));process.stdout.write(JSON.stringify(l))' "$FAKE_GH_LOG.prs.json" "$lim" "$hd"
                 else echo '[]'; fi ;;
  "issue edit") case "$*" in *--body-file*) cat > "$FAKE_GH_LOG.editbody"; ec=$(($(cat "$FAKE_GH_LOG.edits" 2>/dev/null || echo 0) + 1)); echo "$ec" > "$FAKE_GH_LOG.edits"; [ -n "$FAKE_GH_FAIL_EDIT_AFTER" ] && [ "$ec" -gt "$FAKE_GH_FAIL_EDIT_AFTER" ] && { echo "${FAKE_GH_FAIL_TEXT:-boom}" >&2; exit 1; }; echo "--- issue body edit: $*" >> "$FAKE_GH_LOG"; cat "$FAKE_GH_LOG.editbody" >> "$FAKE_GH_LOG"
      node -e 'const fs=require("fs");const [n,repo,f,b]=process.argv.slice(1);const m=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};m[repo+"#"+n]=fs.readFileSync(b,"utf8");fs.writeFileSync(f,JSON.stringify(m))' "$3" "$fake_repo" "$FAKE_GH_LOG.issue-bodies.json" "$FAKE_GH_LOG.editbody" ;; esac
    # --add-label / --remove-label change the labels of an issue of $FAKE_GH_LOG.issues.json (an issue that is not there is left alone).
    case "$*" in *-label*) node -e 'const f=process.argv[1],fs=require("fs");const l=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[];const i=l.find(x=>x.number===Number(process.argv[2]));if(!i)process.exit(0);const a=process.argv.slice(3);for(let k=0;k<a.length;k++){if(a[k]==="--remove-label")i.labels=i.labels.filter(y=>y.name.toLowerCase()!==a[k+1].toLowerCase());if(a[k]==="--add-label"&&!i.labels.some(y=>y.name.toLowerCase()===a[k+1].toLowerCase()))i.labels.push({name:a[k+1]})}fs.writeFileSync(f,JSON.stringify(l))' "$FAKE_GH_LOG.issues.json" "$3" "$@" ;; esac ;;
  "label create") name=$3 # names are kept in $FAKE_GH_LOG.labels; without --force an existing one is an error
    case "$*" in *--force*) grep -qxF -- "$name" "$FAKE_GH_LOG.labels" 2>/dev/null || echo "$name" >> "$FAKE_GH_LOG.labels" ;;
      *) if grep -qxF -- "$name" "$FAKE_GH_LOG.labels" 2>/dev/null; then echo "label with name \"$name\" already exists; use --force to update its color and description" >&2; exit 1; fi
         echo "$name" >> "$FAKE_GH_LOG.labels" ;;
    esac ;;
  "pr edit")     case "$*" in *--add-reviewer*) rv=""; prev=""; for a in "$@"; do [ "$prev" = "--add-reviewer" ] && rv="$a"; prev="$a"; done
                   node -e 'const f=process.argv[1],fs=require("fs");const m=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};const u=process.argv[2];m[u]=[...new Set([...(m[u]||[]),process.argv[3]])];fs.writeFileSync(f,JSON.stringify(m))' "$FAKE_GH_LOG.reviewers.json" "$3" "$rv"; exit 0 ;; esac
                 echo "--- pr edit: $*" >> "$FAKE_GH_LOG"; cat > "$FAKE_GH_LOG.lastbody"; cat "$FAKE_GH_LOG.lastbody" >> "$FAKE_GH_LOG"; printf '\n--- end pr edit\n' >> "$FAKE_GH_LOG"
                 # "--body-file -" stores the new title (--title, else the old one) and body of the PR in $FAKE_GH_LOG.bodies.json.
                 case "$*" in *"--body-file -"*) title=""; prev=""; for a in "$@"; do [ "$prev" = "--title" ] && title="$a"; prev="$a"; done
                   node -e 'const f=process.argv[1],fs=require("fs");const m=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};const u=process.argv[2];const old=m[u]||{title:""};m[u]={title:process.argv[3]||old.title,body:fs.readFileSync(process.argv[4],"utf8")};fs.writeFileSync(f,JSON.stringify(m))' "$FAKE_GH_LOG.bodies.json" "$3" "$title" "$FAKE_GH_LOG.lastbody" ;; esac ;;
  "pr ready")    if [ -n "$FAKE_GH_FAIL_PR_READY" ]; then echo "boom" >&2; exit 1; fi
                 # $FAKE_GH_PR_READY_FAILS=<n>: the first n calls fail. A call that works sets isDraft on that PR of $FAKE_GH_LOG.prs.json.
                 if [ -n "$FAKE_GH_PR_READY_FAILS" ]; then
                   echo x >> "$FAKE_GH_LOG.readies"
                   if [ "$(wc -l < "$FAKE_GH_LOG.readies")" -le "$FAKE_GH_PR_READY_FAILS" ]; then echo "boom" >&2; exit 1; fi
                 fi
                 if [ -f "$FAKE_GH_LOG.prs.json" ]; then
                   draft=false; case "$*" in *--undo*) draft=true ;; esac
                   node -e 'const fs=require("fs"),[f,n,d]=process.argv.slice(1);const l=JSON.parse(fs.readFileSync(f,"utf8"));for(const p of l)if(String(p.number)===n)p.isDraft=d==="true";fs.writeFileSync(f,JSON.stringify(l))' "$FAKE_GH_LOG.prs.json" "$3" "$draft"
                 fi ;;
  "repo create") rc_name="$3"; case "$rc_name" in */*) ;; *) rc_name="${FAKE_GH_LOGIN:-foundry-owner}/$rc_name" ;; esac
                 echo "--- repo create $rc_name $4" >> "$FAKE_GH_LOG"
                 if [ "$FAKE_GH_REPO_EXISTS" = 1 ] || grep -qxF "$rc_name" "$FAKE_GH_LOG.repos" 2>/dev/null; then
                   echo "GraphQL: Name already exists on this account (createRepository)" >&2; exit 1
                 fi
                 echo "$rc_name" >> "$FAKE_GH_LOG.repos"; echo "https://github.com/$rc_name" ;;
  "repo clone")  # the folder is $4; the flags after "--" go to git clone, as in the real gh (the remote is a local folder, so any GIT_ALLOW_PROTOCOL is dropped)
                 dest="$4"; shift 4; [ "$1" = "--" ] && shift
                 ( unset GIT_ALLOW_PROTOCOL; git clone "$@" "$FAKE_GH_REMOTE" "$dest" ) ;;
  "pr create")   echo "--- pr body:" >> "$FAKE_GH_LOG"; cat > "$FAKE_GH_LOG.lastbody"; cat "$FAKE_GH_LOG.lastbody" >> "$FAKE_GH_LOG"
                 head=""; title=""; prev=""; for a in "$@"; do [ "$prev" = "--head" ] && head="$a"; [ "$prev" = "--title" ] && title="$a"; prev="$a"; done
                 # Remember created PRs (pr list returns them): number, head branch, state OPEN.
                 node -e 'const f=process.argv[1],fs=require("fs");const l=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[];const n=99+l.length;l.push({number:n,headRefName:process.argv[2],state:"OPEN",author:{login:process.env.FAKE_GH_PR_AUTHOR||process.env.FAKE_GH_LOGIN||"foundry-owner",is_bot:false},createdAt:new Date(Date.UTC(2026,5,1)+n*60000).toISOString(),url:"https://github.com/owner/repo/pull/"+n});fs.writeFileSync(f,JSON.stringify(l));const b=process.argv[5];const m=fs.existsSync(b)?JSON.parse(fs.readFileSync(b,"utf8")):{};m[l.at(-1).url]={title:process.argv[3],body:fs.readFileSync(process.argv[4],"utf8")};fs.writeFileSync(b,JSON.stringify(m));console.log(l.at(-1).url)' "$FAKE_GH_LOG.prs.json" "$head" "$title" "$FAKE_GH_LOG.lastbody" "$FAKE_GH_LOG.bodies.json" | tee "$FAKE_GH_LOG.pr"
                 # $FAKE_GH_CREATE_THEN_FAIL=1: the PR above is recorded, then the call fails like gh does when it dies after creating it.
                 if [ -n "$FAKE_GH_CREATE_THEN_FAIL" ]; then printf '%s\n' "${FAKE_GH_FAIL_TEXT:-boom}" >&2; exit 1; fi ;;
  "pr view")
    case "$*" in
      *"--json state,headRefOid,baseRefName,reviewDecision,reviews"*)
        # the merge state (story pr-merge-state): $FAKE_GH_PR_MERGE_STATE (JSON), else "no pull requests found"; $FAKE_GH_HANG=1: the call never answers
        [ -n "$FAKE_GH_HANG" ] && exec sleep 600
        if [ -z "$FAKE_GH_PR_MERGE_STATE" ]; then echo "no pull requests found for branch \"$3\"" >&2; exit 1; fi
        printf '%s\n' "$FAKE_GH_PR_MERGE_STATE" ;;
      *reviewRequests,reviews*) [ -n "$FAKE_GH_REVIEWERS_FAIL" ] && { echo boom >&2; exit 1; }
        node -e 'const f=process.argv[1],fs=require("fs");const m=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};console.log(JSON.stringify({reviewRequests:(m[process.argv[2]]||[]).map(login=>({__typename:"User",login})),reviews:[]}))' "$FAKE_GH_LOG.reviewers.json" "$3" ;;
      *"--json title,body"*) node -e 'const f=process.argv[1],fs=require("fs");const m=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};const v=m[process.argv[2]];if(!v)process.exit(1);console.log(JSON.stringify(v))' "$FAKE_GH_LOG.bodies.json" "$3" || exit 1 ;;
      *reviewDecision*) echo "${FAKE_GH_REVIEW_DECISION:-}" ;;
      *comments,reviews,commits*) printf '%s' "${FAKE_GH_PR_VIEW:-{\"comments\":[],\"reviews\":[],\"commits\":[]\}}" ;;
      *reviews,comments*) printf '%s\n' "${FAKE_GH_PR_COMMENTS:---- alice:\nplease rename x}" ;;
      *"--json comments") c=""
         if [ -n "$FAKE_GH_COMMENTS_BY_ISSUE" ]; then c=$(node -e 'const v=JSON.parse(process.env.FAKE_GH_COMMENTS_BY_ISSUE)[process.argv[1]];if(v)console.log(JSON.stringify(v))' "$fake_repo#$3"); fi
         [ -n "$c" ] || c=${FAKE_GH_COMMENTS:-}
         if [ -z "$c" ] && [ -n "$FAKE_GH_COMMENTS_FROM_LOG" ] && [ -f "$FAKE_GH_LOG" ]; then c=$(comments_from_log "$3" 0); fi
         [ -n "$c" ] || c='{"comments":[]}'; printf '%s' "$c" ;;
      *number,title,body*) echo "# PR #$3 Some change" ;;
      *url*)
         # a skill branch is answered by its own name, in any state (those of $FAKE_GH_LOG.prs.json), with the words of the real gh when none
         case "$3" in
           sonar-skill/*|security-rules/*|review-rules/*) node -e 'const f=process.argv[1],h=process.argv[2],fs=require("fs");const p=(fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):[]).find(x=>x.headRefName===h);if(!p){console.error("no pull requests found for branch \""+h+"\"");process.exit(1)}console.log(p.url)' "$FAKE_GH_LOG.prs.json" "$3" || exit 1 ;;
           *) [ -f "$FAKE_GH_LOG.pr" ] && cat "$FAKE_GH_LOG.pr" || exit 1 ;;
         esac ;;
      *) exit 1 ;;
    esac ;;
  "pr checks")
    [ -n "$FAKE_GH_CI_SIGNAL" ] && kill -s "$FAKE_GH_CI_SIGNAL" $$
    n=$(($(cat "$FAKE_GH_LOG.checks" 2>/dev/null || echo 0) + 1)); echo "$n" > "$FAKE_GH_LOG.checks"
    if [ -n "$FAKE_GH_CI_FAILS" ] && [ "$n" -le "$FAKE_GH_CI_FAILS" ]; then echo "test  fail  1m"; exit "${FAKE_GH_CI_EXIT:-1}"; fi
    echo "test  pass  1m" ;;
  "run list")    case "$*" in *workflowName*) printf '%s' "${FAKE_GH_RUNS:-[]}" ;; *) if [ -n "${FAKE_GH_RUN_IDS+x}" ]; then printf '%s' "$FAKE_GH_RUN_IDS"; [ -z "$FAKE_GH_RUN_IDS" ] || echo; else echo 123; fi ;; esac ;;
  "run view")    case "$*" in
                   *"--json workflowName,headSha,headBranch,url"*)
                     if [ -n "${FAKE_GH_RUN_SUMMARY+x}" ]; then printf '%s\n' "$FAKE_GH_RUN_SUMMARY"
                     else printf 'workflow: CI\ncommit: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nbranch: main\nurl: https://github.com/o/r/actions/runs/%s\n' "$3"; fi ;;
                   *" --log") # the whole log of a run as text; a run without one is a 404
                     if [ -n "${FAKE_GH_RUN_LOG+x}" ]; then printf '%s\n' "$FAKE_GH_RUN_LOG"; else echo "HTTP 404: Not Found" >&2; exit 1; fi ;;
                   *) if [ -n "${FAKE_GH_FAILED_LOG+x}" ]; then printf '%s\n' "$FAKE_GH_FAILED_LOG"; else echo "FAIL src/app.test.js: expected 2, got 3"; fi ;;
                 esac ;;
  "pr merge")    # $FAKE_GH_CONTRACT: "pr merge <n>" marks that pull request of $FAKE_GH_LOG.prs.json as MERGED
                 if [ -n "$FAKE_GH_CONTRACT" ] && [ -f "$FAKE_GH_LOG.prs.json" ]; then
                   node -e 'const fs=require("fs"),[f,n]=process.argv.slice(1);const l=JSON.parse(fs.readFileSync(f,"utf8"));for(const p of l)if(String(p.number)===n)p.state="MERGED";fs.writeFileSync(f,JSON.stringify(l))' "$FAKE_GH_LOG.prs.json" "$3"
                 fi
                 echo "merged" ;;
  "pr close")    echo "$3" >> "$FAKE_GH_LOG.prclosed"
                 # a PR of $FAKE_GH_LOG.prs.json is closed there too
                 if [ -f "$FAKE_GH_LOG.prs.json" ]; then
                   node -e 'const fs=require("fs"),[f,n]=process.argv.slice(1);const l=JSON.parse(fs.readFileSync(f,"utf8"));for(const p of l)if(String(p.number)===n)p.state="CLOSED";fs.writeFileSync(f,JSON.stringify(l))' "$FAKE_GH_LOG.prs.json" "$3"
                 fi ;;
  "pr checkout") git fetch -q origin "factory/pr-$3" && git checkout -q -B "factory/pr-$3" FETCH_HEAD && git branch -q --set-upstream-to="origin/factory/pr-$3" 2>/dev/null; git config "branch.factory/pr-$3.remote" origin; git config "branch.factory/pr-$3.merge" "refs/heads/factory/pr-$3" ;;
  "api "*)       if [ "$FAKE_GH_PERMISSION" = fail ]; then case "$2" in *permission*) echo "gh: Bad Gateway (HTTP 502)" >&2; exit 1 ;; esac; fi
                 case "$2" in user) echo "${FAKE_GH_LOGIN:-foundry-owner}" ;; *permission*) l=${2#*collaborators/}; l=${l%/permission}
                       # $FAKE_GH_READONLY: logins that only have read access
                       # $FAKE_GH_NOACCESS: logins that have no access at all (the answer is "none")
                       case " $FAKE_GH_NOACCESS " in *" $l "*) echo none ;; *) case " $FAKE_GH_READONLY " in *" $l "*) echo read ;; *) echo "${FAKE_GH_PERMISSION:-write}" ;; esac ;; esac ;; *) printf '%s' "${FAKE_GH_API:-[]}" ;; esac ;;
  *) echo "fake gh: unsupported: $*" >&2; exit 1 ;;
esac
