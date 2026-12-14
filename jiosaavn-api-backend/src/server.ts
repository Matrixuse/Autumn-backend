import { serve } from '@hono/node-server'
import {
  AccountDataController,
  AlbumController,
  ArtistController,
  AuthController,
  ConnectController,
  LikedSongController,
  RecommendationController,
  SearchController,
  SongController
} from '#modules/index'
import { PlaylistController } from '#modules/playlists/controllers'
import { App } from './app.js'

const app = new App([
  new AuthController(),
  new AccountDataController(),
  new SearchController(),
  new SongController(),
  new AlbumController(),
  new ArtistController(),
  new PlaylistController(),
  new LikedSongController(),
  new RecommendationController(),
  new ConnectController()
]).getApp()

const port = Number(process.env.PORT) || 3000

// If running in Node.js (not Bun), start listening via @hono/node-server
if (typeof (globalThis as any).Bun === 'undefined') {
  console.log(`Autumn Backend Server listening on port ${port} (Node.js)`)
  serve({ fetch: app.fetch, port })
} else {
  console.log(`Autumn Backend Server listening on port ${port} (Bun)`)
}

export default {
  fetch: app.fetch,
  port
}
