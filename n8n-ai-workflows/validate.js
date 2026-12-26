import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = join(dirname(fileURLToPath(import.meta.url)), 'workflows')
let ok = true
for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
	try {
		const j = JSON.parse(readFileSync(join(dir, f), 'utf8'))
		const checks = [
			['nodes array', Array.isArray(j.nodes) && j.nodes.length > 0],
			['connections object', j.connections && typeof j.connections === 'object'],
			['node names', j.nodes.every((n) => n.name && n.type)],
		]
		const bad = checks.filter(([, p]) => !p).map(([n]) => n)
		if (bad.length) { ok = false; console.log(`FAIL ${f}: ${bad.join(', ')}`) }
		else console.log(`OK   ${f} (${j.nodes.length} nodes)`)
	} catch (e) { ok = false; console.log(`FAIL ${f}: ${e.message}`) }
}
process.exit(ok ? 0 : 1)
