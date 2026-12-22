import assert from 'node:assert/strict'
import test from 'node:test'
import { footerGroups } from '../components/sections/footerLinks.js'
import { androidApkDownloadUrl, resolveAndroidRelease } from '../config/androidRelease.js'
import { footerPageContent } from './footerPageContent.js'

const validRelease = {
    tag_name: 'v1.0.0',
    draft: false,
    prerelease: false,
    assets: [{ name: 'Autumn.apk', state: 'uploaded', size: 23_297_607 }]
}

test('Free Mobile App footer link keeps the existing information route', () => {
    const usefulLinks = footerGroups.find(({ title }) => title === 'Useful links')
    assert.ok(usefulLinks.links.some(([label, path]) => label === 'Free Mobile App' && path === '/info/free-mobile-app'))
})

test('Android download uses the stable direct APK asset URL after release verification', () => {
    assert.equal(androidApkDownloadUrl, 'https://github.com/Matrixuse/Autumn-backend/releases/latest/download/Autumn.apk')
    assert.deepEqual(resolveAndroidRelease(validRelease), {
        version: '1.0.0',
        size: '22.2 MB'
    })
})

test('Android download URL remains configured when release metadata is unavailable', () => {
    assert.ok(androidApkDownloadUrl)
    assert.equal(resolveAndroidRelease(null), null)
    assert.equal(resolveAndroidRelease({ ...validRelease, prerelease: true }), null)
    assert.equal(resolveAndroidRelease({ ...validRelease, assets: [] }), null)
})

test('Android release metadata derives the displayed APK size from the uploaded asset', () => {
    assert.deepEqual(resolveAndroidRelease({
        ...validRelease,
        assets: [{ name: 'Autumn.apk', state: 'uploaded', size: 23_297_607 }]
    }), { version: '1.0.0', size: '22.2 MB' })
})

test('native Android page preserves its listening sections and installation guidance', () => {
    const page = footerPageContent['free-mobile-app']
    assert.equal(page.title, 'Autumn on mobile')
    assert.match(page.intro, /native Autumn listening experience on your Android device/)
    assert.deepEqual(page.sections.map(({ title }) => title), ['Made for your phone', 'Continue listening'])
    assert.equal(page.installationSteps.length, 4)
})