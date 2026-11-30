import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { findProjectDirForSession } from '$lib/server/readers/projects.js';
import { searchSession } from '$lib/server/readers/sessions.js';

export const GET: RequestHandler = async ({ params, url }) => {
	const projectDir = findProjectDirForSession(params.session);
	if (!projectDir) throw error(404, 'Session not found');
	const result = await searchSession(projectDir, params.session, url.searchParams.get('q') ?? '');
	return json(result);
};
