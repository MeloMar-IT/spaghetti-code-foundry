// The fixed sentences of a deploy (#1790): what is said to a person is never text from `gh` or GitHub.
export const NO_TOKEN = "no deploy token is stored; an admin stores it under Settings → Deploy token";
export const TOKEN_UNREADABLE = "the deploy token could not be read from the secret store; try again, or see the server log";
export const NO_ENTRY = "this repository has no environments";
export const NOT_GITHUB = "this repository is not on GitHub";
export const BAD_REF = "only develop, main or a commit on one of them can be deployed";
export const NOT_ON_BRANCH = "this commit is not on develop or main; only reviewed code can be deployed";
export const ASK_FAILED = "GitHub could not be asked about this ref";
export const DISPATCH_FAILED = "GitHub refused to start the workflow; check the workflow file, its workflow_dispatch trigger and the token's permissions";
export const DISPATCH_UNKNOWN = "GitHub did not clearly answer; the workflow may have started. Check the Actions page of the repository before you deploy again";
export const STORE_FAILED = "the deploy state could not be read or written; see the server log";
export const NO_RUN = "GitHub did not say which run was started; it is looked for until 5 minutes after the start";
export const NO_RUN_AT_DEADLINE = "GitHub did not say which run was started within 5 minutes; check the Actions page of the repository";
export const STARTED_NO_RUN_FOUND = "GitHub did not show the started run within 5 minutes; check the Actions page of the repository";
export const RUN_AMBIGUOUS = "GitHub shows more than one run that may be this deploy; check the Actions page of the repository";
export const TOO_LONG = "the run is no longer followed after 2 hours; check the Actions page of the repository";
export const TOKEN_GONE = "the deploy token was removed; the run is no longer followed; check the Actions page of the repository";
export const INTERRUPTED = "the start was interrupted or not confirmed; check the Actions page of the repository";
