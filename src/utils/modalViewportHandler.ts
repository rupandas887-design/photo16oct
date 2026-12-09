/**
 * Universal Viewport & Auto-Scroll Controller for Popups, Modals, and Overlays.
 * 
 * Ensures that whenever ANY modal, popup, dialog, or overlay opens across ANY dashboard:
 * 1. Tracks outer modal roots cleanly (never treating inner form cards or mutated children as new modals).
 * 2. Neutralizes CSS containing blocks (transforms, filters, perspective) on ancestor elements
 *    outside the modal overlay so fixed popups are never trapped inside scrolled tables/cards.
 * 3. Resets internal scrollable containers inside the modal to TOP (scrollTop = 0) ONLY on initial open,
 *    and immediately cancels pending timers if the user interacts/scrolls inside the modal.
 * 4. Respects intentional `overflow-hidden` overlays that use internal flex scroll bodies.
 * 5. Safely locks background scrolling while preserving exact original page scroll position.
 */

// Global scroll state tracker
let isGlobalModalViewportInitialized = false;
let activeModalCount = 0;
let savedScrollY = 0;
let isBackgroundLocked = false;
const activeAncestorElements = new Set<HTMLElement>();
const trackedModals = new Set<HTMLElement>();
const userInteractedModals = new WeakSet<HTMLElement>();
const pendingResetTimers = new WeakMap<HTMLElement, number[]>();

function clearPendingTimersForModal(el: HTMLElement) {
  const timers = pendingResetTimers.get(el);
  if (timers && timers.length > 0) {
    timers.forEach((id) => window.clearTimeout(id));
    pendingResetTimers.delete(el);
  }
}

function attachUserInteractionGuard(el: HTMLElement) {
  if ((el as any).__modalInteractionGuarded) return;
  (el as any).__modalInteractionGuarded = true;

  const markInteracted = () => {
    userInteractedModals.add(el);
    clearPendingTimersForModal(el);
  };

  el.addEventListener('wheel', markInteracted, { passive: true, capture: true });
  el.addEventListener('touchstart', markInteracted, { passive: true, capture: true });
  el.addEventListener('touchmove', markInteracted, { passive: true, capture: true });
  el.addEventListener('pointerdown', markInteracted, { passive: true, capture: true });
}

/**
 * Resets the scroll position of a modal and its internal scrollable containers to top (scrollTop = 0).
 */
export function resetInternalScrollContainersToTop(container: HTMLElement) {
  if (!container || typeof window === 'undefined') return;

  const resetElement = (el: HTMLElement) => {
    try {
      if (el.scrollTop !== 0) el.scrollTop = 0;
      if (el.scrollLeft !== 0) el.scrollLeft = 0;
    } catch {
      // Ignore errors
    }
  };

  resetElement(container);

  const scrollableElements = container.querySelectorAll<HTMLElement>(
    '.overflow-y-auto, .overflow-auto, .overflow-y-scroll, [class*="overflow-y-auto"], [class*="overflow-auto"], [class*="overflow-y-scroll"], [data-scroll-container="true"]'
  );

  scrollableElements.forEach((el) => {
    resetElement(el);
  });

  const allElements = container.querySelectorAll<HTMLElement>('div, form, section, main, article');
  allElements.forEach((el) => {
    try {
      if (el.scrollHeight > el.clientHeight && el.clientHeight > 0) {
        const style = window.getComputedStyle(el);
        if (
          style.overflowY === 'auto' ||
          style.overflowY === 'scroll' ||
          style.overflow === 'auto' ||
          style.overflow === 'scroll'
        ) {
          resetElement(el);
        }
      }
    } catch {
      // Ignore errors
    }
  });
}

function isFixedOverlayElement(el: HTMLElement): boolean {
  const className = typeof el.className === 'string' ? el.className : '';
  if (
    className.includes('pointer-events-none') ||
    className.includes('bg-transparent') ||
    (className.includes('lg:hidden') && className.includes('z-40')) ||
    el.id === 'erp-global-toast-portal-root' ||
    el.id === 'studio_loader_overlay' ||
    el.querySelector('#production-action-dropdown')
  ) {
    return false;
  }
  return (
    className.includes('fixed') &&
    (className.includes('inset-0') || (className.includes('top-0') && className.includes('left-0'))) &&
    (className.includes('backdrop') ||
      className.includes('bg-black') ||
      className.includes('bg-slate') ||
      className.includes('bg-zinc'))
  );
}

