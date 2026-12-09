import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// Safeguard Node.prototype.contains to prevent errors when target is null/undefined or not a Node
if (typeof window !== 'undefined' && typeof Node !== 'undefined' && Node.prototype.contains) {
  const originalContains = Node.prototype.contains;
  Node.prototype.contains = function(other: any) {
    if (!other || !(other instanceof Node)) {
      return false;
    }
    return originalContains.call(this, other);
  };
}

// Default touchstart, touchmove, wheel, and scroll listeners to passive: true
// so iOS Safari, iPadOS, macOS Safari, and Android Chrome never block hardware-accelerated scrolling.
if (typeof window !== 'undefined' && typeof EventTarget !== 'undefined' && EventTarget.prototype.addEventListener) {
  const originalAddEventListener = EventTarget.prototype.addEventListener;
  const passiveEvents = new Set(['touchstart', 'touchmove', 'wheel', 'mousewheel', 'scroll']);
  EventTarget.prototype.addEventListener = function(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) {
    if (passiveEvents.has(type)) {
      if (options === undefined || typeof options === 'boolean') {
        return originalAddEventListener.call(this, type, listener, {
          capture: Boolean(options),
          passive: true,
        });
      }
      if (typeof options === 'object' && options !== null && options.passive === undefined) {
        return originalAddEventListener.call(this, type, listener, {
          ...options,
          passive: true,
        });
      }
    }
    return originalAddEventListener.call(this, type, listener, options);
  };
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
