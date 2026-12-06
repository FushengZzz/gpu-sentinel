// 消息/条目的文本提取（无依赖工具模块）。
// 单独成文件的原因：harness.ts 与 tasks/incident.ts 都要用它，放在任一侧都会造成循环依赖。

export interface ContentLike {
	content?: unknown;
}

interface MessageLike {
	role?: string;
	content?: unknown;
}

type TextBlock = { type: "text"; text: string };

function isTextBlock(block: unknown): block is TextBlock {
	return (
		typeof block === "object" &&
		block !== null &&
		(block as { type?: unknown }).type === "text" &&
		typeof (block as { text?: unknown }).text === "string"
	);
}

/** 消息内容 → 纯文本（content 为字符串或块数组都兼容）。 */
export function messageText(message: ContentLike | undefined): string {
	if (message === undefined) return "";
	const { content } = message;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.filter(isTextBlock).map((b) => b.text).join("");
	return "";
}

/** 从条目里取第一条模型消息（assistant 的模型消息即 entry.model[0]）。 */
export function entryMessage(entry: { model?: unknown } | undefined): MessageLike | undefined {
	const messages = entry?.model as MessageLike[] | undefined;
	return messages?.[0];
}