/**
 * Checks whether an HTMLElement is currently an open, visible outer modal/popup/overlay.
 */
export function isVisibleModal(el: HTMLElement): boolean {
  if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
  if (!document.body.contains(el)) return false;
  if (
    el.id === 'erp-global-toast-portal-root' ||
    el.id === 'studio_loader_overlay' ||
    el.closest('#erp-global-toast-portal-root')
  ) {
    return false;
  }

  const role = el.getAttribute('role');
  const isDialogRole = role === 'dialog' || role === 'alertdialog';
  const fixedOverlay = isFixedOverlayElement(el);

  const className = typeof el.className === 'string' ? el.className : '';
  if (
    className.includes('pointer-events-none') ||
    className.includes('bg-transparent') ||
    (className.includes('lg:hidden') && className.includes('z-40'))
  ) {
    return false;
  }

  const id = el.id || '';
  const lowerId = id.toLowerCase();
  const lowerClass = className.toLowerCase();

  const isNamedModal =
    lowerId.includes('modal') ||
    lowerId.includes('popup') ||
    lowerId.includes('dialog') ||
    lowerId.includes('dossier') ||
    lowerId.includes('drawer') ||
    lowerId.includes('preview') ||
    lowerId.includes('wizard') ||
    lowerClass.includes('modal') ||
    lowerClass.includes('popup') ||
    lowerClass.includes('dialog');

  if (!fixedOverlay && !isDialogRole && !isNamedModal) return false;

  // Never treat an inner element inside an already-fixed modal overlay as a separate modal root
  // (fixes scroll resets triggered when checkboxes/conditional sections render inside a popup)
  if (!fixedOverlay && el.parentElement) {
    const ancestorFixedOverlay = el.parentElement.closest('.fixed.inset-0, [class*="fixed"][class*="inset-0"]') as HTMLElement | null;
    if (ancestorFixedOverlay && isFixedOverlayElement(ancestorFixedOverlay)) {
      return false;
    }
  }

  // Also skip non-overlay inline wrappers inside forms unless they actually behave as dialogs/overlays
  if (!fixedOverlay && !isDialogRole) {
    const style = window.getComputedStyle(el);
    if (style.position !== 'fixed' && style.position !== 'sticky') {
      return false;
    }
  }

  const style = window.getComputedStyle(el);
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    parseFloat(style.opacity || '1') === 0 ||
    style.pointerEvents === 'none' ||
    el.hasAttribute('hidden') ||
    (el.offsetWidth === 0 && el.offsetHeight === 0 && style.position !== 'fixed')
  ) {
    return false;
  }

  return true;
}

/**
 * Locks background scrolling safely while preserving current page scroll position
 * without breaking iOS/iPadOS/macOS WebKit touch & trackpad scrolling inside modals.
 */
function lockBackgroundScroll() {
  if (typeof window === 'undefined') return;

  if (!isBackgroundLocked) {
    savedScrollY = window.scrollY || window.pageYOffset || document.documentElement.scrollTop || 0;
    isBackgroundLocked = true;
  }

  if (document.body.style.overflow !== 'hidden') {
    document.body.style.overflow = 'hidden';
  }
  if (document.documentElement.style.overflow !== 'hidden') {
    document.documentElement.style.overflow = 'hidden';
  }
  document.body.dataset.modalViewportLocked = 'true';
}

/**
 * Unlocks background scrolling safely and restores the exact original scroll position without page jumps.
 */
