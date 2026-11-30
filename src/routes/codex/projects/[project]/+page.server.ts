import type { PageServerLoad } from './$types';
import { listAllCodexSessions, getCodexSessionScan } from '$lib/server/codex/readers/sessions.js';
import { shortName } from '$lib/server/parsers/path-codec.js';

export const load: PageServerLoad = async ({ params }) => {
	const cwd = decodeURIComponent(params.project);
	const allSessions = await listAllCodexSessions();
	const sessions = allSessions.filter((s) => s.cwd === cwd);
	const displayName = shortName(cwd);

	// Full-scan each session for tokens, tool calls, duration
	let totalMessages = 0;
	let totalTokens = 0;
	let totalToolCalls = 0;
	let totalDurationMinutes = 0;

	const scans = await Promise.all(
		sessions.map((s) => getCodexSessionScan(s.filePath).catch(() => null))
	);

	for (let i = 0; i < sessions.length; i++) {
		const scan = scans[i];
		if (!scan) {
			totalMessages += sessions[i].messageCount;
			continue;
		}
		totalMessages += scan.messageCount;
		totalTokens += scan.totalInputTokens + scan.totalOutputTokens;
		const toolCalls = Object.values(scan.functionCallCounts).reduce((a, b) => a + b, 0);
		totalToolCalls += toolCalls;
		totalDurationMinutes += scan.durationMinutes;
	}

	return {
		cwd,
		displayName,
		sessions,
		metrics: {
			totalMessages,
			totalTokens,
			totalToolCalls,
			totalDurationMinutes
		}
	};
};
