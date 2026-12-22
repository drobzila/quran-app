// Cloudflare Pages catch-all proxy.
// All requests stay on the Pages hostname in the browser; the Pages runtime
// forwards them privately to the existing stats Worker through a Service Binding.
export async function onRequest({ request, env }) {
  if (!env.OAUTH_WORKER) {
    return new Response(
      "Cloudflare Pages service binding OAUTH_WORKER is not configured.",
      { status: 503, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }
    );
  }

  return env.OAUTH_WORKER.fetch(request);
}
