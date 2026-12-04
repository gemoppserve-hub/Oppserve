export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname.startsWith('/api/')) {
      return env.OPPSERVE_API.fetch(request)
    }
    const response = await env.ASSETS.fetch(request)
    if (response.status === 404 && request.method === 'GET' && !url.pathname.includes('.')) {
      return env.ASSETS.fetch(new Request(new URL('/index.html', url), request))
    }
    return response
  },
}
