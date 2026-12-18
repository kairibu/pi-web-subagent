import assert from "node:assert/strict";
import test from "node:test";
import extension, { applyChildSessionEvent } from "../extensions/subagent/index.ts";

let registeredTool: any;
extension({
	on() {},
	registerTool(tool: any) {
		registeredTool = tool;
	},
} as any);

const theme = {
	fg(_color: string, text: string) {
		return text;
	},
	bold(text: string) {
		return text;
	},
} as any;

function render(details: any, expanded = false): string {
	const component = registeredTool.renderResult(
		{ content: [{ type: "text", text: "fallback output" }], details },
		{ expanded },
		theme,
		{},
	);
	return component.render(240).join("\n");
}

function usage(turns = 1) {
	return {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		contextTokens: 15,
		turns,
	};
}

function baseResult(overrides: Record<string, any> = {}) {
	return {
		agent: "scout",
		agentSource: "user",
		task: "Inspect auth",
		status: "completed",
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: usage(),
		model: "test/model",
		...overrides,
	};
}

function userMsg(text = "task") {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function assistantMsg(content: any[], overrides: Record<string, any> = {}) {
	return {
		role: "assistant",
		content,
		api: "test",
		provider: "test",
		model: "test/model",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
		...overrides,
	};
}

function toolResultMsg(toolCallId: string, toolName: string) {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: "tool result body should not render" }],
		isError: false,
		timestamp: 3,
	};
}

function toolCall(id: string, name: string, args: Record<string, any>) {
	return { type: "toolCall", id, name, arguments: args };
}

function applyEvents(result: any, events: any[]) {
	for (const event of events) applyChildSessionEvent(result, event);
}

