import { createReadStream, existsSync } from 'fs';
import { createInterface } from 'readline';
import type { ConversationMessage, ContentBlock } from '../types.js';

interface RawJsonlLine {
	type: string;
	uuid?: string;
	timestamp?: string;
	message?: {
		id?: string;
		role?: string;
		model?: string;
		content?: string | ContentBlock[];
		stop_reason?: string | null;
		usage?: {
			input_tokens?: number;
			output_tokens?: number;
			cache_read_input_tokens?: number;
			cache_creation_input_tokens?: number;
		};
	};
	[key: string]: unknown;
}

function toBlocks(content: string | ContentBlock[]): ContentBlock[] {
	if (Array.isArray(content)) return content;
	return content.trim() ? [{ type: 'text', text: content }] : [];
}

/** Compute active duration from timestamps: sum gaps ≤ 5 min, return minutes */
export function computeActiveDuration(timestamps: number[]): number {
	const MAX_GAP_MS = 5 * 60 * 1000;
	let totalMs = 0;
	for (let i = 1; i < timestamps.length; i++) {
		const gap = timestamps[i] - timestamps[i - 1];
		if (gap <= MAX_GAP_MS) {
			totalMs += gap;
		}
	}
	return totalMs / 60000;
}

export interface SessionTranscript {
	/** Every conversation message, in order, deduplicated. */
	messages: ConversationMessage[];
	/** Active duration (minutes) computed from every timestamped line. */
	activeDurationMinutes: number;
}

/**
 * Stream a JSONL session file once and return all deduplicated conversation
 * messages plus the session's active duration.
 * Assistant lines sharing a message.id (one per content block) are merged into one message.
 */
export async function readSessionTranscript(filePath: string): Promise<SessionTranscript> {
	// Claude Code archives old session transcripts: only a sessions-index.json
	// entry remains, no .jsonl file on disk. Return empty so callers can still
	// show the index-level metadata instead of 500-ing.
	if (!existsSync(filePath)) {
		return { messages: [], activeDurationMinutes: 0 };
	}

	const messagesById = new Map<string, ConversationMessage>();
	const orderedIds: string[] = [];
	const timestamps: number[] = [];
	let userSeq = 0;

	const rl = createInterface({
		input: createReadStream(filePath, { encoding: 'utf-8' }),
		crlfDelay: Infinity
	});

	for await (const line of rl) {
		if (!line.trim()) continue;

		let parsed: RawJsonlLine;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}

		if (parsed.timestamp) {
			const t = new Date(parsed.timestamp).getTime();
			if (!isNaN(t)) timestamps.push(t);
		}

		if (parsed.type !== 'user' && parsed.type !== 'assistant') continue;
		if (!parsed.message) continue;

		const role = parsed.type as 'user' | 'assistant';

		if (role === 'assistant') {
			const msgId = parsed.message.id;
			if (!msgId) continue;

			const msg: ConversationMessage = {
				id: msgId,
				role: 'assistant',
				content: parsed.message.content ?? '',
				timestamp: parsed.timestamp ?? '',
				model: parsed.message.model,
				tokens: {
					input: parsed.message.usage?.input_tokens,
					output: parsed.message.usage?.output_tokens
				}
			};

			// Claude Code writes one line per content block of a reply (e.g. thinking,
			// then text, then tool_use), all sharing message.id. Merge them in order —
			// keeping only the last line dropped the reply's text and thinking.
			const existing = messagesById.get(msgId);
			if (existing) {
				msg.content = [...toBlocks(existing.content), ...toBlocks(msg.content)];
			} else {
				orderedIds.push(msgId);
			}
			messagesById.set(msgId, msg);
		} else {
			// Skip tool_result messages (automatic responses to tool calls)
			const content = parsed.message.content;
			if (Array.isArray(content)) {
				const hasVisibleContent = content.some(
					(b) => b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== ''
				);
				if (!hasVisibleContent) continue;
			} else if (typeof content === 'string' && !content.trim()) {
				continue;
			}

			// Deterministic fallback id, so ids stay stable across paginated requests.
			const id = parsed.uuid ?? `user-${userSeq}`;
			userSeq++;
			const msg: ConversationMessage = {
				id,
				role: 'user',
				content: content ?? '',
				timestamp: parsed.timestamp ?? ''
			};
			if (!messagesById.has(id)) {
				orderedIds.push(id);
			}
			messagesById.set(id, msg);
		}
	}

	const messages = orderedIds.map((id) => messagesById.get(id)!).filter(Boolean);
	return { messages, activeDurationMinutes: computeActiveDuration(timestamps) };
}

/**
 * Quick scan: count messages in a JSONL file without fully parsing content.
 */
export async function countSessionMessages(filePath: string): Promise<number> {
	const seen = new Set<string>();
	let userCount = 0;

	const rl = createInterface({
		input: createReadStream(filePath, { encoding: 'utf-8' }),
		crlfDelay: Infinity
	});

	for await (const line of rl) {
		if (!line.trim()) continue;
		try {
			// Minimal parse - just extract type and message.id
			const typeMatch = line.match(/"type"\s*:\s*"(user|assistant)"/);
			if (!typeMatch) continue;

			if (typeMatch[1] === 'user') {
				userCount++;
			} else {
				const idMatch = line.match(/"id"\s*:\s*"(msg_[^"]+)"/);
				if (idMatch) seen.add(idMatch[1]);
			}
		} catch {
			continue;
		}
	}

	return userCount + seen.size;
}
