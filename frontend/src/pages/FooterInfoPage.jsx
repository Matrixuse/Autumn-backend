import { ArrowLeft, ArrowRight, Download } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { androidApkDownloadUrl, getLatestAndroidRelease } from '../config/androidRelease'
import { footerPageContent } from './footerPageContent'

function AndroidDownload() {
    const [release, setRelease] = useState(null)

    useEffect(() => {
        let isCurrent = true
        getLatestAndroidRelease().then((latestRelease) => {
            if (isCurrent) setRelease(latestRelease)
        })

        return () => {
            isCurrent = false
        }
    }, [])

    const buttonClassName = 'inline-flex h-12 shrink-0 items-center justify-self-start gap-2.5 rounded-full bg-white px-6 text-[15px] font-semibold text-[#111] transition-colors hover:bg-white/90 active:bg-white/80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white @min-[42rem]:ml-auto'

    return (
        <>
            <a href={androidApkDownloadUrl} target="_blank" rel="noreferrer" className={buttonClassName}>
                <Download size={19} aria-hidden="true" />
                <span>Download for Android</span>
            </a>
            {release && (
                <p className="text-xs text-white/45 @min-[42rem]:basis-full @min-[42rem]:text-right">
                    Version {release.version} {'\u00b7'} {release.size} {'\u00b7'} Android
                </p>
            )}
        </>
    )
}

export default function FooterInfoPage() {
    const { pageSlug } = useParams()
    const page = footerPageContent[pageSlug]

    if (!page) return <Navigate to="/" replace />

    return (
        <article className="@container mx-auto w-full max-w-5xl">
            <Link to="/" className="inline-flex items-center gap-2 text-sm text-white/55 transition hover:text-white">
                <ArrowLeft size={16} aria-hidden="true" />
            </Link>

            <header className="mt-8 border-b border-white/10 pb-8 md:mt-12 md:pb-10">
                <p className="text-xs font-bold uppercase tracking-[.18em] text-[#d29a55]">{page.category}</p>
                <div className="mt-3 flex flex-col items-start gap-y-4 @min-[42rem]:flex-row @min-[42rem]:flex-wrap @min-[42rem]:items-center @min-[42rem]:justify-between">
                    <h1 className="max-w-3xl break-words font-['Space_Grotesk'] text-4xl font-bold text-white">
                        {page.title}
                    </h1>
                    {pageSlug === 'free-mobile-app' && <AndroidDownload />}
                </div>
                <p className="mt-4 max-w-3xl text-base leading-7 text-white/60 @min-[42rem]:mt-5">{page.intro}</p>
            </header>

            <div className="grid gap-x-12 md:grid-cols-2">
                {page.sections.map((section) => (
                    <section key={section.title} className="border-b border-white/10 py-6 md:py-8">
                        <h2 className="font-['Space_Grotesk'] text-xl font-semibold text-white">{section.title}</h2>
                        <p className="mt-3 max-w-xl text-sm leading-6 text-white/55">{section.body}</p>
                    </section>
                ))}
            </div>

            {page.installationSteps && (
                <section className="border-b border-white/10 py-6 md:py-8">
                    <h2 className="font-['Space_Grotesk'] text-xl font-semibold text-white">How to install</h2>
                    <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm leading-6 text-white/55">
                        {page.installationSteps.map((step) => <li key={step}>{step}</li>)}
                    </ol>
                    <p className="mt-4 text-xs text-white/40">The APK is for Android only and is not compatible with iOS or Windows.</p>
                </section>
            )}

            <nav aria-label="More help" className="mt-8 flex flex-col gap-4 border-t border-white/10 pt-6 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-sm text-white/45">Need a hand with Autumn?</p>
                <div className="flex flex-wrap gap-x-6 gap-y-3">
                    <Link to="/info/support" className="inline-flex items-center gap-2 text-sm font-semibold text-[#e2a853] hover:text-white">
                        Support <ArrowRight size={15} aria-hidden="true" />
                    </Link>
                    <Link to="/feedback" className="inline-flex items-center gap-2 text-sm font-semibold text-[#e2a853] hover:text-white">
                        Send feedback <ArrowRight size={15} aria-hidden="true" />
                    </Link>
                </div>
            </nav>
        </article>
    )
}