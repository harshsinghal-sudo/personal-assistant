// The web app's service worker: shows notifications while the app is closed, and opens the
// right card when one is tapped. It keeps no pages or data on the device.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let alert = {};
  try {
    alert = event.data?.json() ?? {};
  } catch {
    alert = {};
  }
  // A browser takes its permission back from a page that shows nothing.
  event.waitUntil(
    self.registration.showNotification(alert.title || "Assistant", {
      body: alert.body || "",
      icon: "/icon-192.png",
      ...(alert.briefId ? { tag: `brief-${alert.briefId}` } : {}),
      data: { briefId: alert.briefId ?? null },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const briefId = event.notification.data?.briefId;
  const route = { page: "foryou", ...(briefId ? { briefId } : {}) };
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windows) => {
      const open = windows[0];
      if (!open) return self.clients.openWindow(`/#page=foryou${briefId ? `&brief=${briefId}` : ""}`);
      open.postMessage({ route });
      return open.focus();
    })
  );
});
