import { Link } from 'react-router-dom'
import { footerGroups, legalLinks } from './footerLinks'

export default function Footer() {
    return (
        <footer className="mt-8 w-full pb-4 pt-12 text-sm text-gray-400">
            <div className="mb-8 border-t border-gray-700" />
            <div className="mb-8 grid grid-cols-2 gap-x-6 gap-y-8 md:grid-cols-4 md:gap-x-8">
                {footerGroups.map((group) => (
                    <div key={group.title} className="space-y-3">
                        <h3 className="mb-4 font-bold text-white">{group.title}</h3>
                        {group.links.map(([label, to]) => (
                            <Link key={to} to={to} className="block w-fit max-w-full text-left hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#d29a55]">
                                {label}
                            </Link>
                        ))}
                    </div>
                ))}
            </div>
            <div className="grid grid-cols-1 items-start gap-y-5 border-t border-gray-700 pt-6 text-xs md:grid-cols-[1fr_auto]">
                <nav aria-label="Legal links" className="flex flex-wrap gap-x-5 gap-y-3">
                    {legalLinks.map(([label, to]) => (
                        <Link key={to} to={to} className="hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#d29a55]">
                            {label}
                        </Link>
                    ))}
                </nav>
                <div className="flex flex-col md:items-end">
                    <span>© 2026 Autumn</span>
                    <span>Created by Naman</span>
                </div>
            </div>
        </footer>
    )
}