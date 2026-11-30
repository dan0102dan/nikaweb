import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fetchAllFiles, updateCodes } from './fetchCodes.js'
import { beginDeployment, completeDeployment, fingerprint, isCurrentMain, prepareDeployment } from './pagesDeployment.mjs'

function disk(...pages) {
    return {
        async get(path, { params }) {
            assert.equal(path, 'disk/resources/files')
            let offset = 0
            for (const page of pages) {
                if (params.offset === offset) return { data: { items: page } }
                offset += page.length
            }
            assert.equal(params.offset, offset)
            return { data: { items: [] } }
        },
    }
}

function temporaryDirectory(t) {
    const directory = mkdtempSync(join(tmpdir(), 'nikaweb-'))
    t.after(() => rmSync(directory, { force: true, recursive: true }))
    return directory
}

test('short pages are all fetched and distinct code order does not affect the output', async () => {
    const a = { name: 'a.zip', path: 'disk:/a.zip', public_url: 'https://example.test/a' }
    const nested = { name: 'b.zip', path: 'disk:/folder/b.zip', public_url: 'https://example.test/b' }
    const duplicate = { name: 'a.zip', path: 'disk:/folder/a.zip' }

    const expected = '[{"name":"A","public_url":"https://example.test/a"},{"name":"A"},{"name":"B"}]'
    assert.equal(await fetchAllFiles(disk([nested], [a], [duplicate])), expected)
    assert.equal(await fetchAllFiles(disk([a, duplicate, nested])), expected)
    assert.notEqual(await fetchAllFiles(disk([duplicate, a, nested])), expected)
    assert.notEqual(await fetchAllFiles(disk([{ ...a, public_url: 'https://example.test/new' }, duplicate, nested])), expected)
    assert.equal(await fetchAllFiles(disk()), '[]')
})

test('an incomplete Disk response leaves the data file intact', async t => {
    const path = join(temporaryDirectory(t), 'codes.json')
    writeFileSync(path, '[{"name":"OLD"}]')
    const malformed = {
        async get() {
            return { data: {} }
        },
    }
    await assert.rejects(updateCodes(malformed, path), /без списка архивов/)
    assert.equal(readFileSync(path, 'utf8'), '[{"name":"OLD"}]')
    await updateCodes(disk(), path)
    assert.equal(readFileSync(path, 'utf8'), '[]')
})

test('only build inputs and generated codes affect the fingerprint', t => {
    const cwd = temporaryDirectory(t)
    const git = (...args) => execFileSync('git', args, { cwd, stdio: 'ignore' })
    const commit = () => {
        git('add', '.')
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'test')
    }
    git('init', '-q')
    mkdirSync(join(cwd, 'src/data'), { recursive: true })
    const codes = join(cwd, 'src/data/data.json')
    const source = join(cwd, 'src/index.js')
    writeFileSync(codes, '[]')
    writeFileSync(source, 'old')
    commit()
    const original = fingerprint(cwd)

    writeFileSync(codes, '[{"name":"PLACEHOLDER"}]')
    writeFileSync(join(cwd, 'README.md'), 'documentation')
    commit()
    writeFileSync(codes, '[]')
    assert.equal(fingerprint(cwd), original)

    writeFileSync(codes, '[{"name":"REAL"}]')
    assert.notEqual(fingerprint(cwd), original)
    writeFileSync(codes, '[]')
    writeFileSync(source, 'new')
    commit()
    assert.notEqual(fingerprint(cwd), original)
})

test('missing history and changes deploy, unchanged inputs skip, manual runs force a deploy', async () => {
    const sha = 'current-main'
    const old = 'a'.repeat(64)
    const current = 'b'.repeat(64)
    const deployments = []
    const statuses = new Map()
    const request = async (path, body) => {
        if (path === '/git/ref/heads/main') return { object: { sha } }
        if (path === '/deployments?environment=github-pages-inputs&per_page=1') return deployments.slice(0, 1)
        const statusPath = path.match(/^\/deployments\/(\d+)\/statuses/)
        if (statusPath) {
            const id = Number(statusPath[1])
            if (!body) return statuses.has(id) ? [statuses.get(id)] : []
            assert.equal(body.state, 'success')
            statuses.set(id, body)
            return
        }
        assert.equal(path, '/deployments')
        assert.equal(body.ref, sha)
        assert.equal(body.environment, 'github-pages-inputs')
        assert.equal(body.auto_merge, false)
        assert.deepEqual(body.required_contexts, [])
        const id = deployments.length + 1
        deployments.unshift({ ...body, id })
        return { id }
    }
    const check = (value, force = false) => prepareDeployment({ request, current: value, force })
    const begin = value => beginDeployment({ request, sha, current: value })
    const complete = id => completeDeployment({ request, id })
    assert.equal(await isCurrentMain(request, sha), true)
    assert.equal(await isCurrentMain(request, 'older-commit'), false)
    assert.equal(await check(old), true)
    await complete(await begin(old))
    assert.equal(await check(old), false)
    assert.equal(await check(old, true), true)

    // Until we confirm success, retry even if the inputs revert to an older version.
    assert.equal(await check(current), true)
    const attempt = await begin(current)
    assert.equal(await check(current), true)
    assert.equal(await check(old), true)
    await complete(attempt)
    assert.equal(await check(current), false)
    assert.equal(await check(old), true)
})

test('GitHub read and write failures are surfaced to the workflow', async () => {
    const current = 'a'.repeat(64)
    const request = async () => { throw new Error('GitHub unavailable') }
    await assert.rejects(prepareDeployment({ request, current, force: false }), /GitHub unavailable/)
    await assert.rejects(beginDeployment({ request, current, sha: 'main' }), /GitHub unavailable/)
    await assert.rejects(completeDeployment({ request, id: 1 }), /GitHub unavailable/)
})
