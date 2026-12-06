/** Keep installed touch apps inside their viewport while allowing inner scrolling. */
export function installMobilePwaGuards(): boolean {
  const standalone = window.matchMedia("(display-mode: standalone)").matches ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
  if (!standalone || navigator.maxTouchPoints === 0) return false;

  document.documentElement.classList.add("mobile-pwa");
  document.querySelector('meta[name="viewport"]')?.setAttribute(
    "content",
    "width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content",
  );

  const preventGesture = (event: Event) => {
    if (event.cancelable) event.preventDefault();
  };
  document.addEventListener("gesturestart", preventGesture, { passive: false });
  document.addEventListener("gesturechange", preventGesture, { passive: false });
  document.addEventListener("gestureend", preventGesture, { passive: false });

  let lastX = 0;
  let lastY = 0;
  document.addEventListener("touchstart", (event) => {
    if (event.touches.length > 1) {
      preventGesture(event);
      return;
    }
    lastX = event.touches[0].clientX;
    lastY = event.touches[0].clientY;
  }, { passive: false });

  document.addEventListener("touchmove", (event) => {
    if (event.touches.length > 1) {
      preventGesture(event);
      return;
    }
    const touch = event.touches[0];
    const deltaX = touch.clientX - lastX;
    const deltaY = touch.clientY - lastY;
    lastX = touch.clientX;
    lastY = touch.clientY;
    if (Math.abs(deltaX) >= Math.abs(deltaY)) return;

    // Walk nested scroll containers so lists, dialogs and textareas still scroll.
    for (const target of event.composedPath()) {
      if (!(target instanceof HTMLElement)) continue;
      const style = getComputedStyle(target);
      // Canvas and drag surfaces own their pointer gestures.
      if (style.touchAction === "none") return;
      if (!/^(auto|scroll|overlay)$/.test(style.overflowY)) continue;
      const maxScroll = target.scrollHeight - target.clientHeight;
      if (maxScroll <= 0) continue;
      if ((deltaY < 0 && target.scrollTop < maxScroll - 1) ||
          (deltaY > 0 && target.scrollTop > 0)) return;
      // A contained scroller cannot hand its boundary gesture to its parent.
      if (style.overscrollBehaviorY === "none" ||
          style.overscrollBehaviorY === "contain") break;
    }
    preventGesture(event);
  }, { passive: false });

  return true;
}
