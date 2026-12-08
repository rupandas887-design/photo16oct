import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

const GLOBAL_TOAST_PORTAL_ID = 'erp-global-toast-portal-root';
let bodyObserverInitialized = false;

function ensureBodyLastChildObserver(root: HTMLElement): void {
  if (bodyObserverInitialized || typeof MutationObserver === 'undefined' || !document.body) {
    return;
  }
  bodyObserverInitialized = true;

  const observer = new MutationObserver((mutations) => {
    let otherChildAdded = false;
    for (const mutation of mutations) {
      if (mutation.type === 'childList') {
        for (let i = 0; i < mutation.addedNodes.length; i++) {
          const node = mutation.addedNodes[i];
          if (node !== root && node.nodeType === Node.ELEMENT_NODE) {
            otherChildAdded = true;
            break;
          }
        }
      }
      if (otherChildAdded) break;
    }

    if (
      otherChildAdded &&
      document.body &&
      document.body.contains(root) &&
      document.body.lastElementChild !== root
    ) {
      document.body.appendChild(root);
    }
  });

  observer.observe(document.body, { childList: true });
}

export function getOrCreateGlobalToastPortalRoot(): HTMLElement | null {
  if (typeof document === 'undefined' || !document.body) {
    return null;
  }

  let root = document.getElementById(GLOBAL_TOAST_PORTAL_ID);
  if (!root) {
    root = document.createElement('div');
    root.id = GLOBAL_TOAST_PORTAL_ID;
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    root.setAttribute('data-global-toast-portal', 'true');
    root.className = 'toast global-toast-portal-root z-[99999] pointer-events-none';
    document.body.appendChild(root);
  } else if (document.body.lastElementChild !== root && root.childElementCount === 0) {
    document.body.appendChild(root);
  }

  ensureBodyLastChildObserver(root);
  return root;
}

export function appendImperativeToastToGlobalPortal(toastElement: HTMLElement): void {
  const root = getOrCreateGlobalToastPortalRoot();
  if (!toastElement.classList.contains('pointer-events-auto')) {
    toastElement.classList.add('pointer-events-auto');
  }
  if (root) {
    if (document.body && document.body.lastElementChild !== root) {
      document.body.appendChild(root);
    }
    root.appendChild(toastElement);
  } else if (typeof document !== 'undefined' && document.body) {
    document.body.appendChild(toastElement);
  }
}

interface GlobalToastPortalProps {
  children: React.ReactNode;
}

export const GlobalToastPortal: React.FC<GlobalToastPortalProps> = ({ children }) => {
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(() =>
    getOrCreateGlobalToastPortalRoot()
  );

  useEffect(() => {
    const root = getOrCreateGlobalToastPortalRoot();
    if (root && document.body && document.body.lastElementChild !== root) {
      document.body.appendChild(root);
    }
    if (root !== portalRoot) {
      setPortalRoot(root);
    }
  }, [children, portalRoot]);

  if (!children || !portalRoot) {
    return null;
  }

  return createPortal(children, portalRoot);
};
