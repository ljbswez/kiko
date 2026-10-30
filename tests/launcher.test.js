import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { choosePort, compatibleBackend, compatibleFrontend, probe } from '../launcher.mjs';

async function stub(t, data) {
  const server = http.createServer((_request, response) => { response.end(typeof data === 'string' ? data : JSON.stringify(data)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}
test('launcher skips old APIs and reuses a compatible backend', async (t) => {
  const old = await stub(t, { api_version: 3, model_ids: [], models: [] });
  const current = await stub(t, { api_version: 4, model_ids: ['small'], models: [] });
  assert.deepEqual(await choosePort([old, current], '/health', compatibleBackend), { port: current, reuse: true });
});
test('frontend reuse requires matching API target and UI version', () => {
  const info = { app: 'kiko', uiVersion: 2, apiUrl: 'http://127.0.0.1:8788' };
  assert.equal(compatibleFrontend(info, info.apiUrl), true);
  assert.equal(compatibleFrontend(info, 'http://127.0.0.1:8787'), false);
  assert.equal(compatibleFrontend({ ...info, uiVersion: 1 }, info.apiUrl), false);
});
test('launcher rejects occupied incompatible services instead of reusing them', async (t) => {
  const occupied = await stub(t, '<html>unrelated service</html>');
  assert.equal(await probe(occupied), null);
  await assert.rejects(choosePort([occupied], '/health', compatibleBackend), /端口/);
});
