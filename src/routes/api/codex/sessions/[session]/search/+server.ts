import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { searchCodexSession } from '$lib/server/codex/readers/sessions.js';

export const GET: RequestHandler = async ({ params, url }) => {
	const result = await searchCodexSession(params.session, url.searchParams.get('q') ?? '');
	if (!result) throw error(404, 'Session not found');
	return json(result);
};
