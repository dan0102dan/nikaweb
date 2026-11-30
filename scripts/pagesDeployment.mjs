import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const codesPath = 'src/data/data.json'
const markerEnvironment = 'github-pages-inputs'

export function fingerprint(cwd = process.cwd()) {
    const tree = execFileSync('git', [
        'ls-tree', '-rz', 'HEAD', '--', 'src', 'public', 'CNAME',
        'package.json', 'package-lock.json', 'tsconfig.json', '.npmrc',
        '.env', '.env.local', '.env.production', '.env.production.local',
    ], { cwd, encoding: 'utf8' }).split('\0').filter(entry => !entry.endsWith(`\t${codesPath}`))
    // The file committed in Git is a placeholder that fetchCodes replaces.
    return createHash('sha256')
        .update('nikaweb-pages-v1\0')
        .update(tree.join('\0'))
        .update('\0')
        .update(readFileSync(resolve(cwd, codesPath)))
        .digest('hex')
}

async function githubRequest(path, body) {
    const response = await fetch(`${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: {
            Authorization: `Bearer ${process.env.GH_TOKEN}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'X-GitHub-Api-Version': '2022-11-28',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
    })
    if (response.status !== (body ? 201 : 200)) {
        throw new Error(`GitHub API ${path}: HTTP ${response.status}; ${await response.text()}`)
    }
    return response.json()
}

export async function prepareDeployment({ request, current, force }) {
    if (force) return true
    const [last] = await request(`/deployments?environment=${markerEnvironment}&per_page=1`)
    if (current !== last?.payload?.fingerprint) return true

    // The last attempt may have published but stopped before recording success.
    const [status] = await request(`/deployments/${last.id}/statuses?per_page=1`)
    return status?.state !== 'success'
}

export async function beginDeployment({ request, sha, current }) {
    if (!/^[a-f0-9]{64}$/.test(current)) throw new Error('Missing or invalid Pages fingerprint')
    const { id } = await request('/deployments', {
        ref: sha,
        task: 'record-pages-inputs',
        auto_merge: false,
        required_contexts: [],
        environment: markerEnvironment,
        production_environment: false,
        description: 'Inputs for this Pages publish attempt',
        payload: { fingerprint: current },
    })
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid Pages input record ID')
    return id
}

export async function completeDeployment({ request, id }) {
    if (!/^[1-9][0-9]*$/.test(id)) throw new Error('Missing or invalid Pages input record ID')
    await request(`/deployments/${id}/statuses`, {
        state: 'success',
        auto_inactive: false,
        description: 'Pages published successfully',
    })
}

export async function isCurrentMain(request, sha) {
    const main = await request('/git/ref/heads/main')
    return main.object.sha === sha
}

async function run(command) {
    const env = process.env
    const output = (key, value) => appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`)
    switch (command) {
        case 'check-main':
            output('current', await isCurrentMain(githubRequest, env.GITHUB_SHA))
            break
        case 'prepare': {
            const current = fingerprint()
            const deploy = await prepareDeployment({
                request: githubRequest,
                current,
                force: env.GITHUB_EVENT_NAME === 'workflow_dispatch',
            })
            output('deploy', deploy)
            output('fingerprint', current)
            output('attempt', env.GITHUB_RUN_ATTEMPT)
            console.log(deploy ? 'Pages build required.' : 'Pages inputs match the last successful publish.')
            break
        }
        case 'begin':
            output('id', await beginDeployment({
                request: githubRequest,
                sha: env.GITHUB_SHA,
                current: env.PAGES_FINGERPRINT,
            }))
            break
        case 'complete':
            await completeDeployment({ request: githubRequest, id: env.PAGES_INPUT_RECORD })
            break
        default:
            throw new Error(`Unknown command: ${command}`)
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await run(process.argv[2])
}
