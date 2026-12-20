import type { APIRoute } from 'astro';
import { speciesFeedResponse } from '../../../lib/feed-endpoints';

export const prerender = true;

export const GET: APIRoute = () => speciesFeedResponse('es');
