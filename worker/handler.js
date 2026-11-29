export default {
  async fetch(request) {
    const url = new URL(request.url);
    const headers = {
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "X-Frame-Options": "SAMEORIGIN",
    };
    if (request.method !== "GET")
      return new Response("Method not allowed", {
        status: 405,
        headers: { ...headers, Allow: "GET" },
      });
    if (url.pathname.startsWith("/api/")) {
      const result = await api(url);
      return Response.json(result.data, {
        status: result.status,
        headers: { ...headers, "Cache-Control": "no-store" },
      });
    }
    const asset = assets[url.pathname === "/" ? "/index.html" : url.pathname];
    if (!asset) return new Response("Not found", { status: 404, headers });
    const bytes = asset.base64
      ? Uint8Array.from(atob(asset.body), (c) => c.charCodeAt(0))
      : asset.body;
    return new Response(bytes, {
      headers: {
        ...headers,
        "Content-Type": asset.type,
        "Cache-Control": "no-cache",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'",
      },
    });
  },
};
