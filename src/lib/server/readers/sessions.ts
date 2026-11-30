import { join } from 'path';
import { PROJECTS_DIR } from '../config.js';
import { readSessionTranscript, type SessionTranscript } from '../parsers/jsonl.js';
import { getSessionMeta } from './session-meta.js';
import { getSessionFacets } from './session-facets.js';
import { createRecentFileCache } from '../file-cache.js';
import { searchConversation, type ConversationSearchResult } from '../conversation-search.js';
import { renderMarkdown } from '../markdown.js';
import type { ConversationMessage, SessionMeta, SessionFacets, TextBlock } from '../types.js';

export interface SessionDetail {
	sessionId: string;
	projectDir: string;
	messages: ConversationMessage[];
	totalCount: number;
	meta: SessionMeta | undefined;
	facets: SessionFacets | undefined;
	firstPrompt: string;
	activeDurationMinutes: number;
}

// Parsed transcripts of recently opened sessions. Opening a conversation and
// paging through it ("load more") reuse one parse instead of re-streaming the
// whole file (some are 100MB+) on every request. Kept small since a single
// large transcript can hold a lot of message data.
const transcriptCache = createRecentFileCache<SessionTranscript>({ max: 4, load: readSessionTranscript });
const getSessionTranscript = (filePath: string) => transcriptCache.get(filePath);

/**
 * A page of messages, deep-copied so markdown rendering (which mutates messages)
 * never touches the cached raw transcript.
 */
async function getMessagePage(
	filePath: string,
	offset: number,
	limit: number
): Promise<{ messages: ConversationMessage[]; totalCount: number; activeDurationMinutes: number }> {
	const t = await getSessionTranscript(filePath);
	return {
		messages: structuredClone(t.messages.slice(offset, offset + limit)),
		totalCount: t.messages.length,
		activeDurationMinutes: t.activeDurationMinutes
	};
}

export async function loadSession(
	projectDir: string,
	sessionId: string,
	offset = 0,
	limit = 50
): Promise<SessionDetail> {
	const filePath = join(PROJECTS_DIR, projectDir, `${sessionId}.jsonl`);
	const { messages, totalCount, activeDurationMinutes } = await getMessagePage(filePath, offset, limit);
	const meta = getSessionMeta(sessionId);
	const facets = getSessionFacets(sessionId);

	// Extract first prompt from messages when meta is unavailable
	let firstPrompt = meta?.first_prompt || '';
	if (!firstPrompt) {
		for (const msg of messages) {
			if (msg.role !== 'user') continue;
			const text = typeof msg.content === 'string'
				? msg.content
				: msg.content
					.filter((b): b is { type: 'text'; text: string } => b.type === 'text')
					.map((b) => b.text)
					.join(' ');
			if (text.trim()) {
				firstPrompt = text.trim().slice(0, 200);
				break;
			}
		}
	}

	await renderMessagesMarkdown(messages);

	return { sessionId, projectDir, messages, totalCount, meta, facets, firstPrompt, activeDurationMinutes };
}

/**
 * Load every message of a session without pagination or HTML rendering.
 * Used by the transcript export endpoint, which needs the raw markdown text.
 */
export async function loadFullSession(
	projectDir: string,
	sessionId: string
): Promise<{ messages: ConversationMessage[]; totalCount: number }> {
	const filePath = join(PROJECTS_DIR, projectDir, `${sessionId}.jsonl`);
	const { messages } = await getSessionTranscript(filePath);
	return { messages: structuredClone(messages), totalCount: messages.length };
}

/** Find the messages of a session that contain `query` (searches the whole transcript). */
export async function searchSession(
	projectDir: string,
	sessionId: string,
	query: string
): Promise<ConversationSearchResult> {
	const filePath = join(PROJECTS_DIR, projectDir, `${sessionId}.jsonl`);
	const { messages } = await getSessionTranscript(filePath);
	return searchConversation(messages, query);
}

export async function loadSessionMessages(
	projectDir: string,
	sessionId: string,
	offset: number,
	limit: number
): Promise<{ messages: ConversationMessage[]; totalCount: number }> {
	const filePath = join(PROJECTS_DIR, projectDir, `${sessionId}.jsonl`);
	const { messages, totalCount } = await getMessagePage(filePath, offset, limit);
	await renderMessagesMarkdown(messages);
	return { messages, totalCount };
}

export async function renderMessagesMarkdown(messages: ConversationMessage[]): Promise<void> {
	for (const msg of messages) {
		if (typeof msg.content === 'string') {
			if (msg.content.trim()) {
				const html = await renderMarkdown(msg.content);
				msg.content = [{ type: 'text', text: msg.content, renderedHtml: html }];
			}
			continue;
		}
		for (const block of msg.content) {
			if (block.type === 'text' && block.text) {
				(block as TextBlock).renderedHtml = await renderMarkdown(block.text);
			}
		}
	}
}
