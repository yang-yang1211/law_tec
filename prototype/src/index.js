export default {
  // The website Worker serves static prototype files only.
  // Data collection runs in services/collector as a separate Worker.
  async fetch(request, env) {
    const url = new URL(request.url);

    // Do not report a fake success for an API that is not implemented here.
    if (url.pathname.startsWith("/api/")) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }

    // The ASSETS binding and directory are configured in wrangler.jsonc.
    return env.ASSETS.fetch(request);
  }
};
