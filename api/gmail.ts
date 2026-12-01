import { serve } from '../src/production.js';
import { postGmail } from '../src/routes/gmail.js';

export const POST = serve(postGmail);
