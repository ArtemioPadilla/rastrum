import type { APIRoute } from 'astro';
import { observationFeedResponse } from '../../../lib/feed-endpoints';

export const prerender = true;

export const GET: APIRoute = () => observationFeedResponse('es');
