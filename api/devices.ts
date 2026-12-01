import { serve } from '../src/production.js';
import { deleteDevices, postDevices } from '../src/routes/devices.js';

export const POST = serve(postDevices);
export const DELETE = serve(deleteDevices);
