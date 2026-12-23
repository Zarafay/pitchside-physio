/* global L */
(() => {
  const params = new URLSearchParams(location.hash.slice(1));
  const lat = Number(params.get("lat")),
    lon = Number(params.get("lon"));
  const hasPoint =
    params.has("lat") &&
    params.has("lon") &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180;
  const readOnly = params.get("mode") === "view";
  if (readOnly && !hasPoint) {
    document.getElementById("map").hidden = true;
    document.querySelector(".crosshair").hidden = true;
    document.getElementById("confirm").hidden = true;
    document.getElementById("status").textContent = "No venue pin supplied.";
    return;
  }
  const map = L.map("map", {
    center: hasPoint ? [lat, lon] : [53.4, -8],
    zoom: hasPoint ? 14 : 6,
    minZoom: 3,
    maxZoom: 19,
    worldCopyJump: true,
  });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>',
    updateWhenIdle: true,
    keepBuffer: 1,
  })
    .addTo(map)
    .on("tileerror", () => {
      status.textContent =
        "Map could not load. Check your connection or close and retry.";
    });
  const status = document.getElementById("status"),
    button = document.getElementById("confirm");
  if (readOnly) {
    document.title = "Venue location";
    document.querySelector(".crosshair").hidden = true;
    button.hidden = true;
  }
  if (readOnly || (hasPoint && !params.has("radius"))) {
    L.circleMarker([lat, lon], {
      radius: 9,
      interactive: false,
      color: "#fff",
      weight: 3,
      fillColor: "#18583e",
      fillOpacity: 1,
    })
      .addTo(map)
      .bindTooltip("Venue pin", {
        permanent: true,
        direction: "top",
        offset: [0, -10],
      });
  }
  const radius = readOnly ? 0 : Number(params.get("radius"));
  const ring =
    radius >= 1 && radius <= 500
      ? L.circle(map.getCenter(), {
          radius: radius * 1000,
          color: "#236b52",
          weight: 1,
          fillOpacity: 0.06,
        }).addTo(map)
      : null;
  function update() {
    if (readOnly) {
      status.textContent = "Venue pin supplied by the organiser.";
      return;
    }
    button.disabled = map.getZoom() < 12;
    status.textContent = button.disabled
      ? "Zoom in to choose a precise point."
      : "Move the map or tap a place, then confirm the centre.";
    if (ring) ring.setLatLng(map.getCenter());
  }
  map.on("moveend zoomend", update);
  if (!readOnly) map.on("click", (e) => map.panTo(e.latlng));
  button.addEventListener("click", () => {
    if (readOnly || map.getZoom() < 12) return;
    const c = map.getCenter().wrap();
    const value = {
      type: "pitchside.map.point",
      latitude: Number(c.lat.toFixed(6)),
      longitude: Number(c.lng.toFixed(6)),
    };
    if (window.ReactNativeWebView)
      window.ReactNativeWebView.postMessage(JSON.stringify(value));
    else if (document.referrer) {
      try {
        window.parent.postMessage(value, new URL(document.referrer).origin);
      } catch {
        status.textContent = "Reopen the map from your profile or request.";
      }
    }
  });
  new ResizeObserver(() => {
    map.invalidateSize();
    const rect = document.getElementById("map").getBoundingClientRect();
    document.querySelector(".crosshair").style.top = rect.height / 2 + "px";
  }).observe(document.getElementById("map"));
  update();
})();
