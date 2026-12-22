const releaseRepository = 'Matrixuse/Autumn-backend'
const releaseApiUrl = `https://api.github.com/repos/${releaseRepository}/releases/latest`
export const androidApkDownloadUrl = `https://github.com/${releaseRepository}/releases/latest/download/Autumn.apk`
const cacheDurationMs = 5 * 60 * 1000

let cachedAt = 0
let cachedRelease = null
let hasCachedRelease = false
let pendingRequest = null

export function resolveAndroidRelease(release) {
    if (!release || release.draft || release.prerelease) return null
    if (!/^v?\d+\.\d+\.\d+$/.test(release.tag_name || '')) return null

    const apkAsset = release.assets?.find((asset) => (
        asset.name === 'Autumn.apk'
        && asset.state === 'uploaded'
        && Number(asset.size) > 0
    ))

    if (!apkAsset) return null

    return {
        version: release.tag_name.replace(/^v/, ''),
        size: `${(Number(apkAsset.size) / (1024 * 1024)).toFixed(1)} MB`
    }
}

export function getLatestAndroidRelease(fetchImpl = fetch) {
    if (hasCachedRelease && Date.now() - cachedAt < cacheDurationMs) {
        return Promise.resolve(cachedRelease)
    }

    if (pendingRequest) return pendingRequest

    pendingRequest = fetchImpl(releaseApiUrl, {
        headers: { Accept: 'application/vnd.github+json' }
    })
        .then((response) => response.ok ? response.json() : null)
        .then(resolveAndroidRelease)
        .catch(() => null)
        .then((release) => {
            cachedRelease = release
            cachedAt = Date.now()
            hasCachedRelease = true
            return release
        })
        .finally(() => {
            pendingRequest = null
        })

    return pendingRequest
}