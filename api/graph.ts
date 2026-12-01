import { serve } from '../src/production.js';
import { postGraph } from '../src/routes/graph.js';

export const POST = serve(postGraph);
