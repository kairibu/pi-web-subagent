/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	formatReadLineRange,
	getAgentDir,
	getMarkdownTheme,
	type JsonAgentSessionEvent,
	truncateHead,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;
const COLLAPSED_MULTI_ITEM_COUNT = 5;
const PER_TASK_OUTPUT_CAP = 50 * 1024;
const TRUNCATION_NOTICE_RESERVE = 256;

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const lineRange = formatReadLineRange(args.offset, args.limit);
			let text = themeFg("accent", filePath);
			if (lineRange) {
				text += themeFg("warning", lineRange);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";
type DisplayStatus = ChildStatus | "unknown";

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	status: ChildStatus;
	exitCode: number | null;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	terminationSignal?: NodeJS.Signals;
	step?: number;
	/** Tool call ids currently executing (from tool_execution_start), for display activity only. */
	executingToolCallIds?: string[];
	/** Tool call ids whose execution ended (tool_execution_end) but whose finalized toolResult message has not arrived, for display activity only. */
	executionEndedToolCallIds?: string[];
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	results: SingleResult[];
	isError: boolean;
	/** Configured chain length, including steps that have not started yet (optional for legacy details). */
	totalSteps?: number;
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function isFailedStatus(status: DisplayStatus): boolean {
	return status === "failed" || status === "aborted";
}

function isFailedResult(result: SingleResult): boolean {
	return isFailedStatus(result.status);
}

/**
 * Persisted details from older versions may omit status. Keep known statuses
 * authoritative, derive an obvious failed/aborted/completed state from exit and
 * error evidence when missing, and otherwise fall back to a neutral "unknown"
 * instead of guessing aborted or completed.
 */
function resolveChildStatus(result: SingleResult): DisplayStatus {
	const rawStatus = (result as { status?: unknown }).status;
	if (
		rawStatus === "pending" ||
		rawStatus === "running" ||
		rawStatus === "completed" ||
		rawStatus === "failed" ||
		rawStatus === "aborted"
	) {
		return rawStatus;
	}
	if (result.stopReason === "aborted") return "aborted";
	if (
		result.stopReason === "error" ||
		Boolean(result.errorMessage?.trim()) ||
		Boolean(result.terminationSignal) ||
		(typeof result.exitCode === "number" && result.exitCode !== 0)
	) {
		return "failed";
	}
	if (result.exitCode === 0) return "completed";
	return "unknown";
}

function getFailureEvidence(result: SingleResult): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};

	add("Error", result.errorMessage);
	add("Signal", result.terminationSignal);
	add("stderr", result.stderr);
	add("Assistant output", getFinalOutput(result.messages));
	return evidence.join("\n\n") || "(no output)";
}

function getFailureSummary(result: SingleResult): string {
	return (
		result.errorMessage?.trim() ||
		(result.terminationSignal ? `Terminated by signal ${result.terminationSignal}` : "") ||
		result.stderr.trim() ||
		getFinalOutput(result.messages) ||
		"(no output)"
	);
}

function getResultOutput(result: SingleResult): string {
	return isFailedResult(result) ? getFailureEvidence(result) : getFinalOutput(result.messages) || "(no output)";
}

function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

function truncateModelOutput(output: string): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;

	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
	});
	const omittedBytes = initial.totalBytes - body.outputBytes;
	const notice = `[Output truncated: ${omittedBytes} bytes omitted. Full output preserved in tool details.]`;
	return body.content ? `${body.content}\n\n${notice}` : notice;
}

type DisplayItem =
	| { type: "text"; text: string }
	| { type: "toolCall"; id: string; name: string; args: Record<string, any> };

interface MessageRoleCounts {
	total: number;
	user: number;
	assistant: number;
	toolResult: number;
	other: number;
}

interface ToolCallInfo {
	id: string;
	name: string;
	args: Record<string, any>;
}

interface ChildMessageSummary {
	displayItems: DisplayItem[];
	finalOutput: string;
	roles: MessageRoleCounts;
	toolCalls: ToolCallInfo[];
	toolCounts: Array<[string, number]>;
	completedToolCallIds: Set<string>;
	latestAssistantText: string;
	latestAssistantTextIndex: number;
	latestToolResultIndex: number;
	latestUserIndex: number;
}

type ChildActivity =
	| { type: "pending" }
	| { type: "starting" }
	| { type: "waiting" }
	| { type: "finalizing" }
	| { type: "text"; text: string }
	| { type: "tools"; executing: ToolCallInfo[]; requested: ToolCallInfo[] };

function normalizeActivityText(text: string): string {
	return text.trim().replace(/\s+/g, " ");
}

function collapsedTextPreview(text: string): string {
	return text.split("\n").slice(0, 3).join("\n");
}

function previewActivityText(text: string, maxLength = 80): string {
	const normalized = normalizeActivityText(text);
	if (normalized.length <= maxLength) return normalized;
	return `${normalized.slice(0, maxLength - 3)}...`;
}

/**
 * One linear pass over a child's finalized message_end messages.
 * Display history, final output, role counts, grouped tool counts, and call/result
 * matching all come from this shared summary (computed once per child per render).
 */
