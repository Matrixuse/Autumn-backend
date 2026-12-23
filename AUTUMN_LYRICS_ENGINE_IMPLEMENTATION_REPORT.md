# Autumn Lyrics Engine Implementation Report

## Status

The technical implementation is complete. Live lyrics retrieval and display remain **disabled by default** because free API access does not establish a right to retrieve, cache, or display third-party lyrics. No authorization is claimed or implied. No paid service, API key, registration, or purchase was introduced.

## Implementation

- The existing `GET /api/songs/{id}/lyrics` endpoint now orchestrates metadata resolution and provider selection. Its existing response fields remain, with additive `lyricsType` (`synchronized`, `static`, or `none`) and normalized `syncedLyrics` (`timeMs`, `text`). OpenAPI documents the response and provider error states.
- `AUTUMN_LYRICS_PROVIDER` accepts `disabled`, `lrclib`, or `jiosaavn`; unset/unknown values resolve to disabled. The existing JioSaavn provider path remains available only through explicit configuration.
- The LRCLIB adapter uses the free public API without a key: metadata-only `GET /api/v2/search` to collect candidates, then `GET /api/get/{id}` only for compatible ranked candidates. Requests identify Autumn in `User-Agent`, run sequentially with 250 ms spacing, retry 429/503 while honoring `Retry-After` and jitter, and map timeouts/provider failures to endpoint errors.
- Matching applies the specified title/artist/duration/album weights of 35/30/25/10. Strict acceptance requires title similarity >= 0.85, artist similarity >= 0.75, a known duration within 2 seconds, a score >= 75, compatible version markers/language metadata, and non-instrumental results. Lyrics with a clearly dominant incompatible writing system are rejected. Candidate order is never trusted as ranking.
- The LRC parser normalizes line timestamps to milliseconds, supports multiple timestamps on a line, and rejects word-level timing. Complete plain lyrics are used as static fallback; no lyric text or timestamps are generated. Backend caching/deduplication is configurable through `AUTUMN_LYRICS_CACHE_TTL_MS` (default 600000 ms), and pending requests are shared.
- The frontend retains its endpoint-level deduplication/cache and stale-response guard. Both existing lyrics tabs render the same two modes: actual audio-position-driven active-line highlighting with automatic scrolling, or complete static text when sync is unavailable. Pause/resume holds/continues at audio time; seeks and track changes recalculate from the current playback position.
- Configuration defaults are present in `jiosaavn-api-backend/.env.example`; setup guidance is in [README.md](README.md).

## LRCLIB Contract And Authorization

The adapter follows the documented [LRCLIB API](https://lrclib.net/docs). Its v2 search is explicitly beta and supplies metadata without lyric text; the selected record is then fetched through the v1 ID endpoint. The docs specify no mandatory API key, sequential requests spaced 200-500 ms, and honoring `Retry-After` on 429/503. LRCLIB's [Terms of Use](https://lrclib.net/terms) state that returned lyrics may be third-party/copyright-protected and that callers are responsible for rights compliance. The software repository's MIT license is not a lyrics-content license.

Before enabling either live provider, obtain and document authorization covering the application's retrieval, backend caching, and client display. Then explicitly configure the authorized provider. Live retrieval was deliberately not tested in this implementation.

## Verification

| Check | Result |
|---|---|
| Backend fixture tests | PASS: 35 files, 122 tests |
| Frontend fixture tests | PASS: 99 tests, including playback/queue integrity coverage |
| Backend production build | PASS |
| Frontend production build | PASS; Vite reports its existing >500 kB chunk advisory |
| Fixture behavior | PASS: ranking/weights, remix-cover-language-duration rejection, LRC parsing, static fallback, provider errors/retry, deduplication/cache, disabled state, active-line boundaries, scroll command, pause/seek positions, rapid song responses |
| Live LRCLIB retrieval | NOT RUN: provider is disabled and no content authorization was established |
| Targeted backend lint | PASS with `eslint --quiet` on all changed backend lyrics files. |
| Full backend lint | NOT PASSING: the full run before final task-file lint fixes reported 76 errors and 1,298 warnings across the backend, including CRLF/format warnings and unrelated files. Full lint was not rerun afterward; no broad formatting was applied. |

All lyric fixtures are synthetic/original strings. No LRCLIB lyric payload was fetched during testing. No Android code, ACAQE 2.0, Hollywood Vibes, recommendation algorithms, queue/playback management, authentication, library/playlists, Continue Anywhere, or APK functionality was modified. Nothing was deployed or pushed.