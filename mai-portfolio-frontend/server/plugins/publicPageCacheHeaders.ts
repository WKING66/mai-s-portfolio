import { applyPageHeaders, fallbackPageHeaders } from '../utils/pageHeaders'

export default defineNitroPlugin((nitro) => {
  nitro.hooks.hook('render:response', (response, { event }) => {
    applyPageHeaders(event, response)
  })
  nitro.hooks.hook('beforeResponse', fallbackPageHeaders)
})
