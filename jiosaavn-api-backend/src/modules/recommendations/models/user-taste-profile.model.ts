import { z } from 'zod'

export const AffinityEntryModel = z.object({
  score: z.number().default(0),
  lastUpdated: z.string().or(z.date()).optional()
})

export const UserTasteProfileModel = z.object({
  userId: z.string(),
  version: z.string().default('ahre-v1'),
  updatedAt: z.string().or(z.date()).optional(),
  affinities: z.object({
    songs: z.record(z.string(), AffinityEntryModel).default({}),
    artists: z.record(z.string(), AffinityEntryModel).default({}),
    genres: z.record(z.string(), AffinityEntryModel).default({}),
    languages: z.record(z.string(), AffinityEntryModel).default({}),
    moods: z.record(z.string(), AffinityEntryModel).default({}),
    albums: z.record(z.string(), AffinityEntryModel).default({}),
    eras: z.record(z.string(), AffinityEntryModel).default({}),
    timePatterns: z.record(z.string(), AffinityEntryModel).default({})
  }).default({}),
  signalWeights: z.object({
    listeningHistory: z.number().default(0.25),
    likedSongs: z.number().default(0.20),
    searchHistory: z.number().default(0.15),
    moodCompatibility: z.number().default(0.15),
    artistGenreLanguage: z.number().default(0.10),
    freshDiscovery: z.number().default(0.10),
    rediscovery: z.number().default(0.05)
  }).default({}),
  stage: z.enum(['cold_start', 'early', 'developing', 'established']).default('cold_start'),
  totalEventsCount: z.number().default(0)
})

export type AffinityEntry = z.infer<typeof AffinityEntryModel>
export type UserTasteProfile = z.infer<typeof UserTasteProfileModel>
