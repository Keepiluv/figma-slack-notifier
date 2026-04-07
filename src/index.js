const PREFIX_RULES = [
	{ regex: /^\[update\]/i, target: "UPDATE", label: "업데이트 알림" },
	{ regex: /^\[new\]/i, target: "UPDATE", label: "새 디자인 알림" },
	{ regex: /^\[qa\/ios\]/i, target: "IOS", label: "QA 요청 발생" },
	{ regex: /^\[qa\/aos\]/i, target: "AOS", label: "QA 요청 발생" },
];

const STATE_KEY = "figma:last_processed_state";

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		if (request.method === "GET" && url.pathname === "/") {
			return json({
				ok: true,
				message: "Figma polling notifier is running",
			});
		}

		if (request.method === "POST" && url.pathname === "/run") {
			const result = await runPolling(env);
			return json(result);
		}

		return json({ ok: false, error: "Not found" }, 404);
	},

	async scheduled(controller, env, ctx) {
		const result = await runPolling(env);
		console.log("Scheduled run result:", JSON.stringify(result, null, 2));
	},
};

async function runPolling(env) {
	assertRequiredEnv(env);

	const slackSendingEnabled = isSlackSendingEnabled(env);
	const lastState = await getLastProcessedState(env.STATE);
	const comments = await fetchFigmaComments(env.FIGMA_TOKEN, env.FIGMA_FILE_KEY);

	let sentCount = 0;
	let skippedCount = 0;
	let newCommentsCount = 0;
	let latestState = lastState;
	const preview = slackSendingEnabled ? undefined : [];

	for (const comment of comments) {
		if (!shouldConsiderComment(comment)) {
			continue;
		}

		if (!isCommentAfterState(comment, lastState)) {
			continue;
		}

		newCommentsCount++;

		const commentText = extractCommentText(comment);

		if (!commentText) {
			skippedCount++;
			latestState = maxState(latestState, commentToState(comment));
			continue;
		}

		const matchedRule = classifyComment(commentText);

		if (!matchedRule) {
			skippedCount++;
			latestState = maxState(latestState, commentToState(comment));
			continue;
		}

		const webhookUrl = pickWebhook(env, matchedRule.target);
		if (!webhookUrl) {
			throw new Error(`Missing Slack webhook for target: ${matchedRule.target}`);
		}

		const figmaUrl = buildFigmaLink({
			fileKey: comment.file_key || env.FIGMA_FILE_KEY,
			nodeId: comment?.client_meta?.node_id || null,
			commentId: comment.id || null,
		});

		const payload = buildSlackPayload({
			title: matchedRule.label,
			authorName: comment?.user?.handle || "알 수 없음",
			commentText,
			figmaUrl,
		});

		if (!slackSendingEnabled) {
			preview.push({
				target: matchedRule.target,
				commentId: comment.id,
				createdAt: comment.created_at,
				payload,
			});
			console.log(
				"Slack send disabled. Would send:",
				JSON.stringify(
					{
						target: matchedRule.target,
						payload,
					},
					null,
					2
				)
			);
		} else {
			await postToSlack(webhookUrl, payload);
			sentCount++;
		}

		latestState = maxState(latestState, commentToState(comment));
	}

	if (latestState) {
		await env.STATE.put(STATE_KEY, JSON.stringify(latestState));
	}

	return {
		ok: true,
		slackSendingEnabled,
		totalFetched: comments.length,
		newComments: newCommentsCount,
		sentCount,
		skippedCount,
		lastProcessedState: lastState,
		latestState,
		preview: preview || [],
	};
}

function assertRequiredEnv(env) {
	if (!env.FIGMA_TOKEN) {
		throw new Error("Missing FIGMA_TOKEN");
	}
	if (!env.FIGMA_FILE_KEY) {
		throw new Error("Missing FIGMA_FILE_KEY");
	}
	if (!env.STATE) {
		throw new Error("Missing KV binding: STATE");
	}
}

function isSlackSendingEnabled(env) {
	return String(env.ENABLE_SLACK_SEND || "false").toLowerCase() === "true";
}

async function getLastProcessedState(kv) {
	const raw = await kv.get(STATE_KEY);
	if (!raw) return null;

	try {
		const parsed = JSON.parse(raw);

		if (
			parsed &&
			typeof parsed.timestamp === "string" &&
			typeof parsed.commentId === "string"
		) {
			return parsed;
		}

		if (parsed && typeof parsed.timestamp === "string" && parsed.commentId != null) {
			return {
				timestamp: parsed.timestamp,
				commentId: String(parsed.commentId),
			};
		}

		return null;
	} catch {
		// 이전 버전 호환: timestamp 문자열만 저장했을 가능성
		return {
			timestamp: raw,
			commentId: "0",
		};
	}
}

