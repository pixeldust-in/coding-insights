import { readdirSync, statSync, existsSync } from 'fs';
import { join } from 'path';
import { CODEX_SESSIONS_DIR } from '../config.js';
import {
	streamCodexSessionMessages,
	scanCodexSessionMeta,
	fullScanCodexSession,
	type CodexSessionScan
} from '../parsers/codex-jsonl.js';
import type { CodexSessionListItem } from '../types.js';
import type { ConversationMessage } from '../../types.js';
import { renderMessagesMarkdown } from '../../readers/sessions.js';
import { createPersistentFileCache, createRecentFileCache } from '../../file-cache.js';
import { searchConversation, type ConversationSearchResult } from '../../conversation-search.js';

// Codex rollouts are large (GBs in total, single files of 300MB+). Per-file
// results are cached by path+mtime+size and persisted, so only rollouts that
// changed since the last run are re-read. Bump a version when its scanner changes.
const metaCache = createPersistentFileCache<CodexSessionListItem | null>({
	name: 'codex-session-meta',
	version: 1,
	scan: scanCodexSessionMeta
});
const scanCache = createPersistentFileCache<CodexSessionScan>({
	name: 'codex-session-scan',
	version: 1,
	scan: fullScanCodexSession
});

/** Full-scan totals (messages, tokens, tool calls, duration) for one rollout, cached. */
export function getCodexSessionScan(filePath: string): Promise<CodexSessionScan> {
	return scanCache.get(filePath);
}

// Recently opened conversations, fully parsed, so paging reuses one parse.
const conversationCache = createRecentFileCache<ConversationMessage[]>({
	max: 4,
	load: async (filePath) =>
		(await streamCodexSessionMessages(filePath, { offset: 0, limit: Number.MAX_SAFE_INTEGER })).messages
});

/** A page of a conversation, deep-copied so markdown rendering never mutates the cache. */
async function loadMessagePage(
	filePath: string,
	offset: number,
	limit: number
): Promise<{ messages: ConversationMessage[]; totalCount: number }> {
	const all = await conversationCache.get(filePath);
	const messages = structuredClone(all.slice(offset, offset + limit));
	await renderMessagesMarkdown(messages);
	return { messages, totalCount: all.length };
}

export function findAllSessionFiles(): string[] {
	const files: string[] = [];

	if (!existsSync(CODEX_SESSIONS_DIR)) return files;

	// Walk YYYY/MM/DD structure
	try {
		for (const year of readdirSync(CODEX_SESSIONS_DIR)) {
			const yearDir = join(CODEX_SESSIONS_DIR, year);
			if (!statSync(yearDir).isDirectory()) continue;

			for (const month of readdirSync(yearDir)) {
				const monthDir = join(yearDir, month);
				if (!statSync(monthDir).isDirectory()) continue;

				for (const day of readdirSync(monthDir)) {
					const dayDir = join(monthDir, day);
					if (!statSync(dayDir).isDirectory()) continue;

					for (const file of readdirSync(dayDir)) {
						if (file.endsWith('.jsonl')) {
							files.push(join(dayDir, file));
						}
					}
				}
			}
		}
	} catch {
		// partial read is fine
	}

	return files;
}

export async function listAllCodexSessions(): Promise<CodexSessionListItem[]> {
	const files = findAllSessionFiles();
	const metas = await Promise.all(files.map((f) => metaCache.get(f).catch(() => null)));
	const sessions = metas.filter((m): m is CodexSessionListItem => m !== null);

	// Sort by timestamp descending
	sessions.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
	return sessions;
}

export function findSessionFile(sessionId: string): string | null {
	const files = findAllSessionFiles();
	return files.find((f) => f.includes(sessionId)) || null;
}

export async function loadCodexSession(
	sessionId: string,
	offset = 0,
	limit = 50
): Promise<{ messages: ConversationMessage[]; totalCount: number } | null> {
	const filePath = findSessionFile(sessionId);
	if (!filePath) return null;
	return loadMessagePage(filePath, offset, limit);
}

export async function loadCodexSessionMessages(
	sessionId: string,
	offset: number,
	limit: number
): Promise<{ messages: ConversationMessage[]; totalCount: number }> {
	const filePath = findSessionFile(sessionId);
	if (!filePath) return { messages: [], totalCount: 0 };
	return loadMessagePage(filePath, offset, limit);
}

/** Find the messages of a Codex session that contain `query`; null when the session is unknown. */
export async function searchCodexSession(
	sessionId: string,
	query: string
): Promise<ConversationSearchResult | null> {
	const filePath = findSessionFile(sessionId);
	if (!filePath) return null;
	return searchConversation(await conversationCache.get(filePath), query);
}