function count(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

test("parallel tool lifecycle: execution end is not reverted to requested before the result message", () => {
	const result = baseResult({
		status: "running",
		exitCode: null,
		messages: [
			userMsg(),
			assistantMsg(
				[
					{ type: "text", text: "Checking both files" },
					toolCall("fast", "read", { path: "/tmp/auth.ts" }),
					toolCall("slow", "bash", { command: "sleep 5" }),
				],
				{ stopReason: "toolUse" },
			),
		],
	});

	applyEvents(result, [
		{ type: "tool_execution_start", toolCallId: "fast", toolName: "read", args: {} },
		{ type: "tool_execution_start", toolCallId: "slow", toolName: "bash", args: {} },
	]);

	let output = render({ mode: "single", results: [result], isError: false });
	assert.match(output, /Activity: executing read×1, bash×1/);
	assert.match(output, /\[executing\]/);
	assert.doesNotMatch(output, /requested/);
	assert.equal(count(output, "/tmp/auth.ts"), 1);

	// The fast call finishes executing, but its toolResult message has not arrived yet.
	applyEvents(result, [{ type: "tool_execution_end", toolCallId: "fast", toolName: "read", result: {}, isError: false }]);
	assert.deepEqual(result.executingToolCallIds, ["slow"]);
	assert.deepEqual(result.executionEndedToolCallIds, ["fast"]);
	assert.equal(result.messages.length, 2);

	output = render({ mode: "single", results: [result], isError: false });
	assert.match(output, /Activity: executing bash×1/);
	assert.doesNotMatch(output, /Activity:.*requested/);
	assert.doesNotMatch(output, /Activity:.*read/);
	assert.match(output, /2 msgs \(1 user, 1 assistant\)|2 msgs/);
	assert.equal(count(output, "/tmp/auth.ts"), 1);

	const expanded = render({ mode: "single", results: [result], isError: false }, true);
	assert.match(expanded, /Activity: executing bash×1/);
	assert.doesNotMatch(expanded, /requested/);
	assert.equal(count(expanded, "/tmp/auth.ts"), 1);

	// Both executions have ended; neither is requested/executing while results are pending.
	applyEvents(result, [{ type: "tool_execution_end", toolCallId: "slow", toolName: "bash", result: {}, isError: false }]);
	output = render({ mode: "single", results: [result], isError: false });
	assert.match(output, /Activity: waiting for tool results/);
	assert.doesNotMatch(output, /requested|executing/);
	assert.equal(result.messages.length, 2);
	assert.match(output, /2 msgs/);

	// Finalized tool-result messages drive message counts, not tool_execution_end.
	applyEvents(result, [{ type: "message_end", message: toolResultMsg("fast", "read") }]);
	assert.equal(result.messages.length, 3);
	output = render({ mode: "single", results: [result], isError: false });
	assert.match(output, /3 msgs/);
	assert.match(output, /Activity: waiting for tool results/);

	applyEvents(result, [{ type: "message_end", message: toolResultMsg("slow", "bash") }]);
	assert.equal(result.messages.length, 4);
	output = render({ mode: "single", results: [result], isError: false });
	assert.match(output, /4 msgs \(1 user, 1 assistant, 2 tool results\)|4 msgs/);
	assert.match(output, /Activity: waiting for model/);
	assert.doesNotMatch(output, /requested|executing|waiting for tool results/);
});

test("message counts stay separate from assistant turns and aggregate role counts", () => {
	const alpha = baseResult({
		agent: "alpha",
		usage: usage(2),
		messages: [
			userMsg(),
			assistantMsg([{ type: "text", text: "done alpha" }, toolCall("a1", "read", { path: "/tmp/a.ts" })]),
			toolResultMsg("a1", "read"),
		],
	});
	const beta = baseResult({
		agent: "beta",
		usage: usage(2),
		messages: [
			userMsg(),
			assistantMsg([toolCall("b1", "grep", { pattern: "needle", path: "/tmp" })]),
			toolResultMsg("b1", "grep"),
			assistantMsg([{ type: "text", text: "done beta" }]),
		],
	});
	const details = { mode: "parallel", results: [alpha, beta], isError: false };

	const collapsed = render(details);
	assert.match(collapsed, /7 msgs · tools: read×1, grep×1/);
	assert.match(collapsed, /─── alpha ✓ · 3 msgs · tools: read×1/);
	assert.match(collapsed, /─── beta ✓ · 4 msgs · tools: grep×1/);
	assert.match(collapsed, /Total: 4 turns/);
	assert.doesNotMatch(collapsed, /tool result body should not render/);

	const expanded = render(details, true);
	assert.match(expanded, /7 msgs \(2 user, 3 assistant, 2 tool results\) · tools: read×1, grep×1/);
	assert.match(expanded, /3 msgs \(1 user, 1 assistant, 1 tool result\)/);
	assert.match(expanded, /4 msgs \(1 user, 2 assistant, 1 tool result\)/);
	assert.match(expanded, /Total: 4 turns/);
	assert.doesNotMatch(expanded, /tool result body should not render/);
});

test("duplicate call IDs count once and cross-child tool state is isolated", () => {
	const duplicate = baseResult({
		agent: "duplicate",
		status: "running",
		exitCode: null,
		messages: [
			userMsg(),
			assistantMsg([
				toolCall("dup", "read", { path: "/tmp/one.ts" }),
				toolCall("dup", "grep", { pattern: "x", path: "/tmp" }),
			]),
		],
	});
	const duplicateOutput = render({ mode: "single", results: [duplicate], isError: false });
	assert.match(duplicateOutput, /tools: read×1/);
	assert.doesNotMatch(duplicateOutput, /grep×1/);
	assert.equal(count(duplicateOutput, "/tmp/one.ts"), 1);
	assert.match(duplicateOutput, /→ grep \/x\/ in \/tmp/);

	const childA = baseResult({
		agent: "childA",
		status: "running",
		exitCode: null,
		messages: [
			userMsg(),
			assistantMsg([toolCall("shared", "read", { path: "/tmp/a.ts" })]),
		],
	});
	const childB = baseResult({
		agent: "childB",
		status: "running",
		exitCode: null,
		messages: [
			userMsg(),
			assistantMsg([toolCall("shared", "read", { path: "/tmp/b.ts" })]),
		],
	});
	applyEvents(childA, [{ type: "tool_execution_start", toolCallId: "shared", toolName: "read", args: {} }]);
	applyEvents(childB, []);

	let parallel = render({ mode: "parallel", results: [childA, childB], isError: false });
	const sectionA = parallel.split("─── childA")[1].split("─── childB")[0];
	const sectionB = parallel.split("─── childB")[1];
	assert.match(sectionA, /Activity: executing read×1/);
	assert.match(sectionB, /Activity: requested read×1/);
	assert.match(sectionA, /\[executing\]/);
	assert.match(sectionB, /\[requested\]/);

	applyEvents(childA, [{ type: "tool_execution_end", toolCallId: "shared", toolName: "read", result: {}, isError: false }]);
	parallel = render({ mode: "parallel", results: [childA, childB], isError: false });
	const endedA = parallel.split("─── childA")[1].split("─── childB")[0];
	const stillB = parallel.split("─── childB")[1];
	assert.match(endedA, /Activity: waiting for tool results/);
	assert.doesNotMatch(endedA, /requested|executing/);
	assert.match(stillB, /Activity: requested read×1/);
});

test("single-agent failed and aborted badges use process status with stop reason as supplementary", () => {
	const aborted = baseResult({
		status: "aborted",
		exitCode: null,
		errorMessage: "Subagent was aborted",
		stopReason: "toolUse",
		messages: [
			userMsg(),
			assistantMsg([toolCall("a1", "read", { path: "/tmp/a.ts" })], { stopReason: "toolUse" }),
		],
	});
	for (const expanded of [false, true]) {
		const output = render({ mode: "single", results: [aborted], isError: true }, expanded);
		assert.match(output, /✗ scout \(user\) \[aborted \(toolUse\)\]/);
		assert.doesNotMatch(output, /\[toolUse\]/);
		assert.doesNotMatch(output, /\[aborted\]/);
	}

	const failed = baseResult({
		status: "failed",
		exitCode: 1,
		errorMessage: "Subagent exited with code 1",
		stopReason: "stop",
		messages: [userMsg(), assistantMsg([{ type: "text", text: "partial" }], { stopReason: "stop" })],
	});
	for (const expanded of [false, true]) {
		const output = render({ mode: "single", results: [failed], isError: true }, expanded);
		assert.match(output, /✗ scout \(user\) \[failed \(stop\)\]/);
		assert.doesNotMatch(output, /\[stop\]/);
	}
});

test("legacy missing fields normalize from evidence or fall back to neutral unknown", () => {
	const completedLegacy: any = baseResult({
		status: undefined,
		exitCode: 0,
		messages: [userMsg(), assistantMsg([{ type: "text", text: "legacy done" }])],
	});
	delete completedLegacy.status;
	let output = render({ mode: "single", results: [completedLegacy], isError: false });
	assert.match(output, /✓ scout \(user\)/);
	assert.doesNotMatch(output, /\[aborted\]|\[unknown\]/);
	assert.match(output, /legacy done/);

	const failedLegacy: any = baseResult({
		status: undefined,
		exitCode: 2,
		errorMessage: "legacy failed",
		messages: [],
	});
	delete failedLegacy.status;
	output = render({ mode: "single", results: [failedLegacy], isError: true });
	assert.match(output, /✗ scout \(user\) \[failed\]/);
	assert.match(output, /Error: legacy failed/);

	const abortedLegacy: any = baseResult({
		status: undefined,
		exitCode: null,
		stopReason: "aborted",
		messages: [],
	});
	delete abortedLegacy.status;
	output = render({ mode: "single", results: [abortedLegacy], isError: true });
	assert.match(output, /✗ scout \(user\) \[aborted\]/);

	const unknownLegacy: any = baseResult({
		status: undefined,
		exitCode: null,
		messages: [],
	});
	delete unknownLegacy.status;
	output = render({ mode: "single", results: [unknownLegacy], isError: false });
	assert.match(output, /\? scout \(user\) \[unknown\]/);
	assert.doesNotMatch(output, /\[aborted\]/);

	const chainOutput = render({ mode: "chain", results: [unknownLegacy], isError: false });
	assert.match(chainOutput, /\? chain Step 1\/1: scout \(unknown\) · 0\/1 completed/);
	assert.match(chainOutput, /\? \[unknown\]/);
	assert.doesNotMatch(chainOutput, /\[aborted\]|chain Step.*\(completed\)/);

	// Legacy chain without totalSteps or step still reports progress from the known results.
	const stepOne: any = baseResult({
		status: undefined,
		exitCode: 0,
		messages: [userMsg(), assistantMsg([{ type: "text", text: "ok" }])],
	});
	delete stepOne.status;
	const stepTwo: any = baseResult({
		status: undefined,
		exitCode: 1,
		errorMessage: "step failed",
		messages: [],
	});
	delete stepTwo.status;
	const legacyChain = { mode: "chain", results: [stepOne, stepTwo], isError: true };
	for (const expanded of [false, true]) {
		const legacyOutput = render(legacyChain, expanded);
		assert.match(legacyOutput, /Step 2\/2: scout \(failed\) · 1\/2 completed/);
		assert.match(legacyOutput, /─── Step 1\/2: scout ✓/);
		assert.match(legacyOutput, /─── Step 2\/2: scout ✗ \[failed\]/);
	}
});

test("empty-result errors show diagnostics rather than no output", () => {
	const emptyDetails = render({ mode: "single", results: [], isError: true });
	assert.match(emptyDetails, /fallback output/);

	const emptyFailure = baseResult({
		status: "failed",
		exitCode: 1,
		errorMessage: "",
		stderr: "fatal: repository not found",
		messages: [],
	});
	for (const expanded of [false, true]) {
		const output = render({ mode: "single", results: [emptyFailure], isError: true }, expanded);
		assert.match(output, /fatal: repository not found/);
		if (!expanded) assert.doesNotMatch(output, /\(no output\)/);
	}

	const parallelEmptyFailure = baseResult({
		status: "failed",
		exitCode: 1,
		errorMessage: "",
		stderr: "worker crashed",
		messages: [],
	});
	const parallelOutput = render({ mode: "parallel", results: [parallelEmptyFailure], isError: true });
	assert.match(parallelOutput, /worker crashed/);
	assert.doesNotMatch(parallelOutput, /\(no output\)/);
});

test("collapsed text activity dedupes against visible history previews and respects limits", () => {
	const whitespaceTail = baseResult({
		status: "running",
		exitCode: null,
		messages: [
			userMsg(),
			assistantMsg([
				{ type: "text", text: "Meaningful progress" },
				{ type: "text", text: "   \n  " },
			]),
		],
	});
	for (const expanded of [false, true]) {
		const output = render({ mode: "single", results: [whitespaceTail], isError: false }, expanded);
		assert.equal(count(output, "Meaningful progress"), 1);
		assert.doesNotMatch(output, /Activity: assistant/);
	}

	const leadingBlank = baseResult({
		status: "running",
		exitCode: null,
		messages: [
			userMsg(),
			assistantMsg([{ type: "text", text: "\n\n\nLeading blank progress" }]),
		],
	});
	const leadingBlankCollapsed = render({ mode: "single", results: [leadingBlank], isError: false }, false);
	assert.match(leadingBlankCollapsed, /Activity: assistant Leading blank progress/);
	const leadingBlankExpanded = render({ mode: "single", results: [leadingBlank], isError: false }, true);
	assert.match(leadingBlankExpanded, /Leading blank progress/);
	assert.doesNotMatch(leadingBlankExpanded, /Activity: assistant Leading blank progress/);

	const makeWhitespaceTail = (whitespaceBlocks: number, agent = "scout") =>
		baseResult({
			agent,
			status: "running",
			exitCode: null,
			messages: [
				userMsg(),
				assistantMsg([
					{ type: "text", text: "Window boundary text" },
					...Array.from({ length: whitespaceBlocks }, () => ({ type: "text", text: "   " })),
				]),
			],
		});

	// Single collapsed history keeps 10 items: 9 trailing blank items keep the text visible,
	// 10 trailing blank items push it out of the visible window.
	let singleVisible = render({ mode: "single", results: [makeWhitespaceTail(9)], isError: false });
	assert.doesNotMatch(singleVisible, /Activity: assistant Window boundary text/);
	let singleHidden = render({ mode: "single", results: [makeWhitespaceTail(10)], isError: false });
	assert.match(singleHidden, /Activity: assistant Window boundary text/);

	// Multi-child collapsed history keeps 5 items per child.
	let multiVisible = render({ mode: "parallel", results: [makeWhitespaceTail(4)], isError: false });
	assert.doesNotMatch(multiVisible, /Activity: assistant Window boundary text/);
	let multiHidden = render({ mode: "parallel", results: [makeWhitespaceTail(5)], isError: false });
	assert.match(multiHidden, /Activity: assistant Window boundary text/);
});

test("collapsed and expanded views agree on badges, tools, errors, output, and activity dedupe in every mode", () => {
	const child = baseResult({
		agent: "worker",
		status: "failed",
		exitCode: 1,
		errorMessage: "Boom",
		stderr: "stderr detail",
		stopReason: "toolUse",
		usage: usage(2),
		messages: [
			userMsg(),
			assistantMsg(
				[
					{ type: "text", text: "Intermediate note" },
					toolCall("w1", "read", { path: "/tmp/work.ts" }),
				],
				{ stopReason: "toolUse" },
			),
			assistantMsg([{ type: "text", text: "Final report text" }], { stopReason: "toolUse" }),
		],
	});
	const detailsByMode = [
		{ mode: "single", results: [child], isError: true },
		{ mode: "chain", results: [child], isError: true, totalSteps: 1 },
		{ mode: "parallel", results: [child], isError: true },
	];
	for (const details of detailsByMode) {
		const collapsed = render(details, false);
		const expanded = render(details, true);
		for (const output of [collapsed, expanded]) {
			assert.match(output, /\[failed \(toolUse\)\]/);
			assert.match(output, /3 msgs/);
			assert.match(output, /tools: read×1/);
			assert.match(output, /Boom/);
			assert.match(output, /stderr detail/);
			assert.match(output, /Final report text/);
			assert.match(output, /→ read \/tmp\/work\.ts/);
		}
		assert.match(expanded, /3 msgs \(1 user, 2 assistant\)/);
	}

	// Running activity call args are annotated in history and compacted in the Activity line
	// in both collapsed and expanded single/chain/parallel views.
	const running = baseResult({
		status: "running",
		exitCode: null,
		messages: [
			userMsg(),
			assistantMsg(
				[
					{ type: "text", text: "Working" },
					toolCall("r1", "read", { path: "/tmp/running.ts" }),
				],
				{ stopReason: "toolUse" },
			),
		],
	});
	const runningModes = [
		{ mode: "single", results: [running], isError: false },
		{ mode: "chain", results: [running], isError: false, totalSteps: 1 },
		{ mode: "parallel", results: [running], isError: false },
	];
	for (const details of runningModes) {
		for (const expanded of [false, true]) {
			const output = render(details, expanded);
			assert.match(output, /Activity: requested read×1/);
			assert.match(output, /→ read \/tmp\/running\.ts \[requested\]/);
			assert.equal(count(output, "/tmp/running.ts"), 1);
			assert.doesNotMatch(output, /Activity: assistant Working/);
		}
	}
});
