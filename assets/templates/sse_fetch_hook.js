// sse_fetch_hook.js — capture streaming fetch responses in a Playwright page.
// Usage:
//   page.expose_function("__sse_emit", lambda raw: ...)  # receives a JSON string
//   page.add_init_script(path="sse_fetch_hook.js")
// Edit URL_INCLUDES for the target's streaming endpoint. An empty array captures every fetch.
(() => {
  if (window.__sseFetchHooked) return;
  window.__sseFetchHooked = true;
  const URL_INCLUDES = window.__SSE_HOOK_URL_INCLUDES || ["/api/chat-completion"];
  const originalFetch = window.fetch;
  if (!originalFetch) return;

  const emit = (obj) => {
    try {
      if (typeof window.__sse_emit === "function") window.__sse_emit(JSON.stringify(obj));
    } catch (_) {}
  };
  const matches = (url) => URL_INCLUDES.length === 0 || URL_INCLUDES.some((p) => url.includes(p));

  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const response = await originalFetch.apply(this, arguments);
    if (!matches(url)) return response;

    try {
      if (!response) return response;
      if (!response.ok) {
        emit({ url, type: "status", status: response.status });
        emit({ url, type: "end" });
        return response;
      }
      if (!response.body || typeof response.clone !== "function") {
        emit({ url, type: "end" });
        return response;
      }
      const reader = response.clone().body.getReader();
      const decoder = new TextDecoder();
      (async () => {
        let buf = "";
        const flush = (line) => {
          const s = line.trim();
          if (!s || s.startsWith(":") || s.startsWith("event:") || s.startsWith("id:")) return;
          if (s.startsWith("data:")) emit({ url, type: "data", data: s.slice(5).trim() });
          else if (s.startsWith("{") || s.startsWith("[")) emit({ url, type: "data", data: s });
        };
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n")) >= 0) {
              flush(buf.slice(0, i));
              buf = buf.slice(i + 1);
            }
          }
          buf += decoder.decode();
          if (buf) flush(buf);
        } catch (_) {}
        emit({ url, type: "end" });
      })();
    } catch (_) {
      emit({ url, type: "end" });
    }
    return response;
  };
})();