function unlockBackgroundScroll() {
  if (typeof window === 'undefined') return;

  const restoreY = savedScrollY;
  const hadFixedPosition = document.body.style.position === 'fixed';

  document.body.style.position = '';
  document.body.style.top = '';
  document.body.style.left = '';
  document.body.style.right = '';
  document.body.style.width = '';
  document.body.style.overflow = '';
  document.documentElement.style.overflow = '';
  delete document.body.dataset.modalViewportLocked;

  if (hadFixedPosition && restoreY > 0) {
    window.scrollTo({
      top: restoreY,
      left: 0,
      behavior: 'instant' as ScrollBehavior,
    });
  }

  isBackgroundLocked = false;
}

/**
 * Ensures a modal/popup is positioned properly within the visible viewport and reset to top on open.
 */
export function ensureModalScrolledToTop(target: HTMLElement | string | null | undefined) {
  if (typeof window === 'undefined' || !target) return;

  const element = typeof target === 'string' ? (document.querySelector(target) as HTMLElement) : target;
  if (!element) return;

  const performPositionAndReset = (shouldResetScroll: boolean) => {
    if (!document.body.contains(element)) return;

    if (shouldResetScroll && !userInteractedModals.has(element)) {
      resetInternalScrollContainersToTop(element);
    }

    const fixedOverlay = (
      isFixedOverlayElement(element)
        ? element
        : element.closest('.fixed.inset-0, [class*="fixed"][class*="inset-0"]')
    ) as HTMLElement | null;

    if (fixedOverlay) {
      if (shouldResetScroll && !userInteractedModals.has(element)) {
        if (fixedOverlay.scrollTop !== 0) fixedOverlay.scrollTop = 0;
        if (fixedOverlay.scrollLeft !== 0) fixedOverlay.scrollLeft = 0;
      }

      // Only add overflow-y: auto if overlay does not intentionally constrain itself with overflow-hidden
      if (!fixedOverlay.classList.contains('overflow-hidden') && !fixedOverlay.classList.contains('overflow-y-auto')) {
        fixedOverlay.style.setProperty('overflow-y', 'auto', 'important');
      }
      fixedOverlay.style.setProperty('overscroll-behavior', 'contain', 'important');

      const modalCard = (fixedOverlay.querySelector<HTMLElement>(
        'div[id*="modal"], div[id*="card"], div[id*="dossier"], div[id*="popup"], div.bg-zinc-900, div.bg-zinc-950, div.bg-slate-900, div.bg-slate-950, [role="dialog"], [role="alertdialog"], .max-w-xl, .max-w-2xl, .max-w-3xl, .max-w-4xl, .max-w-5xl, .rounded-2xl, .rounded-3xl'
      ) || fixedOverlay.firstElementChild) as HTMLElement | null;

      if (modalCard && modalCard !== fixedOverlay) {
        if (shouldResetScroll && !userInteractedModals.has(element)) {
          if (modalCard.scrollTop !== 0) modalCard.scrollTop = 0;
          resetInternalScrollContainersToTop(modalCard);
        }

        const isFullScreenDossier =
          modalCard.classList.contains('w-full') &&
          (modalCard.classList.contains('h-full') || modalCard.classList.contains('h-[100dvh]') || modalCard.classList.contains('h-screen'));
        if (!isFullScreenDossier) {
          if (!modalCard.style.maxHeight) {
            modalCard.style.setProperty('max-height', 'min(94vh, 94dvh, calc(100vh - 24px))', 'important');
          }
          if (!fixedOverlay.classList.contains('overflow-hidden')) {
            modalCard.style.setProperty('margin-top', 'auto', 'important');
            modalCard.style.setProperty('margin-bottom', 'auto', 'important');
          }
        }
      }
      return;
    }

    try {
      if (shouldResetScroll && typeof element.scrollIntoView === 'function') {
        element.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      }
    } catch {
      // Ignore
    }
  };

  attachUserInteractionGuard(element);
  performPositionAndReset(true);

  clearPendingTimersForModal(element);
  const timers: number[] = [];
  if (typeof requestAnimationFrame !== 'undefined') {
    requestAnimationFrame(() => performPositionAndReset(true));
  }
  timers.push(window.setTimeout(() => performPositionAndReset(true), 40));
  pendingResetTimers.set(element, timers);
}

