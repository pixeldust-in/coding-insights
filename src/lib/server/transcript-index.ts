import { readFile } from 'fs/promises';
import { computeActiveDuration } from './parsers/jsonl.js';
import { createPersistentFileCache, yieldToEventLoop } from './file-cache.js';

/**
 * One pass over a session transcript, producing everything the dashboard
 * (computed-stats) and the session listings (projects) need. Transcripts are
 * large (GBs in total), so summaries are cached in memory and persisted to disk,
 * keyed by path + mtime + size: after a restart only changed files are re-read.
 *
 * The persisted cache lives outside ~/.claude — the app never writes there — and
 * is disposable: deleting it just triggers a full rescan.
 */
export interface TranscriptSummary {
	/** Earliest ISO timestamp in the file, '' when it has none. */
	startTimestamp: string;
	durationMinutes: number;
	/** User lines carrying a real prompt (not tool results / slash-command echoes). */
	userCount: number;
	/** Assistant turns, deduplicated by message.id (streamed chunks share one id). */
	assistantMessages: number;
	/** Token totals per deduplicated assistant turn; input includes cache read/creation. */
	inputTokens: number;
	outputTokens: number;
	toolCallCount: number;
	modelUsage: Record<string, ModelTokenTotals>;
	toolCounts: Record<string, number>;
	languages: Record<string, number>;
	firstPrompt: string;
	sessionName: string;
}

export interface ModelTokenTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheCreation: number;
}

interface RawLine {
	type?: string;
	timestamp?: string;
	message?: {
		id?: string;
		model?: string;
		content?: unknown;
		usage?: {
			input_tokens?: number;
			output_tokens?: number;
			cache_read_input_tokens?: number;
			cache_creation_input_tokens?: number;
		};
	};
}

const YIELD_EVERY_LINES = 2000;

// Bump version whenever TranscriptSummary or the scan logic changes.
const summaryCache = createPersistentFileCache<TranscriptSummary>({
	name: 'claude-transcripts',
	version: 3,
	scan: scanTranscript
});

/**
 * Summary for one transcript, from cache when its mtime+size are unchanged.
 * Throws when the file cannot be read.
 */
export function getTranscriptSummary(filePath: string): Promise<TranscriptSummary> {
	return summaryCache.get(filePath);
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Update']);

const EXT_TO_LANGUAGE: Record<string, string> = {
	ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
	js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
	py: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin',
	swift: 'Swift', c: 'C', h: 'C', cpp: 'C++', cc: 'C++', cxx: 'C++', hpp: 'C++',
	cs: 'C#', php: 'PHP', svelte: 'Svelte', vue: 'Vue', html: 'HTML', css: 'CSS',
	scss: 'SCSS', sass: 'SCSS', less: 'Less', json: 'JSON', jsonc: 'JSON',
	yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', sql: 'SQL',
	md: 'Markdown', markdown: 'Markdown', mdx: 'Markdown',
	sh: 'Shell', bash: 'Shell', zsh: 'Shell', fish: 'Shell',
	dart: 'Dart', scala: 'Scala', clj: 'Clojure', ex: 'Elixir', exs: 'Elixir',
	lua: 'Lua', r: 'R', pl: 'Perl', proto: 'Protobuf', graphql: 'GraphQL',
	gql: 'GraphQL', tf: 'Terraform', dockerfile: 'Dockerfile'
};

function languageForPath(filePath: string): string | null {
	const base = filePath.split('/').pop() ?? filePath;
	if (base.toLowerCase() === 'dockerfile') return 'Dockerfile';
	const dot = base.lastIndexOf('.');
	if (dot <= 0) return null;
	const ext = base.slice(dot + 1).toLowerCase();
	return EXT_TO_LANGUAGE[ext] ?? ext;
}

/** Extract a user-assigned session name from the "named this session" reminder text */
export function extractSessionName(text: string | undefined): string {
	const m = text?.match(/named this session "([^"]+)"/);
	return m ? m[1].trim() : '';
}

/**
 * Turn raw user-message text into a clean prompt preview.
 * Surfaces slash-command arguments, and drops system reminders / meta wrappers
 * that would otherwise show up as noisy `<system-reminder>…` / `<command-message>…` rows.
 */
export function cleanPromptPreview(text: string | undefined): string {
	const t = (text ?? '').trim();
	if (!t) return '';
	if (t.startsWith('<command-message>') || t.startsWith('<command-name>')) {
		const args = t.match(/<command-args>([\s\S]*?)<\/command-args>/);
		if (args && args[1].trim()) return args[1].trim();
		const name = t.match(/<command-name>([\s\S]*?)<\/command-name>/);
		if (name && name[1].trim()) return name[1].trim();
		return '';
	}
	if (t.startsWith('<system-reminder') || t.startsWith('<local-command')) return '';
	return t;
}