function summarizeMessages(messages: Message[]): ChildMessageSummary {
	const displayItems: DisplayItem[] = [];
	const roles: MessageRoleCounts = {
		total: messages.length,
		user: 0,
		assistant: 0,
		toolResult: 0,
		other: 0,
	};
	const toolCalls: ToolCallInfo[] = [];
	const toolCountMap = new Map<string, number>();
	const seenToolCallIds = new Set<string>();
	const completedToolCallIds = new Set<string>();
	let finalOutput = "";
	let latestAssistantText = "";
	let latestAssistantTextIndex = -1;
	let latestToolResultIndex = -1;
	let latestUserIndex = -1;

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg.role === "user") {
			roles.user++;
			latestUserIndex = i;
			continue;
		}
		if (msg.role === "toolResult") {
			roles.toolResult++;
			latestToolResultIndex = i;
			if (msg.toolCallId) completedToolCallIds.add(msg.toolCallId);
			// Tool result content/details are intentionally ignored for progress activity.
			continue;
		}
		if (msg.role !== "assistant") {
			// System and any legacy/custom message roles count as other.
			roles.other++;
			continue;
		}

		roles.assistant++;
		let capturedFinalForMessage = false;
		for (const part of msg.content) {
			if (part.type === "text") {
				displayItems.push({ type: "text", text: part.text });
				if (!capturedFinalForMessage) {
					finalOutput = part.text;
					capturedFinalForMessage = true;
				}
				const normalized = normalizeActivityText(part.text);
				if (normalized) {
					latestAssistantText = normalized;
					latestAssistantTextIndex = i;
				}
			} else if (part.type === "toolCall") {
				const args = part.arguments ?? {};
				const callId = part.id ?? "";
				displayItems.push({ type: "toolCall", id: callId, name: part.name, args });
				if (callId && seenToolCallIds.has(callId)) continue;
				if (callId) seenToolCallIds.add(callId);
				toolCalls.push({ id: callId, name: part.name, args });
				toolCountMap.set(part.name, (toolCountMap.get(part.name) ?? 0) + 1);
			}
			// Thinking blocks are intentionally ignored for progress and history.
		}
	}

	return {
		displayItems,
		finalOutput,
		roles,
		toolCalls,
		toolCounts: Array.from(toolCountMap.entries()),
		completedToolCallIds,
		latestAssistantText,
		latestAssistantTextIndex,
		latestToolResultIndex,
		latestUserIndex,
	};
}

function buildChildActivity(
	result: SingleResult,
	summary: ChildMessageSummary,
	status: DisplayStatus = resolveChildStatus(result),
): ChildActivity | undefined {
	if (status === "pending") return { type: "pending" };
	if (status !== "running") return undefined;

	const executionEndedIds = new Set(result.executionEndedToolCallIds ?? []);
	const incompleteCalls = summary.toolCalls.filter((call) => !summary.completedToolCallIds.has(call.id));
	const outstanding = incompleteCalls.filter((call) => !executionEndedIds.has(call.id));
	if (outstanding.length > 0) {
		const executingIds = new Set(result.executingToolCallIds ?? []);
		return {
			type: "tools",
			executing: outstanding.filter((call) => executingIds.has(call.id)),
			requested: outstanding.filter((call) => !executingIds.has(call.id)),
		};
	}
	if (incompleteCalls.length > 0) return { type: "finalizing" };
	if (
		summary.latestAssistantText &&
		summary.latestAssistantTextIndex > summary.latestToolResultIndex &&
		summary.latestAssistantTextIndex > summary.latestUserIndex
	) {
		return { type: "text", text: summary.latestAssistantText };
	}
	if (summary.roles.total === 0) return { type: "starting" };
	return { type: "waiting" };
}

function sumRoleCounts(summaries: ChildMessageSummary[]): MessageRoleCounts {
	const total: MessageRoleCounts = { total: 0, user: 0, assistant: 0, toolResult: 0, other: 0 };
	for (const summary of summaries) {
		total.total += summary.roles.total;
		total.user += summary.roles.user;
		total.assistant += summary.roles.assistant;
		total.toolResult += summary.roles.toolResult;
		total.other += summary.roles.other;
	}
	return total;
}

function sumToolCounts(summaries: ChildMessageSummary[]): Array<[string, number]> {
	const totals = new Map<string, number>();
	for (const summary of summaries) {
		for (const [name, count] of summary.toolCounts) {
			totals.set(name, (totals.get(name) ?? 0) + count);
		}
	}
	return Array.from(totals.entries());
}

function formatMessageCount(roles: MessageRoleCounts, includeBreakdown: boolean): string {
	const noun = roles.total === 1 ? "msg" : "msgs";
	let text = `${roles.total} ${noun}`;
	if (includeBreakdown) {
		const parts: string[] = [];
		if (roles.user > 0) parts.push(`${roles.user} user`);
		if (roles.assistant > 0) parts.push(`${roles.assistant} assistant`);
		if (roles.toolResult > 0) parts.push(`${roles.toolResult} tool result${roles.toolResult === 1 ? "" : "s"}`);
		if (roles.other > 0) parts.push(`${roles.other} other`);
		if (parts.length > 0) text += ` (${parts.join(", ")})`;
	}
	return text;
}