/**
 * Global lifecycle observer that monitors modals across all dashboards and maintains:
 * - Containing block neutralization (removes transform/filter traps on ancestors)
 * - Safe scroll lock and restoration
 * - Initial auto-scroll to top without overriding subsequent user scrolling
 */
export function initGlobalModalViewportHandler() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  if (isGlobalModalViewportInitialized) return () => {};

  isGlobalModalViewportInitialized = true;

  const updateModalsAndAncestors = () => {
    const candidates = document.querySelectorAll<HTMLElement>(
      '.fixed.inset-0, [class*="fixed"][class*="inset-0"], [role="dialog"], [role="alertdialog"]'
    );

    const currentVisibleModals = new Set<HTMLElement>();
    const currentActiveAncestors = new Set<HTMLElement>();

    candidates.forEach((el) => {
      if (isVisibleModal(el)) {
        currentVisibleModals.add(el);

        let parent = el.parentElement;
        while (parent && parent !== document.body && parent !== document.documentElement) {
          currentActiveAncestors.add(parent);
          if (!parent.classList.contains('modal-viewport-ancestor')) {
            parent.classList.add('modal-viewport-ancestor');
          }
          parent = parent.parentElement;
        }

        if (!trackedModals.has(el)) {
          trackedModals.add(el);
          ensureModalScrolledToTop(el);
        }
      }
    });

    trackedModals.forEach((m) => {
      if (!currentVisibleModals.has(m) || !document.body.contains(m)) {
        clearPendingTimersForModal(m);
        userInteractedModals.delete(m);
        trackedModals.delete(m);
      }
    });

    activeAncestorElements.forEach((anc) => {
      if (!currentActiveAncestors.has(anc)) {
        anc.classList.remove('modal-viewport-ancestor');
        activeAncestorElements.delete(anc);
      }
    });

    currentActiveAncestors.forEach((anc) => {
      activeAncestorElements.add(anc);
    });

    activeModalCount = currentVisibleModals.size;
    if (activeModalCount > 0) {
      lockBackgroundScroll();
    } else if (isBackgroundLocked || document.body.style.overflow === 'hidden' || document.documentElement.style.overflow === 'hidden') {
      unlockBackgroundScroll();
    }
  };

  let rafPending = false;
  const scheduleUpdate = () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      updateModalsAndAncestors();
    });
  };

  const observer = new MutationObserver(() => {
    scheduleUpdate();
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'open', 'data-state'],
  });

  const handleInteraction = () => {
    setTimeout(updateModalsAndAncestors, 30);
    setTimeout(updateModalsAndAncestors, 150);
  };

  // Self-healing guard: if background scroll lock is active when the user attempts to scroll,
  // verify immediately that a visible modal still exists; if not, unlock synchronously.
  const handleScrollAttemptGuard = () => {
    if (isBackgroundLocked || document.body.style.overflow === 'hidden' || document.documentElement.style.overflow === 'hidden') {
      updateModalsAndAncestors();
    }
  };

  window.addEventListener('click', handleInteraction, true);
  window.addEventListener('wheel', handleScrollAttemptGuard, { passive: true, capture: true });
  window.addEventListener('touchstart', handleScrollAttemptGuard, { passive: true, capture: true });
  window.addEventListener('resize', scheduleUpdate);
  window.addEventListener('orientationchange', scheduleUpdate);

  updateModalsAndAncestors();

  return () => {
    observer.disconnect();
    window.removeEventListener('click', handleInteraction, true);
    window.removeEventListener('wheel', handleScrollAttemptGuard, true);
    window.removeEventListener('touchstart', handleScrollAttemptGuard, true);
    window.removeEventListener('resize', scheduleUpdate);
    window.removeEventListener('orientationchange', scheduleUpdate);

    trackedModals.forEach((m) => clearPendingTimersForModal(m));
    activeAncestorElements.forEach((anc) => {
      anc.classList.remove('modal-viewport-ancestor');
    });
    activeAncestorElements.clear();
    trackedModals.clear();
    unlockBackgroundScroll();
    isGlobalModalViewportInitialized = false;
  };
}
