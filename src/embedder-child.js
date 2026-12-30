// The process behind src/embedder-process.js: loads the model (argv[2] is
// the module to load it with, argv[3] its options) and embeds one text at a
// time.

// The journal is gone, however it ended.
process.on('disconnect', () => process.exit(0))
// Ctrl-C and a service stop signal the whole group: the journal ends this
// process itself, after the requests it is still answering.
process.on('SIGINT', () => {})
process.on('SIGTERM', () => {})

const { loadEmbedder } = await import(process.argv[2])
const embedder = await loadEmbedder(JSON.parse(process.argv[3]))

process.on('message', async ({ id, kind, text }) => {
  try {
    process.send({ id, vec: kind === 'query' ? await embedder.embedQuery(text) : (await embedder.embedDocs([text]))[0] })
  } catch (err) {
    process.send({ id, error: String(err?.message || err) })
  }
})

// Texts come after this, so only a child with a model is ever sent one.
process.send({ loaded: embedder && { model: embedder.model, dim: embedder.dim } }, () => { if (!embedder) process.exit(1) })
