import { readdirSync } from 'fs';
import { join } from 'path';
import { PROJECTS_DIR } from '../config.js';
import { decodeDirName, shortName } from '../parsers/path-codec.js';
import { getTranscriptSummary, type ModelTokenTotals, type TranscriptSummary } from '../transcript-index.js';
import type {
	StatsCache,
	ModelUsage,
	DailyProjectActivity,
	DailyProjectTokens,
	ProjectTokenUsage
} from '../types.js';

/**
 * The complete payload the Claude dashboard page consumes. Historically these
 * fields were stitched together from `~/.claude/stats-cache.json` (model/activity
 * series) and `~/.claude/usage-data/session-meta/*.json` (per-project series, tool
 * and language counts). Both are written by the Claude Code CLI's telemetry job,
 * which stopped producing them — leaving the charts blank. We now derive everything
 * on demand from the raw session transcripts under ~/.claude/projects/, which are
 * always present and current.
 */
export interface ComputedDashboardData {
	stats: StatsCache;
	toolCounts: Record<string, number>;
	languages: Record<string, number>;
	totalTokens: number;
	activeDays: number;
	dailyProjectActivity: DailyProjectActivity[];
	dailyProjectTokens: DailyProjectTokens[];
	projectTokenUsage: ProjectTokenUsage[];
}

interface SessionScan {
	sessionId: string;
	date: string; // YYYY-MM-DD of session start, '' when the file has no timestamps
	hour: number | null; // local hour of session start
	messageCount: number;
	toolCallCount: number;
	durationMinutes: number;
	startTimestamp: string; // earliest ISO timestamp seen, for firstSessionDate
	// Token totals split so callers can pick the right scale per chart.
	modelUsage: Record<string, ModelTokenTotals>;
	toolCounts: Record<string, number>;
	languages: Record<string, number>;
}

/** Per-session view of a cached transcript summary, as the aggregation below uses it. */
function toSessionScan(sessionId: string, t: TranscriptSummary): SessionScan {
	return {
		sessionId,
		date: t.startTimestamp ? t.startTimestamp.split('T')[0] : '',
		hour: t.startTimestamp ? new Date(t.startTimestamp).getHours() : null,
		messageCount: t.userCount + t.assistantMessages,
		toolCallCount: t.toolCallCount,
		durationMinutes: t.durationMinutes,
		startTimestamp: t.startTimestamp,
		modelUsage: t.modelUsage,
		toolCounts: t.toolCounts,
		languages: t.languages
	};
}

/** Enumerate every top-level `<sessionId>.jsonl` transcript across all project dirs. */
function listSessionFiles(): { filePath: string; sessionId: string; project: string }[] {
	const out: { filePath: string; sessionId: string; project: string }[] = [];
	let dirs: string[];
	try {
		dirs = readdirSync(PROJECTS_DIR, { withFileTypes: true })
			.filter((d) => d.isDirectory())
			.map((d) => d.name);
	} catch {
		return out;
	}

	for (const dir of dirs) {
		const projectDir = join(PROJECTS_DIR, dir);
		const project = shortName(decodeDirName(dir)) || 'Unknown';
		let files: string[];
		try {
			files = readdirSync(projectDir).filter((f) => f.endsWith('.jsonl'));
		} catch {
			continue;
		}
		for (const f of files) {
			out.push({
				filePath: join(projectDir, f),
				sessionId: f.replace(/\.jsonl$/, ''),
				project
			});
		}
	}
	return out;
}

/**
 * Compute the full dashboard payload live from session transcripts. Transcript
 * summaries come from the shared transcript index (memory + disk cache keyed by
 * path+mtime+size), so only files that changed since the last run are re-read.
 */
