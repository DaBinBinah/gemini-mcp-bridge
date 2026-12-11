(() => {
  const params = new URLSearchParams(location.search)
  const port = Number(params.get("port")) || 14328
  const base = `http://127.0.0.1:${port}`
  const statusEl = document.getElementById("status")
  const errEl = document.getElementById("err")
  const retryBtn = document.getElementById("retry")

  let attempts = 0
  const maxAttempts = 20

  async function probe() {
    attempts += 1
    try {
      const res = await fetch(`${base}/health`, { cache: "no-store" })
      if (res.ok) {
        location.replace(`${base}/`)
        return
      }
    } catch {}
    if (attempts < maxAttempts) {
      statusEl.textContent = `正在等待本地网关启动 (${attempts}/${maxAttempts})…`
      setTimeout(probe, 600)
    } else {
      statusEl.textContent = "未能连接到本地网关"
      errEl.textContent = `请确认端口 ${port} 上的 Gemini Web Bridge 服务已启动。`
      errEl.hidden = false
      retryBtn.hidden = false
    }
  }

  retryBtn.addEventListener("click", () => {
    attempts = 0
    errEl.hidden = true
    retryBtn.hidden = true
    probe()
  })

  probe()
})()