function formatToolCountGroup(counts: Array<[string, number]>): string {
	return counts.map(([name, count]) => `${name}×${count}`).join(", ");
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	// Bun-compiled binaries report their embedded entry as argv[1]: "/$bunfs/root/..." on
	// POSIX and "B:/~BUN/root/..." on Windows. fs.existsSync() resolves these inside Bun.
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));

	// pi-web session daemon: argv[1] is sessiond.js, NOT the pi CLI, so the
	// argv[1] heuristic below would re-spawn the daemon. PI_WEB_PI_PACKAGE_DIR
	// points at the managed pi-coding-agent package whose bin is
	// dist/bundle/cli.js.
	const piPackageDir = process.env["PI_WEB_PI_PACKAGE_DIR"];
	if (piPackageDir) {
		const cliJs = path.join(piPackageDir, "dist", "bundle", "cli.js");
		if (fs.existsSync(cliJs)) {
			return { command: process.execPath, args: [cliJs, ...args] };
		}
	}

	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

interface ResolvedAgent {
	agent?: AgentConfig;
	available: AgentConfig[];
	cwd: string;
}

function resolveAgent(defaultCwd: string, scope: AgentScope, name: string, cwd?: string): ResolvedAgent {
	const effectiveCwd = path.resolve(defaultCwd, cwd ?? ".");
	const discovery = discoverAgents(effectiveCwd, scope);
	return {
		agent: discovery.agents.find((candidate) => candidate.name === name),
		available: discovery.agents,
		cwd: effectiveCwd,
	};
}

function createUnstartedResult(
	agent: string,
	task: string,
	step: number | undefined,
	status: "aborted" | "failed",
	errorMessage?: string,
): SingleResult {
	return {
		agent,
		agentSource: "unknown",
		task,
		status,
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		errorMessage,
		step,
	};
}

function removeToolCallId(ids: string[] | undefined, callId: string): string[] | undefined {
	if (!ids?.includes(callId)) return ids;
	const remaining = ids.filter((id) => id !== callId);
	return remaining.length > 0 ? remaining : undefined;
}

function setOptionalToolCallIds(result: SingleResult, field: "executingToolCallIds" | "executionEndedToolCallIds", ids: string[] | undefined): void {
	if (ids) result[field] = ids;
	else delete result[field];
}

/**
 * Apply one child JSON event that affects display state. Returns true when the
 * render-relevant state changed so the caller can emit an update.
 *
 * Tool execution completion (tool_execution_end) and receipt of the finalized
 * tool-result message (message_end role toolResult) are distinct events in Pi's
 * parallel tool loop. Execution-ended ids are tracked separately so a finished
 * call is not shown as requested again before its result message arrives.
 * Message counts still come exclusively from finalized message_end messages.
 */
export function applyChildSessionEvent(result: SingleResult, event: JsonAgentSessionEvent): boolean {
	if (event.type === "tool_execution_start") {
		const callId = event.toolCallId;
		if (!callId) return false;
		let changed = false;
		if (!result.executingToolCallIds?.includes(callId)) {
			setOptionalToolCallIds(result, "executingToolCallIds", [...(result.executingToolCallIds ?? []), callId]);
			changed = true;
		}
		const remainingEnded = removeToolCallId(result.executionEndedToolCallIds, callId);
		if (remainingEnded !== result.executionEndedToolCallIds) {
			setOptionalToolCallIds(result, "executionEndedToolCallIds", remainingEnded);
			changed = true;
		}
		return changed;
	}
	if (event.type === "tool_execution_end") {
		const callId = event.toolCallId;
		if (!callId) return false;
		let changed = false;
		const remainingExecuting = removeToolCallId(result.executingToolCallIds, callId);
		if (remainingExecuting !== result.executingToolCallIds) {
			setOptionalToolCallIds(result, "executingToolCallIds", remainingExecuting);
			changed = true;
		}
		if (!result.executionEndedToolCallIds?.includes(callId)) {
			setOptionalToolCallIds(result, "executionEndedToolCallIds", [
				...(result.executionEndedToolCallIds ?? []),
				callId,
			]);
			changed = true;
		}
		return changed;
	}
	if (event.type !== "message_end") return false;
	const eventMessage = event.message;
	if (
		eventMessage.role !== "user" &&
		eventMessage.role !== "assistant" &&
		eventMessage.role !== "toolResult"
	) {
		return false;
	}
	const message = eventMessage as Message;
	result.messages.push(message);
	if (message.role === "assistant") {
		result.usage.turns++;
		result.usage.input += message.usage.input;
		result.usage.output += message.usage.output;
		result.usage.cacheRead += message.usage.cacheRead;
		result.usage.cacheWrite += message.usage.cacheWrite;
		result.usage.cost += message.usage.cost.total;
		result.usage.contextTokens = message.usage.totalTokens;
		if (!result.model) result.model = message.model;
		result.stopReason = message.stopReason;
		result.errorMessage = message.errorMessage;
	} else if (message.role === "toolResult") {
		const callId = message.toolCallId;
		if (callId) {
			const remainingExecuting = removeToolCallId(result.executingToolCallIds, callId);
			if (remainingExecuting !== result.executingToolCallIds) {
				setOptionalToolCallIds(result, "executingToolCallIds", remainingExecuting);
			}
			const remainingEnded = removeToolCallId(result.executionEndedToolCallIds, callId);
			if (remainingEnded !== result.executionEndedToolCallIds) {
				setOptionalToolCallIds(result, "executionEndedToolCallIds", remainingEnded);
			}
		}
	}
	return true;
}

