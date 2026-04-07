const PREFIX_RULES = [
	{ regex: /^\[update\]/i, target: "UPDATE", label: "업데이트 알림" },
	{ regex: /^\[new\]/i, target: "UPDATE", label: "새 디자인 알림" },
	{ regex: /^\[qa\/ios\]/i, target: "IOS", label: "QA 요청 발생" },
	{ regex: /^\[qa\/aos\]/i, target: "AOS", label: "QA 요청 발생" },
];

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		if (request.method === "GET") {
			return json({
				ok: true,
				message: "Figma -> Slack notifier is running",
			});
		}

		if (request.method !== "POST") {
			return json({ ok: false, error: "Not found" }, 404);
		}

		try {
			const body = await request.json();

			console.log("=== FIGMA WEBHOOK ===");
			console.log(JSON.stringify(body, null, 2));

			if (!isValidFigmaPasscode(body, env)) {
				return json({ ok: false, error: "Invalid Figma passcode" }, 400);
			}

			if (body.event_type === "PING") {
				return json({ ok: true, skipped: "ping" });
			}

			if (body.event_type !== "FILE_COMMENT") {
				return json({ ok: true, skipped: "not file comment" });
			}

			const commentText = extractCommentText(body);

			if (!commentText) {
				return json({ ok: true, skipped: "empty comment" });
			}

			const matchedRule = classifyComment(commentText);

			if (!matchedRule) {
				return json({ ok: true, skipped: "no prefix match" });
			}

			const webhookUrl = pickWebhook(env, matchedRule.target);
			if (!webhookUrl) {
				throw new Error(`Missing Slack webhook for target: ${matchedRule.target}`);
			}

			const fileKey = body?.file_key ?? body?.fileKey ?? null;
			const fileName = body?.file_name ?? body?.fileName ?? "Figma File";
			const nodeId =
				body?.comment?.[0]?.node_id ??
				body?.node_id ??
				body?.comment_node_id ??
				body?.data?.node_id ??
				null;

			const commentId =
				body?.comment_id ??
				body?.comment?.[0]?.comment_id ??
				body?.comment?.[0]?.id ??
				body?.id ??
				null;

			const authorName =
				body?.triggered_by?.handle ??
				body?.triggered_by?.name ??
				body?.user?.handle ??
				body?.user?.name ??
				body?.comment?.[0]?.user?.handle ??
				body?.comment?.[0]?.user?.name ??
				"알 수 없음";

			const figmaUrl = buildFigmaLink({ fileKey, nodeId, commentId });

			const payload = buildSlackPayload({
				title: matchedRule.label,
				authorName,
				commentText,
				figmaUrl,
			});

			await postToSlack(webhookUrl, payload);

			return json({
				ok: true,
				sent: true,
				target: matchedRule.target,
				figmaUrl,
			});
		} catch (error) {
			console.error("Unhandled error:", error);
			return json(
				{
					ok: false,
					error: error instanceof Error ? error.message : "Internal Server Error",
				},
				500
			);
		}
	},
};

function isValidFigmaPasscode(body, env) {
	if (!env.FIGMA_WEBHOOK_PASSCODE) return true;
	return body?.passcode === env.FIGMA_WEBHOOK_PASSCODE;
}

function classifyComment(text) {
	for (const rule of PREFIX_RULES) {
		if (rule.regex.test(text)) {
			return rule;
		}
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

function extractCommentText(body) {
	const possibleFragments =
		body?.comment ??
		body?.data?.comment ??
		body?.comment?.fragments ??
		body?.data?.comment?.fragments ??
		[];

	if (!Array.isArray(possibleFragments)) {
		return "";
	}

	return possibleFragments
		.map((fragment) => {
			if (typeof fragment?.text === "string") return fragment.text;
			if (typeof fragment?.mention === "string") return `@${fragment.mention}`;
			return "";
		})
		.join("")
		.trim();
}

function buildFigmaLink({ fileKey, nodeId, commentId }) {
	if (!fileKey) return null;

	const base = `https://www.figma.com/design/${fileKey}`;

	if (nodeId && commentId) {
		return `${base}?node-id=${encodeURIComponent(nodeId)}#${commentId}`;
	}

	if (commentId) {
		return `${base}#${commentId}`;
	}

	return base;
}

function buildSlackPayload({ title, authorName, commentText, figmaUrl }) {
	const safeAuthor = escapeSlack(authorName);
	const safeComment = escapeSlack(commentText);

	return {
		text: title,
		blocks: [
			{
				type: "section",
				text: {
					type: "mrkdwn",
					text:
						`*${escapeSlack(title)}*\n` +
						`- 작성자: ${safeAuthor}\n` +
						`- 내용: ${safeComment}\n` +
						`- 자세히: ${figmaUrl ? `<${figmaUrl}|Figma에서 보기>` : "링크 없음"}`,
				},
			},
		],
	};
}

function escapeSlack(text) {
	return String(text ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

async function postToSlack(webhookUrl, payload) {
	if (!webhookUrl) {
		throw new Error("Missing Slack webhook URL");
	}

	const response = await fetch(webhookUrl, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
		},
		body: JSON.stringify(payload),
	});

	const text = await response.text();

	if (!response.ok) {
		console.error("Slack webhook error", {
			status: response.status,
			body: text,
		});
		throw new Error(`Slack webhook failed with ${response.status}`);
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