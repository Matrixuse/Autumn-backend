import { SongController } from '#modules/index'
import { SongModel } from '#modules/songs/models'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { App } from '../../../app.js'
import type { z } from 'zod'

describe('SongController', () => {
  let searchController: SongController

  beforeAll(() => {
    searchController = new SongController()
    searchController.initRoutes()
  })

  it('retrieve songs by link', async () => {
    const response = await searchController.controller.request(
      '/songs?link=https://www.jiosaavn.com/song/houdini/OgwhbhtDRwM'
    )

    const { data } = (await response.json()) as { data: z.infer<typeof SongModel>[] }
    expect(() => SongModel.parse(data[0])).not.toThrow()
  })

  it('retrieve song by ID', async () => {
    const response = await searchController.controller.request('/songs/3IoDK8qI')

    const { data } = (await response.json()) as { data: z.infer<typeof SongModel>[] }
    expect(() => SongModel.parse(data[0])).not.toThrow()
  })

  it('keeps the existing lyrics route and response envelope', async () => {
    const controller = new SongController()
    controller.initRoutes()
    const service = (controller as unknown as {
      songService: { getSongLyrics: (id: string) => Promise<unknown> }
    }).songService
    vi.spyOn(service, 'getSongLyrics').mockResolvedValue({
      lyrics: 'Example line',
      hasLyrics: true,
      status: 'available',
      copyright: null,
      lyricsType: 'static',
      syncedLyrics: []
    })

    const response = await controller.controller.request('/songs/Fy1Afntv/lyrics')

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: { lyrics: 'Example line', hasLyrics: true, status: 'available', copyright: null, lyricsType: 'static', syncedLyrics: [] }
    })
    expect(service.getSongLyrics).toHaveBeenCalledWith('Fy1Afntv')
  })

  it('registers lyrics in the OpenAPI document', async () => {
    const app = new App([new SongController()]).getApp()
    const response = await app.request('/swagger')
    const document = await response.json() as {
      paths: Record<string, { get?: { responses?: Record<string, unknown> } }>
    }

    expect(response.status).toBe(200)
    const route = document.paths['/api/songs/{id}/lyrics']
    expect(route).toBeDefined()
    expect(route.get?.responses?.['200']).toBeDefined()
    expect(route.get?.responses?.['502']).toBeDefined()
    expect(route.get?.responses?.['504']).toBeDefined()
  })

  // it('retrieve song suggestions', async () => {
  //   const response = await searchController.controller.request('/songs/yDeAS8Eh/suggestions?limit=5')
  //   const suggestions = await response.json()
  //   expect(suggestions).toMatchSnapshot()
  // })
})