async function runSingleAgent(
	dispatchDefaults: DispatchDefaults,
	resolvedAgent: ResolvedAgent,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
	if (signal?.aborted) {
		return createUnstartedResult(agentName, task, step, "aborted", "Subagent was aborted before starting");
	}

	const effectiveCwd = resolvedAgent.cwd;
	const agent = resolvedAgent.agent;
	if (!agent) {
		const available = resolvedAgent.available.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
		return createUnstartedResult(
			agentName,
			task,
			step,
			"failed",
			`Unknown agent: "${agentName}". Available agents: ${available}.`,
		);
	}

	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	const inheritsDispatchConfig = !agent.model;
	const model = agent.model ?? dispatchDefaults.model;
	if (model) args.push("--model", model);
	if (inheritsDispatchConfig && dispatchDefaults.thinkingLevel) {
		args.push("--thinking", dispatchDefaults.thinkingLevel);
	}
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
	};

	const emitUpdate = () => {
		onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: makeDetails([currentResult]),
		});
	};

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		if (signal?.aborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage = "Subagent was aborted before starting";
			return currentResult;
		}

		args.push(`Task: ${task}`);
		emitUpdate();
		let wasAborted = false;
		const outcome = await new Promise<ProcessOutcome>((resolve) => {
			const invocation = getPiInvocation(args);
			let settled = false;
			let exited = false;
			let closed = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let buffer = "";

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: JsonAgentSessionEvent;
				try {
					event = JSON.parse(line) as JsonAgentSessionEvent;
				} catch {
					return;
				}
				if (applyChildSessionEvent(currentResult, event)) emitUpdate();
			};

			let proc: ReturnType<typeof spawn>;
			const finish = (result: ProcessOutcome) => {
				if (settled) return;
				settled = true;
				closed = true;
				if (killTimer) clearTimeout(killTimer);
				if (signal) signal.removeEventListener("abort", abortProcess);
				resolve(result);
			};
			const abortProcess = () => {
				if (closed || exited || proc.exitCode !== null || proc.signalCode !== null) return;
				if (!proc.kill("SIGTERM")) return;
				wasAborted = true;
				killTimer = setTimeout(() => {
					if (!closed && !exited) proc.kill("SIGKILL");
				}, 5000);
			};

			try {
				proc = spawn(invocation.command, invocation.args, {
					cwd: effectiveCwd,
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
			} catch (error) {
				finish({
					code: null,
					signal: null,
					spawnError: error instanceof Error ? error : new Error(String(error)),
				});
				return;
			}

			proc.stdout?.on("data", (data) => {
				// Split only the new text, so a long line arriving in many chunks is not rescanned per chunk.
				const lines = data.toString().split("\n");
				lines[0] = buffer + lines[0];
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});
			proc.stderr?.on("data", (data) => {
				currentResult.stderr += data.toString();
			});
			proc.on("exit", () => {
				exited = true;
			});
			proc.on("close", (code, terminationSignal) => {
				if (buffer.trim()) processLine(buffer);
				finish({ code, signal: terminationSignal });
			});
			proc.on("error", (error) => {
				finish({ code: null, signal: null, spawnError: error });
			});

			if (signal) {
				if (signal.aborted) abortProcess();
				else signal.addEventListener("abort", abortProcess, { once: true });
			}
		});

		currentResult.exitCode = outcome.code;
		currentResult.terminationSignal = outcome.signal ?? undefined;

		if (wasAborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage ||= "Subagent was aborted";
		} else if (outcome.spawnError) {
			currentResult.status = "failed";
			currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
		} else if (outcome.signal) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
		} else if (outcome.code !== 0) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent exited with code ${outcome.code}`;
		} else if (currentResult.stopReason === "aborted") {
			currentResult.status = "aborted";
		} else if (currentResult.stopReason === "error") {
			currentResult.status = "failed";
		} else {
			currentResult.status = "completed";
		}
		return currentResult;
	} finally {
		if (tmpPromptPath) {
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		}
		if (tmpPromptDir) {
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
		}
	}
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

export default function (pi: ExtensionAPI) {
	// Tool execute results cannot set runtime error state directly, so patch it through the result hook.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as SubagentDetails | undefined;
		if (details?.isError) return { isError: true };
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agentScope: AgentScope = (params.agentScope ?? "user") as AgentScope;
			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const confirmProjectAgents = params.confirmProjectAgents ?? true;

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain", forceError = false) =>
				(results: SingleResult[]): SubagentDetails => {
					const details: SubagentDetails = {
						mode,
						results,
						isError: forceError || results.some(isFailedResult),
					};
					if (mode === "chain" && params.chain && params.chain.length > 0) {
						details.totalSteps = params.chain.length;
					}
					return details;
				};

			if (modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single", true)([]),
				};
			}

			const resolvedChain = (params.chain ?? []).map((step) =>
				resolveAgent(ctx.cwd, agentScope, step.agent, step.cwd),
			);
			const resolvedTasks = (params.tasks ?? []).map((task) =>
				resolveAgent(ctx.cwd, agentScope, task.agent, task.cwd),
			);
			const resolvedSingle = params.agent ? resolveAgent(ctx.cwd, agentScope, params.agent, params.cwd) : undefined;

			if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
				let selectedAgents: ResolvedAgent[] = [];
				if (hasChain) selectedAgents = resolvedChain;
				else if (hasTasks) selectedAgents = resolvedTasks;
				else if (resolvedSingle) selectedAgents = [resolvedSingle];
				const projectAgentsByPath = new Map<string, AgentConfig>();
				for (const resolved of selectedAgents) {
					if (resolved.agent?.source === "project") {
						projectAgentsByPath.set(resolved.agent.filePath, resolved.agent);
					}
				}

				const trustedProjectAgentsDir =
					ctx.isProjectTrusted() && discovery.projectAgentsDir
						? fs.realpathSync(discovery.projectAgentsDir)
						: undefined;
				const projectAgentsRequested = Array.from(projectAgentsByPath.values()).filter(
					(agent) =>
						!trustedProjectAgentsDir || fs.realpathSync(path.dirname(agent.filePath)) !== trustedProjectAgentsDir,
				);
				if (projectAgentsRequested.length > 0) {
					const sources = projectAgentsRequested.map((agent) => `- ${agent.name}: ${agent.filePath}`).join("\n");
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok) {
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
					}
				}
			}

			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runSingleAgent(
						dispatchDefaults,
						resolvedChain[i],
						step.agent,
						taskWithContext,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [
								{
									type: "text",
									text: truncateModelOutput(`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}`),
								},
							],
							details: makeDetails("chain")(results),
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				return {
					content: [
						{
							type: "text",
							text: truncateModelOutput(getFinalOutput(results[results.length - 1].messages) || "(no output)"),
						},
					],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS)
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("parallel", true)([]),
					};

				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: "unknown",
						task: params.tasks[i].task,
						status: "pending",
						exitCode: null,
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter((result) => result.status === "running").length;
						const pending = allResults.filter((result) => result.status === "pending").length;
						const done = allResults.length - running - pending;
						onUpdate({
							content: [
								{
									type: "text",
									text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
								},
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index) => {
					const result = await runSingleAgent(
						dispatchDefaults,
						resolvedTasks[index],
						t.agent,
						t.task,
						undefined,
						signal,
						// Per-task update callback
						(partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitParallelUpdate();
							}
						},
						makeDetails("parallel"),
					);
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const summaries = results.map((r) => {
					const output = truncateParallelOutput(getResultOutput(r));
					const status =
						isFailedResult(r) && r.stopReason && r.stopReason !== "end"
							? `${r.status} (${r.stopReason})`
							: r.status;
					return `### [${r.agent}] ${status}\n\n${output}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
				};
			}

			if (params.agent && params.task && resolvedSingle) {
				const result = await runSingleAgent(
					dispatchDefaults,
					resolvedSingle,
					params.agent,
					params.task,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
				);
				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg = getResultOutput(result);
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(`Agent ${result.stopReason || result.status}: ${errorMsg}`),
							},
						],
						details: makeDetails("single")([result]),
					};
				}
				return {
					content: [
						{
							type: "text",
							text: truncateModelOutput(getFinalOutput(result.messages) || "(no output)"),
						},
					],
					details: makeDetails("single")([result]),
				};
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single", true)([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = (args.agentScope ?? "user") as AgentScope;
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			const getVisibleHistoryItems = (items: DisplayItem[], limit?: number): DisplayItem[] => {
				if (limit !== undefined && limit > 0) return items.slice(-limit);
				return items;
			};

			type CallState = "executing" | "requested";
			const getCallStates = (activity: ChildActivity | undefined): Map<string, CallState> => {
				const states = new Map<string, CallState>();
				if (activity?.type !== "tools") return states;
				for (const call of activity.executing) {
					if (call.id) states.set(call.id, "executing");
				}
				for (const call of activity.requested) {
					if (call.id) states.set(call.id, "requested");
				}
				return states;
			};

			const formatToolCallLine = (
				item: Extract<DisplayItem, { type: "toolCall" }>,
				callStates?: Map<string, CallState>,
			): string => {
				let line = theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme));
				const state = item.id ? callStates?.get(item.id) : undefined;
				if (state === "executing") line += ` ${theme.fg("warning", "[executing]")}`;
				else if (state === "requested") line += ` ${theme.fg("muted", "[requested]")}`;
				return line;
			};

			const renderDisplayItems = (
				items: DisplayItem[],
				limit?: number,
				callStates?: Map<string, CallState>,
			): string => {
				const toShow = getVisibleHistoryItems(items, limit);
				const skipped = items.length - toShow.length;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : collapsedTextPreview(item.text);
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${formatToolCallLine(item, callStates)}\n`;
					}
				}
				return text.trimEnd();
			};

			const resultIcon = (status: DisplayStatus): string => {
				if (status === "pending" || status === "running") {
					return theme.fg("warning", "⏳");
				}
				if (isFailedStatus(status)) return theme.fg("error", "✗");
				if (status === "completed") return theme.fg("success", "✓");
				return theme.fg("muted", "?");
			};

			const resultStatusBadge = (child: SingleResult, status: DisplayStatus): string => {
				if (status === "completed") return "";
				if (status === "pending" || status === "running") {
					return ` ${theme.fg("warning", `[${status}]`)}`;
				}
				if (status === "failed") {
					const statusText =
						child.stopReason && child.stopReason !== "error" && child.stopReason !== "failed"
							? `failed (${child.stopReason})`
							: "failed";
					return ` ${theme.fg("error", `[${statusText}]`)}`;
				}
				if (status === "aborted") {
					const statusText =
						child.stopReason && child.stopReason !== "aborted" ? `aborted (${child.stopReason})` : "aborted";
					return ` ${theme.fg("error", `[${statusText}]`)}`;
				}
				return ` ${theme.fg("muted", "[unknown]")}`;
			};

			// Shared linear summary: exactly once per child per render.
			const childViews = details.results.map((child) => {
				const status = resolveChildStatus(child);
				const summary = summarizeMessages(child.messages);
				return { result: child, status, summary, activity: buildChildActivity(child, summary, status) };
			});

			const formatMeta = (
				roles: MessageRoleCounts,
				toolCounts: Array<[string, number]>,
				includeBreakdown: boolean,
			): string => {
				const parts = [formatMessageCount(roles, includeBreakdown)];
				if (toolCounts.length > 0) parts.push(`tools: ${formatToolCountGroup(toolCounts)}`);
				return theme.fg("dim", parts.join(" · "));
			};
			const childMeta = (view: (typeof childViews)[number], includeBreakdown: boolean) =>
				formatMeta(view.summary.roles, view.summary.toolCounts, includeBreakdown);

			const formatActivityCalls = (calls: ToolCallInfo[]): string => {
				const shown = calls.slice(0, 2).map((call) => formatToolCall(call.name, call.args, theme.fg.bind(theme)));
				const suffix = calls.length > shown.length ? theme.fg("dim", ` (+${calls.length - shown.length} more)`) : "";
				return shown.join(theme.fg("dim", ", ")) + suffix;
			};

			const renderActivityLine = (
				view: (typeof childViews)[number],
				options: { expanded: boolean; finalOutputRendered: boolean; historyLimit?: number },
			): string | undefined => {
				const activity = view.activity;
				if (!activity) return undefined;
				const prefix = theme.fg("dim", "Activity: ");
				if (activity.type === "pending") return prefix + theme.fg("muted", "pending");
				if (activity.type === "starting") return prefix + theme.fg("muted", "starting");
				if (activity.type === "waiting") return prefix + theme.fg("muted", "waiting for model");
				if (activity.type === "finalizing") return prefix + theme.fg("muted", "waiting for tool results");
				if (activity.type === "text") {
					if (options.finalOutputRendered && normalizeActivityText(view.summary.finalOutput) === activity.text) {
						return undefined;
					}
					if (!options.expanded) {
						const visible = getVisibleHistoryItems(view.summary.displayItems, options.historyLimit);
						const visibleTextPreviews = visible
							.filter((item): item is Extract<DisplayItem, { type: "text" }> => item.type === "text")
							.map((item) => normalizeActivityText(collapsedTextPreview(item.text)));
						if (visibleTextPreviews.includes(activity.text)) return undefined;
					}
					return `${prefix}${theme.fg("muted", "assistant")} ${theme.fg("toolOutput", previewActivityText(activity.text))}`;
				}
				const historyLimit = options.expanded ? undefined : options.historyLimit;
				const visibleItems = getVisibleHistoryItems(view.summary.displayItems, historyLimit);
				const visibleCallIds = new Set(
					visibleItems
						.filter((item): item is Extract<DisplayItem, { type: "toolCall" }> => item.type === "toolCall")
						.map((item) => item.id)
						.filter((id): id is string => Boolean(id)),
				);
				const formatActivityGroup = (calls: ToolCallInfo[], label: string, color: "warning" | "muted"): string => {
					const visibleCalls = calls.filter((call) => call.id && visibleCallIds.has(call.id));
					const hiddenCalls = calls.filter((call) => !(call.id && visibleCallIds.has(call.id)));
					const pieces: string[] = [];
					if (visibleCalls.length > 0) {
						const counts = new Map<string, number>();
						for (const call of visibleCalls) {
							counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
						}
						const compact = Array.from(counts.entries())
							.map(([name, count]) => `${name}×${count}`)
							.join(", ");
						pieces.push(theme.fg("muted", compact));
					}
					if (hiddenCalls.length > 0) pieces.push(formatActivityCalls(hiddenCalls));
					return `${theme.fg(color, label)} ${pieces.join(theme.fg("dim", ", "))}`;
				};
				const parts: string[] = [];
				if (activity.executing.length > 0) {
					parts.push(formatActivityGroup(activity.executing, "executing", "warning"));
				}
				if (activity.requested.length > 0) {
					parts.push(formatActivityGroup(activity.requested, "requested", "muted"));
				}
				return prefix + parts.join(theme.fg("dim", " · "));
			};

			const appendCollapsedDiagnostics = (text: string, view: (typeof childViews)[number]): string => {
				const r = view.result;
				if (isFailedStatus(view.status) && r.errorMessage)
					text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				if (r.terminationSignal)
					text += `\n${theme.fg("error", `Signal: ${r.terminationSignal}`)}`;
				if (r.stderr.trim()) text += `\n${theme.fg("error", `stderr: ${r.stderr.trim()}`)}`;
				return text;
			};

			const appendChildSummary = (
				text: string,
				view: (typeof childViews)[number],
				options: { expanded: boolean; finalOutputRendered: boolean; historyLimit?: number },
			): string => {
				const activityLine = renderActivityLine(view, options);
				const failed = isFailedStatus(view.status);
				const r = view.result;
				if (activityLine) text += `\n${activityLine}`;
				text = appendCollapsedDiagnostics(text, view);
				const hasDiagnostics =
					(failed && Boolean(r.errorMessage)) || Boolean(r.terminationSignal) || Boolean(r.stderr.trim());
				if (view.summary.displayItems.length === 0) {
					if (!activityLine && !hasDiagnostics) {
						const summary = failed ? getFailureSummary(r) : "(no output)";
						text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
					}
				} else {
					text += `\n${renderDisplayItems(
						view.summary.displayItems,
						options.expanded ? undefined : options.historyLimit,
						getCallStates(view.activity),
					)}`;
				}
				return text;
			};

			if (details.mode === "single" && details.results.length === 1) {
				const view = childViews[0];
				const r = view.result;
				const status = view.status;
				const isError = isFailedStatus(status);
				const icon = resultIcon(status);
				const displayItems = view.summary.displayItems;
				const finalOutput = view.summary.finalOutput;
				const statusBadge = resultStatusBadge(r, status);

				if (expanded) {
					const container = new Container();
					const header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}${statusBadge}`;
					container.addChild(new Text(header, 0, 0));
					container.addChild(new Text(childMeta(view, true), 0, 0));
					const expandedActivity = renderActivityLine(view, {
						expanded: true,
						finalOutputRendered: Boolean(finalOutput),
					});
					if (expandedActivity) container.addChild(new Text(expandedActivity, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					if (r.terminationSignal)
						container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
					if (r.stderr.trim())
						container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						const callStates = getCallStates(view.activity);
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(new Text(formatToolCallLine(item, callStates), 0, 0));
							}
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				const activityLine = renderActivityLine(view, {
					expanded: false,
					finalOutputRendered: false,
					historyLimit: COLLAPSED_ITEM_COUNT,
				});
				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}${statusBadge}`;
				text += ` · ${childMeta(view, false)}`;
				if (activityLine) text += `\n${activityLine}`;
				text = appendCollapsedDiagnostics(text, view);
				const hasDiagnostics =
					(isError && Boolean(r.errorMessage)) || Boolean(r.terminationSignal) || Boolean(r.stderr.trim());
				if (displayItems.length === 0) {
					if (!activityLine && !hasDiagnostics) {
						if (isError) text += `\n${theme.fg("error", getFailureSummary(r))}`;
						else text += `\n${theme.fg("muted", "(no output)")}`;
					}
				} else {
					text += `\n${renderDisplayItems(
						displayItems,
						COLLAPSED_ITEM_COUNT,
						getCallStates(view.activity),
					)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateRoles = sumRoleCounts(childViews.map((view) => view.summary));
			const aggregateToolCounts = sumToolCounts(childViews.map((view) => view.summary));
			const aggregateMeta = (includeBreakdown: boolean) =>
				formatMeta(aggregateRoles, aggregateToolCounts, includeBreakdown);

			const totalUsage: UsageStats = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0,
				contextTokens: 0,
				turns: 0,
			};
			for (const view of childViews) {
				const usage = view.result.usage;
				totalUsage.input += usage.input;
				totalUsage.output += usage.output;
				totalUsage.cacheRead += usage.cacheRead;
				totalUsage.cacheWrite += usage.cacheWrite;
				totalUsage.cost += usage.cost;
				totalUsage.turns += usage.turns;
			}

			const appendExpandedChild = (
				container: Container,
				view: (typeof childViews)[number],
				header: string,
			): void => {
				const r = view.result;
				const finalOutput = view.summary.finalOutput;
				const callStates = getCallStates(view.activity);
				container.addChild(new Spacer(1));
				container.addChild(new Text(header, 0, 0));
				container.addChild(new Text(childMeta(view, true), 0, 0));
				const activityLine = renderActivityLine(view, {
					expanded: true,
					finalOutputRendered: Boolean(finalOutput),
				});
				if (activityLine) container.addChild(new Text(activityLine, 0, 0));
				container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
				if (isFailedStatus(view.status) && r.errorMessage)
					container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
				if (r.terminationSignal)
					container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
				if (r.stderr.trim())
					container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));

				for (const item of view.summary.displayItems) {
					if (item.type === "toolCall") {
						container.addChild(new Text(formatToolCallLine(item, callStates), 0, 0));
					}
				}

				if (finalOutput) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
				}

				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
			};

			if (details.mode === "chain") {
				const completedCount = childViews.filter((view) => view.status === "completed").length;
				const activeView = childViews.find(
					(view) => view.status === "pending" || view.status === "running",
				);
				const failedView = [...childViews].reverse().find((view) => isFailedStatus(view.status));
				const unknownView = childViews.find((view) => view.status === "unknown");
				const hasActive = Boolean(activeView);
				const currentView = activeView ?? failedView ?? childViews[childViews.length - 1];
				const currentResult = currentView?.result;
				const currentIndex = currentView ? childViews.indexOf(currentView) : -1;
				const rawCurrentStep = currentResult?.step;
				const currentStep =
					typeof rawCurrentStep === "number" && rawCurrentStep > 0 ? rawCurrentStep : currentIndex + 1;
				const configuredTotal =
					typeof details.totalSteps === "number" && details.totalSteps > 0 ? details.totalSteps : 0;
				const totalSteps = Math.max(configuredTotal, details.results.length, currentStep);
				const statusLabel = activeView
					? activeView.status === "pending"
						? "pending"
						: "running"
					: failedView
						? failedView.status === "aborted"
							? "aborted"
							: "failed"
						: unknownView
							? "unknown"
							: "completed";
				let icon = theme.fg("muted", "?");
				if (hasActive) icon = theme.fg("warning", "⏳");
				else if (failedView) icon = theme.fg("error", "✗");
				else if (!unknownView && completedCount === details.results.length) icon = theme.fg("success", "✓");
				const stepSummary = currentResult
					? `Step ${currentStep}/${totalSteps}: ${currentResult.agent} (${statusLabel}) · ${completedCount}/${totalSteps} completed`
					: `0/${totalSteps} completed`;

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", stepSummary),
							0,
							0,
						),
					);
					container.addChild(new Text(aggregateMeta(true), 0, 0));

					for (let childIndex = 0; childIndex < childViews.length; childIndex++) {
						const view = childViews[childIndex];
						const r = view.result;
						const step = typeof r.step === "number" && r.step > 0 ? r.step : childIndex + 1;
						const header = `${theme.fg("muted", `─── Step ${step}/${totalSteps}: `) + theme.fg("accent", r.agent)} ${resultIcon(view.status)}${resultStatusBadge(r, view.status)}`;
						appendExpandedChild(container, view, header);
					}

					const usageStr = formatUsageStats(totalUsage);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", stepSummary) +
					` · ${aggregateMeta(false)}`;
				for (let childIndex = 0; childIndex < childViews.length; childIndex++) {
					const view = childViews[childIndex];
					const r = view.result;
					const step = typeof r.step === "number" && r.step > 0 ? r.step : childIndex + 1;
					text += `\n\n${theme.fg("muted", `─── Step ${step}/${totalSteps}: `)}${theme.fg("accent", r.agent)} ${resultIcon(view.status)}${resultStatusBadge(r, view.status)} · ${childMeta(view, false)}`;
					text = appendChildSummary(text, view, {
						expanded: false,
						finalOutputRendered: false,
						historyLimit: COLLAPSED_MULTI_ITEM_COUNT,
					});
				}
				const usageStr = formatUsageStats(totalUsage);
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = childViews.filter((view) => view.status === "running").length;
				const pending = childViews.filter((view) => view.status === "pending").length;
				const successCount = childViews.filter((view) => view.status === "completed").length;
				const failedCount = childViews.filter((view) => view.status === "failed").length;
				const abortedCount = childViews.filter((view) => view.status === "aborted").length;
				const unknownCount = childViews.filter((view) => view.status === "unknown").length;
				const failCount = failedCount + abortedCount;
				const doneCount = details.results.length - running - pending;
				const isRunning = running > 0 || pending > 0;
				let icon = theme.fg("success", "✓");
				if (isRunning) icon = theme.fg("warning", "⏳");
				else if (failCount > 0) icon = theme.fg("warning", "◐");
				else if (unknownCount > 0) icon = theme.fg("muted", "?");
				let status = isRunning
					? `${doneCount}/${details.results.length} done, ${running} running, ${pending} pending`
					: `${successCount}/${details.results.length} tasks`;
				if (!isRunning) {
					if (failedCount > 0) status += `, ${failedCount} failed`;
					if (abortedCount > 0) status += `, ${abortedCount} aborted`;
					if (unknownCount > 0) status += `, ${unknownCount} unknown`;
				}

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);
					container.addChild(new Text(aggregateMeta(true), 0, 0));

					for (const view of childViews) {
						const r = view.result;
						const header = `${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${resultIcon(view.status)}${resultStatusBadge(r, view.status)}`;
						appendExpandedChild(container, view, header);
					}

					const usageStr = formatUsageStats(totalUsage);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)} · ${aggregateMeta(false)}`;
				for (const view of childViews) {
					const r = view.result;
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${resultIcon(view.status)}${resultStatusBadge(r, view.status)} · ${childMeta(view, false)}`;
					text = appendChildSummary(text, view, {
						expanded: false,
						finalOutputRendered: false,
						historyLimit: COLLAPSED_MULTI_ITEM_COUNT,
					});
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(totalUsage);
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});
}
