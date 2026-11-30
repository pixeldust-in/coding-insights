import type { ConversationMessage } from './types.js';

export interface ConversationSearchResult {
	query: string;
	/** Matching messages in conversation order. `index` is the position in the full message list. */
	matches: { index: number; id: string }[];
	totalCount: number;
}

/** Longest query accepted; longer input is truncated. */
export const MAX_QUERY_LENGTH = 200;

/** Message prose a reader sees: string content and text blocks (not tool calls or thinking). */
function messageText(msg: ConversationMessage): string {
	if (typeof msg.content === 'string') return msg.content;
	let text = '';
	for (const block of msg.content) {
		if (block.type === 'text' && block.text) text += block.text + '\n';
	}
	return text;
}

/** Case-insensitive substring search over every message of a conversation. */
export function searchConversation(
	messages: ConversationMessage[],
	rawQuery: string
): ConversationSearchResult {
	const query = rawQuery.trim().slice(0, MAX_QUERY_LENGTH);
	const needle = query.toLowerCase();
	const matches: ConversationSearchResult['matches'] = [];
	if (needle) {
		messages.forEach((msg, index) => {
			if (messageText(msg).toLowerCase().includes(needle)) matches.push({ index, id: msg.id });
		});
	}
	return { query, matches, totalCount: messages.length };
}
