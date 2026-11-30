import { readdirSync, readFileSync, statSync, existsSync } from 'fs';
import { join } from 'path';
import { PROJECTS_DIR } from '../config.js';
import { decodeDirName, shortName } from '../parsers/path-codec.js';
import { readAllSessionMeta } from './session-meta.js';
import { cleanPromptPreview, extractSessionName, getTranscriptSummary } from '../transcript-index.js';
import type { Project, SessionsIndex, SessionListItem, SessionMeta } from '../types.js';

export function listProjects(): Project[] {
	const dirs = readdirSync(PROJECTS_DIR, { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.map((d) => d.name);

	const projects: Project[] = [];

	for (const dir of dirs) {
		const projectDir = join(PROJECTS_DIR, dir);
		const { sessionIds, lastActive } = collectProjectSessionSummary(projectDir);
		if (sessionIds.size === 0) continue;

		projects.push({
			dirName: dir,
			decodedPath: decodeDirName(dir),
			sessionCount: sessionIds.size,
			lastActive
		});
	}

	// Sort by last active (most recent first)
	projects.sort((a, b) => (b.lastActive > a.lastActive ? 1 : -1));
	return projects;
}

/**
 * Claude Code stores session metadata in two places that must be merged:
 * - `<sessionId>.jsonl` files in the project dir (current sessions with full transcript)
 * - `sessions-index.json` entries (older sessions whose .jsonl was archived/removed)
 * Neither source is authoritative on its own: recent sessions may not yet appear in
 * the index, and older sessions are only in the index. Dedupe by session id.
 */
function collectProjectSessionSummary(projectDir: string): {
	sessionIds: Set<string>;
	lastActive: string;
} {
	const sessionIds = new Set<string>();
	let lastActive = '';

	try {
		const entries = readdirSync(projectDir);
		for (const f of entries) {
			if (!f.endsWith('.jsonl')) continue;
			sessionIds.add(f.replace(/\.jsonl$/, ''));
			try {
				const mtime = statSync(join(projectDir, f)).mtime.toISOString();
				if (mtime > lastActive) lastActive = mtime;
			} catch {
				// skip
			}
		}
	} catch {
		// skip
	}

	const indexPath = join(projectDir, 'sessions-index.json');
	if (existsSync(indexPath)) {
		try {
			const index: SessionsIndex = JSON.parse(readFileSync(indexPath, 'utf-8'));
			for (const e of index.entries) {
				sessionIds.add(e.sessionId);
				if (e.modified && e.modified > lastActive) lastActive = e.modified;
			}
		} catch {
			// skip
		}
	}

	return { sessionIds, lastActive };
}

export function getProjectDisplayName(dirName: string): string {
	return shortName(decodeDirName(dirName));
}

export async function listAllSessions(): Promise<SessionListItem[]> {
	const projects = listProjects();
	// Projects are listed in parallel; transcript scans share a global concurrency limit.
	const perProject = await Promise.all(
		projects.map(async (p) => {
			const sessions = await listProjectSessions(p.dirName);
			const name = getProjectDisplayName(p.dirName);
			return sessions.map((s) => ({ ...s, projectName: name, projectDir: p.dirName }));
		})
	);
	const all = perProject.flat();
	all.sort((a, b) => (b.modified > a.modified ? 1 : -1));
	return all;
}

export async function listProjectSessions(dirName: string): Promise<SessionListItem[]> {
	const projectDir = join(PROJECTS_DIR, dirName);
	const indexPath = join(projectDir, 'sessions-index.json');
	const metaMap = readAllSessionMeta();
	const sessions = new Map<string, SessionListItem>();

	// 1. Pull entries from sessions-index.json (older, possibly archived sessions)
	if (existsSync(indexPath)) {
		try {
			const index: SessionsIndex = JSON.parse(readFileSync(indexPath, 'utf-8'));
			const parsedAll = await Promise.all(
				index.entries.map((e) => {
					const jsonlPath = join(projectDir, `${e.sessionId}.jsonl`);
					return existsSync(jsonlPath) ? parseJsonlInfo(jsonlPath) : Promise.resolve(undefined);
				})
			);
			index.entries.forEach((e, i) => {
				const meta = metaMap.get(e.sessionId);
				sessions.set(e.sessionId, mergeSessionData(e.sessionId, {
					firstPrompt: e.firstPrompt,
					summary: e.summary,
					messageCount: e.messageCount,
					created: e.created,
					modified: e.modified,
					gitBranch: e.gitBranch
				}, meta, parsedAll[i]));
			});
		} catch {
			// ignore malformed index; JSONL scan below still runs
		}
	}

	// 2. Scan JSONL files — these are the current/recent sessions that may not
	//    yet be recorded in sessions-index.json. Skip ids already captured above.
	let jsonlFiles: string[] = [];
	try {
		jsonlFiles = readdirSync(projectDir).filter((f) => f.endsWith('.jsonl'));
	} catch {
		jsonlFiles = [];
	}

	const pending = jsonlFiles
		.map((file) => ({ file, sessionId: file.replace(/\.jsonl$/, '') }))
		.filter(({ sessionId }) => !sessions.has(sessionId));

	const parsedFiles = await Promise.all(pending.map(({ file }) => parseJsonlInfo(join(projectDir, file))));

	pending.forEach(({ file, sessionId }, i) => {
		const meta = metaMap.get(sessionId);
		const filePath = join(projectDir, file);

		let created = '';
		let modified = '';
		try {
			const stat = statSync(filePath);
			created = stat.birthtime.toISOString();
			modified = stat.mtime.toISOString();
		} catch {
			// skip
		}

		const parsed = parsedFiles[i];
		const firstPrompt = meta?.first_prompt ?? parsed.firstPrompt;
		const userCount = meta?.user_message_count ?? parsed.userCount;
		const assistantCount = meta?.assistant_message_count ?? parsed.assistantCount;

		sessions.set(sessionId, mergeSessionData(sessionId, {
			firstPrompt,
			summary: meta?.summary ?? '',
			messageCount: userCount + assistantCount,
			created: meta?.start_time ?? created,
			modified,
			gitBranch: ''
		}, meta, parsed));
	});

	return [...sessions.values()].sort((a, b) => (b.modified > a.modified ? 1 : -1));
}

interface ParsedJsonlInfo {
	firstPrompt: string;
	sessionName: string;
	userCount: number;
	assistantCount: number;
	inputTokens: number;
	outputTokens: number;
	durationMinutes: number;
}

const EMPTY_JSONL_INFO: ParsedJsonlInfo = {
	firstPrompt: '',
	sessionName: '',
	userCount: 0,
	assistantCount: 0,
	inputTokens: 0,
	outputTokens: 0,
	durationMinutes: 0
};

/** Listing fields for one transcript, from the shared (cached) transcript index. */
async function parseJsonlInfo(filePath: string): Promise<ParsedJsonlInfo> {
	try {
		const t = await getTranscriptSummary(filePath);
		return {
			firstPrompt: t.firstPrompt,
			sessionName: t.sessionName,
			userCount: t.userCount,
			assistantCount: t.assistantMessages,
			inputTokens: t.inputTokens,
			outputTokens: t.outputTokens,
			durationMinutes: t.durationMinutes
		};
	} catch {
		return EMPTY_JSONL_INFO;
	}
}

function mergeSessionData(
	sessionId: string,
	base: {
		firstPrompt: string;
		summary: string;
		messageCount: number;
		created: string;
		modified: string;
		gitBranch: string;
	},
	meta?: SessionMeta,
	parsed?: ParsedJsonlInfo
): SessionListItem {
	const rawFirst = base.firstPrompt || meta?.first_prompt || parsed?.firstPrompt || '';
	const firstPrompt = cleanPromptPreview(rawFirst) || parsed?.firstPrompt || '';
	const sessionName = parsed?.sessionName || extractSessionName(rawFirst);
	return {
		sessionId,
		firstPrompt,
		sessionName: sessionName || undefined,
		summary: base.summary || meta?.summary || '',
		messageCount: base.messageCount || (meta ? meta.user_message_count + meta.assistant_message_count : 0),
		created: base.created || meta?.start_time || '',
		modified: base.modified,
		gitBranch: base.gitBranch || '',
		model: undefined,
		durationMinutes: parsed?.durationMinutes ?? meta?.duration_minutes,
		toolCounts: meta?.tool_counts,
		languages: meta?.languages,
		inputTokens: meta?.input_tokens ?? parsed?.inputTokens,
		outputTokens: meta?.output_tokens ?? parsed?.outputTokens,
		linesAdded: meta?.lines_added,
		linesRemoved: meta?.lines_removed
	};
}

/** The project directory holding a session's transcript, or null if none does. */
export function findProjectDirForSession(sessionId: string): string | null {
	for (const p of listProjects()) {
		if (existsSync(join(PROJECTS_DIR, p.dirName, `${sessionId}.jsonl`))) return p.dirName;
	}
	return null;
}