export async function computeClaudeStats(): Promise<ComputedDashboardData> {
	const sessionFiles = listSessionFiles();

	const dailyMap = new Map<string, { messageCount: number; sessionCount: number; toolCallCount: number }>();
	const dailyModelTokenMap = new Map<string, Map<string, number>>(); // date -> model -> input+output
	const modelUsage: Record<string, ModelUsage> = {};
	const hourCounts: Record<string, number> = {};
	const toolCounts: Record<string, number> = {};
	const languages: Record<string, number> = {};

	const projectDailyMap = new Map<string, Map<string, number>>(); // date -> project -> messages
	const projectDailyTokenMap = new Map<string, Map<string, { input: number; output: number }>>();
	const projectTokenMap = new Map<string, { input: number; output: number }>();
	const projectTotalMessages = new Map<string, number>();

	let totalSessions = 0;
	let totalMessages = 0;
	let totalTokens = 0;
	let firstSessionTs = '';
	const longestSession = { sessionId: '', duration: 0, messageCount: 0, timestamp: '' };

	const scans = await Promise.all(
		sessionFiles.map(async (sf) => {
			try {
				const scan = toSessionScan(sf.sessionId, await getTranscriptSummary(sf.filePath));
				return { sf, scan };
			} catch {
				return null;
			}
		})
	);

	for (const entry of scans) {
		if (!entry) continue;
		const { sf, scan } = entry;
		if (!scan.date) continue; // skip empty/corrupt transcripts with no timestamps

		totalSessions++;
		totalMessages += scan.messageCount;

		if (firstSessionTs === '' || scan.startTimestamp < firstSessionTs) {
			firstSessionTs = scan.startTimestamp;
		}
		if (scan.durationMinutes > longestSession.duration) {
			longestSession.sessionId = scan.sessionId;
			longestSession.duration = scan.durationMinutes;
			longestSession.messageCount = scan.messageCount;
			longestSession.timestamp = scan.startTimestamp;
		}

		const date = scan.date;
		const daily = dailyMap.get(date) || { messageCount: 0, sessionCount: 0, toolCallCount: 0 };
		daily.messageCount += scan.messageCount;
		daily.sessionCount++;
		daily.toolCallCount += scan.toolCallCount;
		dailyMap.set(date, daily);

		if (scan.hour !== null) {
			const h = String(scan.hour);
			hourCounts[h] = (hourCounts[h] || 0) + 1;
		}

		for (const [tool, count] of Object.entries(scan.toolCounts)) {
			toolCounts[tool] = (toolCounts[tool] || 0) + count;
		}
		for (const [lang, count] of Object.entries(scan.languages)) {
			languages[lang] = (languages[lang] || 0) + count;
		}

		// Token aggregation by model.
		let sessionInputWithCache = 0;
		let sessionOutput = 0;
		for (const [model, t] of Object.entries(scan.modelUsage)) {
			const mu = (modelUsage[model] ??= {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				webSearchRequests: 0,
				costUSD: 0
			});
			mu.inputTokens += t.input;
			mu.outputTokens += t.output;
			mu.cacheReadInputTokens += t.cacheRead;
			mu.cacheCreationInputTokens += t.cacheCreation;

			totalTokens += t.input + t.output + t.cacheRead + t.cacheCreation;

			// "Tokens by model" chart uses raw input+output (cache excluded), matching
			// the scale the CLI's stats-cache used.
			if (!dailyModelTokenMap.has(date)) dailyModelTokenMap.set(date, new Map());
			const dayModel = dailyModelTokenMap.get(date)!;
			dayModel.set(model, (dayModel.get(model) || 0) + t.input + t.output);

			// Per-project token charts historically counted cache tokens as input.
			sessionInputWithCache += t.input + t.cacheRead + t.cacheCreation;
			sessionOutput += t.output;
		}

		// Per-project aggregation.
		const project = sf.project;
		if (!projectDailyMap.has(date)) projectDailyMap.set(date, new Map());
		const dayMsg = projectDailyMap.get(date)!;
		dayMsg.set(project, (dayMsg.get(project) || 0) + scan.messageCount);

		if (!projectDailyTokenMap.has(date)) projectDailyTokenMap.set(date, new Map());
		const dayTok = projectDailyTokenMap.get(date)!;
		const dt = dayTok.get(project) || { input: 0, output: 0 };
		dt.input += sessionInputWithCache;
		dt.output += sessionOutput;
		dayTok.set(project, dt);

		const pt = projectTokenMap.get(project) || { input: 0, output: 0 };
		pt.input += sessionInputWithCache;
		pt.output += sessionOutput;
		projectTokenMap.set(project, pt);

		projectTotalMessages.set(project, (projectTotalMessages.get(project) || 0) + scan.messageCount);
	}

	// Top 8 projects by total messages; the rest collapse into "Other".
	const topProjects = new Set(
		Array.from(projectTotalMessages.entries())
			.sort((a, b) => b[1] - a[1])
			.slice(0, 8)
			.map(([p]) => p)
	);
	const resolveProject = (p: string) => (topProjects.has(p) ? p : 'Other');

	const dailyProjectActivity: DailyProjectActivity[] = Array.from(projectDailyMap.entries())
		.map(([date, dayMap]) => {
			const byProject: Record<string, number> = {};
			for (const [project, count] of dayMap) {
				const r = resolveProject(project);
				byProject[r] = (byProject[r] || 0) + count;
			}
			return { date, byProject };
		})
		.sort((a, b) => a.date.localeCompare(b.date));

	const dailyProjectTokens: DailyProjectTokens[] = Array.from(projectDailyTokenMap.entries())
		.map(([date, dayMap]) => {
			const byProject: Record<string, { input: number; output: number }> = {};
			for (const [project, tokens] of dayMap) {
				const r = resolveProject(project);
				if (!byProject[r]) byProject[r] = { input: 0, output: 0 };
				byProject[r].input += tokens.input;
				byProject[r].output += tokens.output;
			}
			return { date, byProject };
		})
		.sort((a, b) => a.date.localeCompare(b.date));

	const collapsedTokens = new Map<string, { input: number; output: number }>();
	for (const [project, tokens] of projectTokenMap) {
		const r = resolveProject(project);
		const existing = collapsedTokens.get(r) || { input: 0, output: 0 };
		existing.input += tokens.input;
		existing.output += tokens.output;
		collapsedTokens.set(r, existing);
	}
	const projectTokenUsage: ProjectTokenUsage[] = Array.from(collapsedTokens.entries())
		.map(([project, tokens]) => ({
			project,
			totalTokens: tokens.input + tokens.output,
			inputTokens: tokens.input,
			outputTokens: tokens.output
		}))
		.sort((a, b) => b.totalTokens - a.totalTokens);

	const dailyActivity = Array.from(dailyMap.entries())
		.map(([date, d]) => ({ date, ...d }))
		.sort((a, b) => a.date.localeCompare(b.date));

	const dailyModelTokens = Array.from(dailyModelTokenMap.entries())
		.map(([date, modelMap]) => ({ date, tokensByModel: Object.fromEntries(modelMap) }))
		.sort((a, b) => a.date.localeCompare(b.date));

	const lastComputedDate = dailyActivity.length
		? dailyActivity[dailyActivity.length - 1].date
		: '';

	const stats: StatsCache = {
		version: 1,
		lastComputedDate,
		dailyActivity,
		dailyModelTokens,
		modelUsage,
		totalSessions,
		totalMessages,
		longestSession,
		firstSessionDate: firstSessionTs || new Date().toISOString(),
		hourCounts
	};

	return {
		stats,
		toolCounts,
		languages,
		totalTokens,
		activeDays: dailyMap.size,
		dailyProjectActivity,
		dailyProjectTokens,
		projectTokenUsage
	};
}
