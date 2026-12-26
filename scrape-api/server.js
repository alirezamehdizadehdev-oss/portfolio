import { createServer } from 'node:http'

const PORT = process.env.PORT || 3000
const MAX_BODY = 64 * 1024

function send(res, status, body) {
	const payload = typeof body === 'string' ? body : JSON.stringify(body)
	res.writeHead(status, { 'content-type': 'application/json' })
	res.end(payload)
}

function decodeEntities(s) {
	return s
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&nbsp;/g, ' ')
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
}

function extract(html, baseUrl) {
	const title =
		decodeEntities(
			(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')
				.replace(/<[^>]+>/g, '')
				.trim(),
		) || null

	const cleaned = html
		.replace(/<script[\s\S]*?<\/script>/gi, ' ')
		.replace(/<style[\s\S]*?<\/style>/gi, ' ')
		.replace(/<!--[\s\S]*?-->/g, ' ')
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')

	const text = decodeEntities(
		cleaned
			.replace(/<br\s*\/?>/gi, '\n')
			.replace(/<\/(p|div|section|article|li|h[1-6]|tr)>/gi, '\n')
			.replace(/<[^>]+>/g, ' '),
	)
		.replace(/[ \t]+/g, ' ')
		.replace(/\n\s*\n+/g, '\n\n')
		.trim()

	const links = []
	const seen = new Set()
	for (const m of cleaned.matchAll(/<a\s[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
		let href = m[1]
		try {
			href = new URL(href, baseUrl).toString()
		} catch {
			continue
		}
		if (seen.has(href)) continue
		seen.add(href)
		const label = decodeEntities(m[2].replace(/<[^>]+>/g, '').trim())
		links.push({ url: href, label: label || href })
		if (links.length >= 100) break
	}

	return { title, text, links }
}

async function scrape(url) {
	const res = await fetch(url, {
		headers: {
			'user-agent': 'scrape-api/1.0 (+https://github.com)',
			accept: 'text/html,application/xhtml+xml',
		},
		redirect: 'follow',
		signal: AbortSignal.timeout(15_000),
	})
	if (!res.ok) throw new Error(`Upstream returned ${res.status}`)
	const contentType = res.headers.get('content-type') || ''
	if (!contentType.includes('html')) {
		throw new Error(`Unsupported content-type: ${contentType}`)
	}
	const html = await res.text()
	return extract(html, res.url || url)
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let data = ''
		req.on('data', (chunk) => {
			data += chunk
			if (data.length > MAX_BODY) {
				reject(new Error('Body too large'))
				req.destroy()
			}
		})
		req.on('end', () => {
			try {
				resolve(data ? JSON.parse(data) : {})
			} catch {
				reject(new Error('Invalid JSON body'))
			}
		})
		req.on('error', reject)
	})
}

const server = createServer(async (req, res) => {
	const url = new URL(req.url, `http://localhost:${PORT}`)

	if (req.method === 'GET' && url.pathname === '/health') {
		return send(res, 200, { ok: true })
	}

	if (req.method === 'POST' && url.pathname === '/scrape') {
		try {
			const { url: target, maxChars } = await readBody(req)
			if (!target || typeof target !== 'string') {
				return send(res, 400, { error: 'Missing "url" in body' })
			}
			let parsed
			try {
				parsed = new URL(target)
			} catch {
				return send(res, 400, { error: 'Invalid URL' })
			}
			if (!/^https?:$/.test(parsed.protocol)) {
				return send(res, 400, { error: 'Only http(s) URLs allowed' })
			}

			const result = await scrape(target)
			if (maxChars && result.text.length > maxChars) {
				result.text = result.text.slice(0, maxChars) + '…'
			}
			return send(res, 200, { url: target, ...result })
		} catch (err) {
			return send(res, 502, { error: err.message })
		}
	}

	if (req.method === 'GET' && url.pathname === '/') {
		res.writeHead(200, { 'content-type': 'text/plain' })
		return res.end(
			'scrape-api\nPOST /scrape {"url": "https://example.com"}\nGET  /health\n',
		)
	}

	send(res, 404, { error: 'Not found' })
})

server.listen(PORT, () => {
	console.log(`scrape-api listening on http://localhost:${PORT}`)
})
