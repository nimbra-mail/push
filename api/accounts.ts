import { serve } from '../src/production.js';
import { deleteAccounts, postAccounts } from '../src/routes/accounts.js';

export const POST = serve(postAccounts);
export const DELETE = serve(deleteAccounts);
