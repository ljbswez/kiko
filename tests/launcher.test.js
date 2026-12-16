import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { choosePort, compatibleBackend, compatibleFrontend, preferredPorts, probe, workspaceId } from '../launcher.mjs';

async function stub(t, data) {
  const server = http.createServer((_request, response) => { response.end(typeof data === 'string' ? data : JSON.stringify(data)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}
test('launcher skips old APIs and reuses a compatible backend', async (t) => {
  const old = await stub(t, { api_version: 6, model_ids: [], models: [] });
  const current = await stub(t, { api_version: 8, model_ids: ['small'], models: [] });
  assert.deepEqual(await choosePort([old, current], '/health', compatibleBackend), { port: current, reuse: true });
});
test('frontend reuse requires matching API target and UI version', () => {
  const info = { app: 'kiko', uiVersion: 10, apiUrl: 'http://127.0.0.1:8788', workspaceId: 'project-a' };
  assert.equal(compatibleFrontend(info, info.apiUrl), true);
  assert.equal(compatibleFrontend(info, 'http://127.0.0.1:8787'), false);
  assert.equal(compatibleFrontend({ ...info, uiVersion: 1 }, info.apiUrl), false);
  assert.equal(compatibleFrontend(info, info.apiUrl, 'project-b'), false);
  assert.equal(compatibleFrontend(info, info.apiUrl, 'project-a'), true);
});
test('launcher rejects occupied incompatible services instead of reusing them', async (t) => {
  const occupied = await stub(t, '<html>unrelated service</html>');
  assert.equal(await probe(occupied), null);
  await assert.rejects(choosePort([occupied], '/health', compatibleBackend), /端口/);
});

test('source discovery never borrows another checkout or an unidentified old server', async (t) => {
  const other = await stub(t, { api_version: 8, version: '1.0.0', workspace_id: 'other', model_ids: ['small'], models: [] });
  const own = await stub(t, { api_version: 8, version: '1.0.0', workspace_id: 'own', model_ids: ['small'], models: [] });
  assert.deepEqual(await choosePort([other, own], '/health', (health) => compatibleBackend(health, 'own', '1.0.0')), { port: own, reuse: true });
  assert.equal(compatibleBackend({ api_version: 8, model_ids: [], models: [] }, 'own', '1.0.0'), false);
  assert.equal(compatibleBackend({ api_version: 8, workspace_id: 'own', version: 'old', model_ids: [], models: [] }, 'own', '1.0.0'), false);
});

test('workspace identity is stable and last-used ports remain preferred', () => {
  assert.equal(workspaceId('.'), workspaceId('./'));
  assert.notEqual(workspaceId('.'), workspaceId('../Kiko_git'));
  assert.deepEqual(preferredPorts(5173, 3, 5174), [5174, 5173, 5175]);
  assert.deepEqual(preferredPorts(5173, 3, 9999), [5173, 5174, 5175]);
});
