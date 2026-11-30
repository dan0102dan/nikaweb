import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export async function fetchAllFiles(api) {
    const limit = 10000
    const codes = []
    let offset = 0

    while (true) {
        const { data: { items } } = await api.get('disk/resources/files', {
            params: { limit, media_type: 'compressed', offset },
            timeout: 30000,
        })

        if (!Array.isArray(items)) {
            throw new Error('Яндекс.Диск вернул данные без списка архивов.')
        }
        if (items.length === 0) break

        for (const { name, path, public_url } of items) {
            if (typeof name !== 'string' || typeof path !== 'string' ||
                (public_url != null && typeof public_url !== 'string')) {
                throw new Error('Яндекс.Диск вернул архив в неожиданном формате.')
            }
            const code = { name: name.replace('.zip', '').toUpperCase() }
            if (path === `disk:/${name}` && public_url !== undefined) code.public_url = public_url
            codes.push(code)
        }

        offset += items.length
    }

    // The site's first match wins when names collide. Preserve that order.
    codes.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    return JSON.stringify(codes)
}

export async function updateCodes(api, path = 'src/data/data.json') {
    const data = await fetchAllFiles(api)
    if (!existsSync(path) || readFileSync(path, 'utf8') !== data) writeFileSync(path, data)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        if (!process.env.YANDEX_KEY) throw new Error('YANDEX_KEY is missing')
        const { api } = await import('../src/API.js')
        await updateCodes(api)
        console.log('Обновление кодов проверено.')
    } catch (error) {
        // Axios errors can contain the request's authorization header.
        const status = error.response?.status
        const reason = status ? `HTTP ${status}` : error.code || error.message
        console.error(`Не удалось обновить коды: ${reason}`)
        process.exitCode = 1
    }
}
