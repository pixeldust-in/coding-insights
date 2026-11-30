import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { searchSession } from '$lib/server/readers/sessions.js';

export const GET: RequestHandler = async ({ params, url }) => {
	const result = await searchSession(params.project, params.session, url.searchParams.get('q') ?? '');
	return json(result);
};
