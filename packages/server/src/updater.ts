// `node dist/updater.js`: the updater service of docker-compose.yml and its worker (src/updater/main.ts).
import { main } from './updater/main.js'

main(process.argv.slice(2), process.env).catch((err) => {
  console.error(err instanceof Error ? err.name : 'updater failed')
  process.exit(1)
})
