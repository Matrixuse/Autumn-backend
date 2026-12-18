import { useNavigate, useLocation } from 'react-router-dom'

const moods = ['Relax', 'Romance', 'Feel good', 'Party', 'Energise', 'Sad', 'Focus', 'Work out', 'Sleep']

const normalizeMood = (value = '') => String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')

export default function MoodChips() {
    const navigate = useNavigate()
    const location = useLocation()
    const isHomePage = location.pathname === '/'
    const activeMood = normalizeMood(location.pathname.startsWith('/mood/') ? decodeURIComponent(location.pathname.split('/mood/')[1] || '') : '')

    return (
        <div className="scrollbar-none sticky top-0 z-30 -mx-2 flex gap-3 overflow-x-auto bg-transparent px-2 py-2 backdrop-blur-md">
            {moods.map((mood) => (
                <button
                    key={mood}
                    type="button"
                    onClick={() => navigate(`/mood/${encodeURIComponent(mood)}`)}
                    className={`${normalizeMood(mood) === activeMood ? 'bg-white text-black' : isHomePage ? 'bg-white/7 text-white/85' : 'bg-white/10 text-white/85'} whitespace-nowrap rounded-lg px-3 py-1 text-sm font-semibold transition hover:bg-[#33373a]`}
                >
                    {mood}
                </button>
            ))}
        </div>
    )
}