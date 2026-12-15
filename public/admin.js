// JustGO admin — progressive enhancement saja; semua fitur tetap jalan tanpa JavaScript.
// Aturan keamanan: data dari server (nama runner, alasan, dll.) HANYA lewat textContent, tidak pernah innerHTML.
(() => {
  // ---------------------------------------------------------------- jam WIB
  const clock = document.querySelector("[data-clock]");
  if (clock) {
    const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    const tick = () => (clock.textContent = fmt.format(new Date()));
    tick();
    setInterval(tick, 1000);
  }

  // ---------------------------------------------------------------- flash
  const flash = document.querySelector("[data-flash]");
  if (flash) {
    setTimeout(() => {
      flash.classList.add("opacity-0", "transition-opacity", "duration-500");
      setTimeout(() => flash.remove(), 600);
    }, 7000);
  }

  // ---------------------------------------------------------------- auto-refresh halaman live
  // Ambil ulang halaman yang sama (same-origin, HTML yang sudah di-escape server) lalu ganti hanya
  // bagian [data-live-id] yang berubah. Ditunda saat admin sedang mengisi form / membuka popup,
  // supaya ketikan & pilihan tidak hilang. Sesi habis (redirect ke login) → tidak mengganti apa pun.
  const liveCtl = document.querySelector("[data-live-ctl]");
  const liveToggle = document.querySelector("[data-live-toggle]");
  if (liveCtl && liveToggle && document.querySelector("main[data-live]")) {
    const KEY = "jg-live";
    const stamp = document.querySelector("[data-live-at]");
    const hm = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit", hour12: false });
    liveToggle.checked = localStorage.getItem(KEY) !== "off";
    liveCtl.hidden = false;
    const busy = () => {
      const a = document.activeElement;
      return (a && a !== liveToggle && a.matches("input, textarea, select")) || !!document.querySelector("main details[open], main dialog[open]");
    };
    let running = false;
    async function pull(force) {
      if (running || document.hidden || (!force && (!liveToggle.checked || busy()))) return;
      running = true;
      try {
        const res = await fetch(location.href, { credentials: "same-origin", redirect: "manual", headers: { accept: "text/html" } });
        if (!res.ok) return;
        const doc = new DOMParser().parseFromString(await res.text(), "text/html");
        for (const cur of document.querySelectorAll("[data-live-id]")) {
          const next = doc.querySelector(`[data-live-id="${CSS.escape(cur.getAttribute("data-live-id") || "")}"]`);
          if (next && next.innerHTML !== cur.innerHTML) cur.replaceWith(document.importNode(next, true));
        }
        if (stamp) stamp.textContent = hm.format(new Date());
      } catch {
        /* jaringan putus: coba lagi di siklus berikutnya */
      } finally {
        running = false;
      }
    }
    liveToggle.addEventListener("change", () => {
      localStorage.setItem(KEY, liveToggle.checked ? "on" : "off");
      if (liveToggle.checked) pull(true);
    });
    const now = document.querySelector("[data-live-now]");
    if (now)
      now.addEventListener("click", (e) => {
        e.preventDefault();
        pull(true);
      });
    setInterval(pull, 15000);
    document.addEventListener("visibilitychange", () => pull());
  }

  // ---------------------------------------------------------------- peta live (Leaflet + OpenStreetMap)
  const box = document.getElementById("live-map");
  const seed = document.getElementById("live-map-data");
  if (!box || !seed || typeof window.L === "undefined") return; // fallback SVG tetap tampil
  const L = window.L;

  let data;
  try {
    data = JSON.parse(seed.textContent || "{}");
  } catch {
    return;
  }

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  };
  // Ikon statis (bukan data pengguna) → aman lewat innerHTML.
  const BIKE =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17.5v-2.672a2 2 0 0 0-.586-1.414l-2.006-2.006a.5.5 0 0 1 .053-.754l3.116-2.337a.5.5 0 0 1 .716.123l1.113 1.67a2 2 0 0 0 1.664.89H17"/><circle cx="16" cy="5" r="1" fill="currentColor"/><circle cx="18.5" cy="17.5" r="3.5"/><circle cx="5.5" cy="17.5" r="3.5"/></svg>';
  const STATE = { idle: "Standby", busy: "Mengantar", stale: "Lokasi lama" };

  box.textContent = ""; // buang fallback SVG
  const dark = localStorage.getItem("jg-map-theme") !== "light";
  box.classList.toggle("map-dark", dark);

  const map = L.map(box, { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
  // View wajib di-set sebelum menambah lingkaran/marker.
  const z0 = (data.zones || []).find((z) => z.id === data.zoneId);
  map.setView(z0 ? [z0.lat, z0.lng] : [-6.9, 107.6], 14);
  map.attributionControl.setPrefix('<a href="https://leafletjs.com" target="_blank" rel="noopener noreferrer">Leaflet</a>');
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    // Kebijakan tile OSM mewajibkan Referer; kirim origin saja (tanpa path) walau header global no-referrer.
    referrerPolicy: "strict-origin-when-cross-origin",
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>',
  }).addTo(map);
  map.on("focus", () => map.scrollWheelZoom.enable());
  map.on("blur", () => map.scrollWheelZoom.disable());

  // Tombol tema terang/gelap
  const ThemeCtl = L.Control.extend({
    options: { position: "topright" },
    onAdd() {
      const b = el("button", "map-theme-btn", box.classList.contains("map-dark") ? "☀️ Terang" : "🌙 Gelap");
      b.type = "button";
      L.DomEvent.disableClickPropagation(b);
      b.addEventListener("click", () => {
        const nowDark = !box.classList.contains("map-dark");
        box.classList.toggle("map-dark", nowDark);
        localStorage.setItem("jg-map-theme", nowDark ? "dark" : "light");
        b.textContent = nowDark ? "☀️ Terang" : "🌙 Gelap";
      });
      return b;
    },
  });
  map.addControl(new ThemeCtl());

  const zoneLayer = L.layerGroup().addTo(map);
  const pinLayer = L.layerGroup().addTo(map);
  let fitted = false;

  function popup(title, lines, href, linkText) {
    const p = el("div", "map-pop");
    p.appendChild(el("b", "", title));
    for (const l of lines) if (l) p.appendChild(el("div", "", l));
    const a = el("a", "", linkText);
    a.href = href;
    p.appendChild(a);
    return p;
  }

  function render(d) {
    zoneLayer.clearLayers();
    pinLayer.clearLayers();
    let selected = null;
    for (const z of d.zones || []) {
      const sel = z.id === d.zoneId;
      const c = L.circle([z.lat, z.lng], {
        radius: z.radiusM,
        color: sel ? "#f97316" : "#94a3b8",
        weight: 2,
        dashArray: "8 8",
        fillColor: sel ? "#f97316" : "#94a3b8",
        fillOpacity: sel ? 0.07 : 0.03,
        interactive: false,
      }).addTo(zoneLayer);
      if (sel) selected = c;
    }
    for (const r of d.runners || []) {
      const wrap = el("div", `rmk rmk-${r.state}`);
      const dot = el("span", "rmk-dot");
      dot.innerHTML = BIKE;
      wrap.appendChild(dot);
      wrap.appendChild(el("span", "rmk-label", r.name));
      L.marker([r.lat, r.lng], {
        icon: L.divIcon({ html: wrap, className: "", iconSize: [90, 56], iconAnchor: [45, 18] }),
        title: r.name,
        riseOnHover: true,
      })
        .bindPopup(popup(r.name, [STATE[r.state] || r.state, r.seen ? `Lokasi ${r.seen}` : ""], `/admin/users/${encodeURIComponent(r.id)}`, "Buka profil runner →"))
        .addTo(pinLayer);
    }
    for (const o of d.orders || []) {
      const wrap = el("div", "omk");
      wrap.appendChild(el("span", "omk-ping"));
      wrap.appendChild(el("span", "omk-pill", `! ${o.code}`));
      L.marker([o.lat, o.lng], {
        icon: L.divIcon({ html: wrap, className: "", iconSize: [110, 26], iconAnchor: [55, 13] }),
        title: o.code,
        zIndexOffset: 1000,
        riseOnHover: true,
      })
        .bindPopup(popup(o.code, [o.reason], `/admin/orders/${encodeURIComponent(o.id)}`, "Tinjau order →"))
        .addTo(pinLayer);
    }
    const nr = document.querySelector("[data-map-runners]");
    const no = document.querySelector("[data-map-orders]");
    if (nr) nr.textContent = String((d.runners || []).length);
    if (no) no.textContent = String((d.orders || []).length);
    if (!fitted && selected) {
      map.invalidateSize();
      map.fitBounds(selected.getBounds(), { padding: [16, 16], animate: false });
      fitted = true;
    }
  }

  render(data);

  // Polling posisi tiap 20 detik saat tab terlihat
  const src = box.dataset.src;
  async function refresh() {
    if (document.hidden || !src) return;
    try {
      const res = await fetch(src, { credentials: "same-origin", headers: { accept: "application/json" } });
      if (res.ok) render(await res.json());
    } catch {
      /* jaringan putus: coba lagi di siklus berikutnya */
    }
  }
  setInterval(refresh, 20000);
  document.addEventListener("visibilitychange", refresh);
})();
