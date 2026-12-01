import { serve } from '../src/production.js';
import { postGraphLifecycle } from '../src/routes/graph.js';

export const POST = serve(postGraphLifecycle);
