// Exercise both directions against a trusted build from the old Go checkout.
// No live Canvi address, user data, machine agent or external service is used.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'

const original = process.argv[2]
assert.ok(original, 'Pass the path to a trusted original Canvi binary')
const rust = process.env.CANVI_TEST_BIN || resolve('target/release/canvi')
const root = mkdtempSync(join(tmpdir(), 'canvi-compat-'))
const owner = 'owner@test'
let id, link, latest
const chat = {owner, host: 'fixture', title: 'Compatibility', agent: 'requested',
  msgs: [{by: owner, text: 'Check the view', time: '2026-03-01T00:00:00Z'}]}

async function run(binary, round) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const host = '127.0.0.1:' + probe.address().port
  probe.close()
  await once(probe, 'close')
  const proc = spawn(binary, ['serve', '--data', root, '--addr', host, '--dev-user', owner],
    {stdio: ['ignore', 'ignore', 'inherit']})
  const exit = once(proc, 'exit')
  const api = async (path, method = 'GET', body, expected = 200, login = owner, extra = {}) => {
    const res = await fetch('http://' + host + path, {method, headers: {'X-Canvi': '1',
      'X-Dev-User': login, 'Content-Type': 'application/json', ...extra}, body: JSON.stringify(body)})
    assert.equal(res.status, expected, method + ' ' + (path.startsWith('/c/') ? 'content' : path))
    return res.headers.get('content-type')?.includes('application/json') ? res.json() : res.text()
  }
  try {
    for (let i = 0; i < 150; i++) {
      if (proc.exitCode !== null) throw Error('server exited at startup')
      if (await fetch('http://' + host + '/api/me').then(r => r.ok, () => false)) break
      await delay(40)
    }
    if (!round) id = (await api('/api/a', 'POST', {title: 'Round trip'})).artifact.id
    const a = '/api/a/' + id, d = a + '/d/rows/r1', c = a + '/d/_chats/inbox'
    if (!round) {
      await api(a, 'PATCH', {grants: {'reader@test': 'view', 'editor@test': 'edit'}})
      await api(c, 'PUT', chat)
    } else {
      assert.equal(await api(link), latest)
      assert.deepEqual((await api(d)).data, {round: round - 1, retained: true})
      assert.equal((await api(c)).data.msgs[0].text, chat.msgs[0].text)
    }
    const head = (await api(a)).head
    assert.equal(head, round)
    latest = '<p>revision ' + (head + 1) + '</p>'
    await api(a + '/v?base=' + head, 'POST', {files: {'index.html': latest}})
    await api(d, round ? 'PATCH' : 'PUT', round ? {round} : {round, retained: true},
      200, owner, {'If-Match': String(round)})
    link = (await api(a + '/view')).src
    assert.equal(await api(link, 'GET', undefined, 200, 'reader@test'), latest)
    const eventLog = () => readFileSync(join(root, 'events.jsonl')).length
    const before = [await api(a), await api(d), await api(c), eventLog()]
    const stale = await api(d, 'PUT', {bad: true}, 409, owner, {'If-Match': String(round)})
    assert.equal(stale.v, round + 1)
    const conflict = await api(a + '/v?base=' + head, 'POST', {files: {}}, 409)
    assert.equal(conflict.head, head + 1)
    await api(d, 'PUT', {bad: true}, 403, 'reader@test')
    await api(a, 'PATCH', {access: 'tailnet'}, 403, 'editor@test')
    await api(c, 'GET', undefined, 404, 'editor@test')
    await api(c, 'PUT', {...chat, owner: 'editor@test'}, 400, 'editor@test')
    await api(link, 'GET', undefined, 404, 'stranger@test')
    await api(link.replace(/\.[^./]+\/index/, '.broken/index'), 'GET', undefined, 404)
    assert.deepEqual([await api(a), await api(d), await api(c), eventLog()], before)
    assert.equal(await api(a + '/f/index.html?v=1'), '<p>revision 1</p>')
    console.log('ok', ['Go wrote fixture', 'Rust read and updated fixture', 'Go reopened Rust fixture'][round],
      'including access, chat ownership, stale writes, private links and history')
  } finally {
    proc.kill()
    await exit
  }
}
try {
  await run(original, 0)
  await run(rust, 1)
  await run(original, 2)
} finally {
  rmSync(root, {recursive: true, force: true})
}
