import { app } from '@azure/functions';
import { createHttpHandler } from './http.js';
import { createStorage } from './storage.js';

const storage = createStorage(process.env.FEEDBACK_STORAGE_ACCOUNT);
app.http('feedback', {
  methods: ['GET', 'POST', 'PUT'], authLevel: 'anonymous', route: '{*path}',
  handler: createHttpHandler(storage, process.env.FEEDBACK_PUBLIC_URL),
});
