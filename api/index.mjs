// Vercel's entry point. Locally, server.mjs does the same job.
import { handle } from '../lib/api.mjs';

export const POST = handle;