function userText(content: unknown): string {
	if (typeof content === 'string') return content.trim();
	if (Array.isArray(content)) {
		return content
			.filter((b): b is { type: string; text?: string } => !!b && typeof b === 'object')
			.filter((b) => b.type === 'text' && typeof b.text === 'string')
			.map((b) => b.text as string)
			.join(' ')
			.trim();
	}
	return '';
}

async function scanTranscript(filePath: string): Promise<TranscriptSummary> {
	// Async read keeps the server responsive while the file loads; parsing yields
	// periodically below so a large transcript doesn't stall other requests.
	const content = await readFile(filePath, 'utf-8');

	const s: TranscriptSummary = {
		startTimestamp: '',
		durationMinutes: 0,
		userCount: 0,
		assistantMessages: 0,
		inputTokens: 0,
		outputTokens: 0,
		toolCallCount: 0,
		modelUsage: {},
		toolCounts: {},
		languages: {},
		firstPrompt: '',
		sessionName: ''
	};

	const seenAssistantIds = new Set<string>();
	const timestamps: number[] = [];
	let earliestMs = Infinity;
	let lineNo = 0;

	for (const line of content.split('\n')) {
		if (++lineNo % YIELD_EVERY_LINES === 0) await yieldToEventLoop();
		if (!line.trim()) continue;

		let parsed: RawLine;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}

		if (parsed.timestamp) {
			const ms = new Date(parsed.timestamp).getTime();
			if (!isNaN(ms)) {
				timestamps.push(ms);
				if (ms < earliestMs) {
					earliestMs = ms;
					s.startTimestamp = parsed.timestamp;
				}
			}
		}

		const msg = parsed.message;

		if (parsed.type === 'user') {
			if (!msg?.content) continue;
			const text = userText(msg.content);
			if (!text) continue;

			// The user-assigned session name lives in an isMeta reminder.
			if (!s.sessionName) s.sessionName = extractSessionName(text);

			if (!text.startsWith('<command-name>') && !text.startsWith('<local-command')) {
				s.userCount++;
				if (!s.firstPrompt) s.firstPrompt = cleanPromptPreview(text).slice(0, 200);
			}
		} else if (parsed.type === 'assistant') {
			if (!msg) continue;

			// Claude Code writes one line per content block of a reply (thinking, text,
			// tool_use, …), all sharing message.id, and every line repeats the reply's
			// full usage. Count the reply and bill its tokens once, on its first line —
			// but read the content blocks of every line, or tool calls (usually on a
			// later line) are missed.
			const id = msg.id;
			const firstLineOfReply = !id || !seenAssistantIds.has(id);
			if (id) seenAssistantIds.add(id);

			const usage = msg.usage;
			if (firstLineOfReply) {
				s.assistantMessages++;

				if (usage) {
					s.inputTokens +=
						(usage.input_tokens ?? 0) +
						(usage.cache_read_input_tokens ?? 0) +
						(usage.cache_creation_input_tokens ?? 0);
					s.outputTokens += usage.output_tokens ?? 0;
				}

				// Skip synthetic/placeholder "models" like "<synthetic>" — locally-generated
				// error/system turns with zero usage. Real model ids never start with "<".
				const model = msg.model;
				if (model && !model.startsWith('<')) {
					const totals = (s.modelUsage[model] ??= { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
					if (usage) {
						totals.input += usage.input_tokens ?? 0;
						totals.output += usage.output_tokens ?? 0;
						totals.cacheRead += usage.cache_read_input_tokens ?? 0;
						totals.cacheCreation += usage.cache_creation_input_tokens ?? 0;
					}
				}
			}

			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (!block || typeof block !== 'object') continue;
					const b = block as { type?: string; name?: string; input?: Record<string, unknown> };
					if (b.type !== 'tool_use' || !b.name) continue;
					s.toolCallCount++;
					s.toolCounts[b.name] = (s.toolCounts[b.name] || 0) + 1;
					if (EDIT_TOOLS.has(b.name)) {
						const p = b.input?.file_path ?? b.input?.notebook_path ?? b.input?.path;
						if (typeof p === 'string') {
							const lang = languageForPath(p);
							if (lang) s.languages[lang] = (s.languages[lang] || 0) + 1;
						}
					}
				}
			}
		}
	}

	s.durationMinutes = computeActiveDuration(timestamps);
	return s;
}