async function fetchFigmaComments(token, fileKey) {
	const url = `https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}/comments`;

	const response = await fetch(url, {
		method: "GET",
		headers: {
			"X-Figma-Token": token,
		},
	});

	const text = await response.text();
	const data = text ? safeJsonParse(text) : null;

	if (!response.ok) {
		console.error("Figma API error:", {
			status: response.status,
			data,
		});
		throw new Error(`Figma comments fetch failed with ${response.status}`);
	}

	return Array.isArray(data?.comments) ? data.comments : [];
}

function shouldConsiderComment(comment) {
	if (!comment) return false;
	if (!comment.created_at) return false;
	if (comment.resolved_at) return false;
	if (comment.parent_id) return false;
	return true;
}

function commentToState(comment) {
	return {
		timestamp: comment.created_at,
		commentId: String(comment.id || "0"),
	};
}

function isCommentAfterState(comment, state) {
	if (!state) return true;

	const commentTime = new Date(comment.created_at).getTime();
	const stateTime = new Date(state.timestamp).getTime();

	if (commentTime > stateTime) return true;
	if (commentTime < stateTime) return false;

	const commentId = String(comment.id || "0");
	const stateCommentId = String(state.commentId || "0");

	return compareNumericLikeStrings(commentId, stateCommentId) > 0;
}

function maxState(a, b) {
	if (!a) return b || null;
	if (!b) return a;

	const aTime = new Date(a.timestamp).getTime();
	const bTime = new Date(b.timestamp).getTime();

	if (aTime > bTime) return a;
	if (aTime < bTime) return b;

	return compareNumericLikeStrings(a.commentId, b.commentId) >= 0 ? a : b;
}

function compareNumericLikeStrings(a, b) {
	const aNum = Number(a);
	const bNum = Number(b);

	if (!Number.isNaN(aNum) && !Number.isNaN(bNum)) {
		if (aNum > bNum) return 1;
		if (aNum < bNum) return -1;
		return 0;
	}

	return String(a).localeCompare(String(b));
}

function extractCommentText(comment) {
	if (typeof comment?.message === "string") {
		return comment.message.trim();
	}
	return "";
}

function classifyComment(text) {
	for (const rule of PREFIX_RULES) {
		if (rule.regex.test(text)) return rule;
	}
	return null;
}

function pickWebhook(env, target) {
	switch (target) {
		case "UPDATE":
			return env.SLACK_WEBHOOK_UPDATE;
		case "IOS":
			return env.SLACK_WEBHOOK_IOS;
		case "AOS":
			return env.SLACK_WEBHOOK_AOS;
		default:
			return null;
	}
}

function buildFigmaLink({ fileKey, nodeId, commentId }) {
	if (!fileKey) return null;

	const base = `https://www.figma.com/design/${fileKey}`;
	const params = new URLSearchParams();

	if (nodeId) {
		params.set("node-id", nodeId);
	}

	const query = params.toString();
	const hash = commentId ? `#${commentId}` : "";

	return `${base}${query ? `?${query}` : ""}${hash}`;
}

function buildSlackPayload({ title, authorName, commentText, figmaUrl }) {
	return {
		text: title,
		blocks: [
			{
				type: "section",
				text: {
					type: "mrkdwn",
					text:
						`*${escapeSlack(title)}*\n` +
						`- 작성자: ${escapeSlack(authorName)}\n` +
						`- 내용: ${escapeSlack(commentText)}\n` +
						`- 자세히: ${figmaUrl ? `<${figmaUrl}|Figma에서 보기>` : "링크 없음"}`,
				},
			},
		],
	};
}

async function postToSlack(webhookUrl, payload) {
	const response = await fetch(webhookUrl, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
		},
		body: JSON.stringify(payload),
	});

	const text = await response.text();

	if (!response.ok) {
		console.error("Slack webhook error:", {
			status: response.status,
			body: text,
		});
		throw new Error(`Slack webhook failed with ${response.status}`);
	}
}

function escapeSlack(text) {
	return String(text ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function safeJsonParse(text) {
	try {
		return JSON.parse(text);
	} catch {
		return { raw: text };
	}
}

function json(data, status = 200) {
	return new Response(JSON.stringify(data, null, 2), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
		},
	});
}