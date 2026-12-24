// The only public entry point of the package. See docs/PLUGIN_API.md.
// Names are re-exported one by one: adding or removing one changes the public API.
export { PLUGIN_API_VERSION } from "./plugins/load.js";
export type { PluginApi } from "./plugins/load.js";
export type { UsageEvent, UsageHandler } from "./usage/events.js";
export type { WorkComment, WorkItem, WorkSource } from "./work-sources/contract.js";
export { ContractFailure, workSourceContract } from "./work-sources/contract-suite.js";
export type { ContractCase, WorkSourceContractSubject } from "./work-sources/contract-suite.js";
export { codePlatformContract } from "./code-platforms/contract-suite.js";
export type { CodePlatformContractSubject } from "./code-platforms/contract-suite.js";
export type { ChangeCheck, ChangeEdit, CodePlatform, MergeOptions, MergeOutcome, NewChange, OpenedChange, PlatformReview } from "./code-platforms/contract.js";
export type { ChannelNotice, NoticeChannel } from "./notice-channels/contract.js";
export { noticeChannelContract } from "./notice-channels/contract-suite.js";
export type { NoticeChannelContractSubject } from "./notice-channels/contract-suite.js";
export type { IdentityAnswer, IdentityProvider, IdentityRequest } from "./auth/identity.js";
export { identityProviderContract } from "./auth/identity-contract.js";
export type { IdentityProviderContractSubject } from "./auth/identity-contract.js";
export { startServer } from "./server/server.js";
export type { ServerOptions } from "./server/server.js";
export { ConfigSchema, ConfigIssuesError, loadConfig, parseConfigText } from "./config.js";
export type { Config } from "./config.js";
export { FlowSchema } from "./flow/schema.js";
export type { ApprovalStep, ClaudeStep, Flow, FlowStep, ParallelStep, ShellStep, Step } from "./flow/schema.js";
export { FlowParseError, listFlows, loadFlow, parseFlow } from "./flow/load.js";
export type { FlowIssue, FlowListing, FlowScope } from "./flow/load.js";
export { resumeRun, runFlow } from "./engine/runner.js";
export type { ResumeOptions, RunOptions, RunSummary, StepRecord } from "./engine/runner.js";
export type { RunStatus } from "./engine/state.js";
