import { test } from 'node:test';
import assert from 'node:assert/strict';
// The auth middleware needs a valid secret even for unauthenticated requests.
process.env.JWT_SECRET = 'community-test-secret-at-least-32-characters';
const appPromise = import('../src/app');

test('community projects cannot be listed without authentication', async () => {
  const { default: app } = await appPromise;
  const response = await app.request('/api/v1/community/projects');
  assert.equal(response.status, 401);
});

test('community projects cannot be changed without authentication', async () => {
  const { default: app } = await appPromise;
  const response = await app.request('/api/v1/community/projects/00000000-0000-0000-0000-000000000000', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(response.status, 401);
});
