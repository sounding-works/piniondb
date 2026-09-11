import { defineSkipprDocs } from '@skippr/vitepress-theme'

export default defineSkipprDocs({
  name: 'SkipprDB',
  hostname: 'db.skippr.io',
  description: 'SkipprDB is in design and not shipping.',
  nav: [{"text": "Home", "link": "/"}],
  sidebar: {"/": [{"text": "SkipprDB", "link": "/"}]},
})
