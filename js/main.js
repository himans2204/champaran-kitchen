(function () {
  "use strict";

  const Store = window.ChamparanStore;
  const MenuApi = window.ChamparanMenuApi;
  const Cart = window.ChamparanCart;
  const OrderApi = window.ChamparanOrderApi;
  const PENDING_ORDER_KEY = "champaran_kitchen_pending_order_v1";

  // 1. Mobile navigation toggle
  const navToggle = document.querySelector(".nav-toggle");
  const siteNav = document.getElementById("site-nav");

  function setMenuOpen(isOpen) {
    if (!navToggle || !siteNav) return;
    navToggle.setAttribute("aria-expanded", String(isOpen));
    siteNav.classList.toggle("is-open", isOpen);
  }

  if (navToggle && siteNav) {
    navToggle.addEventListener("click", function () {
      const expanded = navToggle.getAttribute("aria-expanded") === "true";
      setMenuOpen(!expanded);
    });

    siteNav.addEventListener("click", function (event) {
      if (event.target.closest("a")) {
        setMenuOpen(false);
      }
    });

    document.addEventListener("keydown", function (event) {
      if (
        event.key === "Escape" &&
        navToggle.getAttribute("aria-expanded") === "true"
      ) {
        setMenuOpen(false);
        navToggle.focus();
      }
    });

    const desktopQuery = window.matchMedia("(min-width: 768px)");
    const handleResize = function (e) {
      if (e.matches) {
        setMenuOpen(false);
      }
    };
    if (desktopQuery.addEventListener) {
      desktopQuery.addEventListener("change", handleResize);
    }
  }

  // 2. Customer state (reads owner menu/schedule WITHOUT ever modifying it)
  const statusBox = document.getElementById("service-status");
  const statusLabel = document.getElementById("service-status-label");
  const statusDetail = document.getElementById("service-status-detail");
  const thaliGrid = document.getElementById("thali-grid");
  const orderFeedback = document.getElementById("menu-order-feedback");
  const headerCartCount = document.getElementById("header-cart-count");
  const menuCartBar = document.getElementById("menu-cart-bar");
  const menuCartBarInfo = document.getElementById("menu-cart-bar-info");
  const orderStepsEl = document.getElementById("order-steps");
  const orderFlowBody = document.getElementById("order-flow-body");
  const orderFlowSection = document.getElementById("order-flow");

  let cartState = Cart ? Cart.loadCart() : { service: null, items: [] };
  let liveState = null; // Loaded strictly from Supabase via ChamparanMenuApi
  let menuLoadStatus = "loading"; // "loading" | "ready" | "error"
  let menuLoadError = "";
  let refreshWarning = "";
  let isFetchingMenu = false;
  let menuLoadGeneration = 0;
  let lastFetchAt = 0;
  let lastRenderedServiceKey = "";
  const MENU_REFRESH_INTERVAL_MS = 60000;
  const VISIBILITY_REFRESH_MIN_GAP_MS = 30000;

  const cardQuantities = {}; // { [thaliId]: number }
  let currentStep = "cart"; // "cart" | "checkout" | "summary" | "confirmation"
  let checkoutDraft = {
    name: "",
    mobile: "",
    orderType: "delivery",
    address: "",
    instructions: "",
    paymentPreference: "cod",
  };
  let checkoutErrors = {};
  let confirmedOrder = null;
  let isSubmittingOrder = false;
  let submitOrderError = "";
  let cartMutationError = "";
  let cartChangedDuringSubmit = false;
  let cartCleanupNotice = "";
  let confirmingCorruptedReset = false;
  let turnstileToken = "";
  let turnstileWidgetId = null;
  let turnstileError = "";
  let turnstileLoadTimer = null;
  let pendingState = loadPendingIdempotency();
  let pendingIdempotency = pendingState.status === "valid" ? pendingState.record : null;
  let hasPendingReloadRecovery = pendingState.status === "valid";

  function loadPendingIdempotency() {
    let raw = null;
    try {
      const storage = window.sessionStorage;
      if (!storage || typeof storage.getItem !== "function") {
        return { status: "storage_error", record: null };
      }
      raw = storage.getItem(PENDING_ORDER_KEY);
    } catch (_err) {
      return { status: "storage_error", record: null };
    }

    if (!raw) {
      return { status: "none", record: null };
    }

    try {
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof parsed.key === "string" &&
        typeof parsed.digest === "string" &&
        parsed.digest.trim().length > 0 &&
        OrderApi &&
        OrderApi.isValidIdempotencyKey(parsed.key)
      ) {
        return {
          status: "valid",
          record: { key: parsed.key, digest: parsed.digest },
        };
      }
      return { status: "corrupted", record: null };
    } catch (_err) {
      return { status: "corrupted", record: null };
    }
  }

  function savePendingIdempotency(record) {
    if (!record) {
      pendingState = { status: "none", record: null };
      pendingIdempotency = null;
      hasPendingReloadRecovery = false;
      confirmingCorruptedReset = false;
      try {
        const storage = window.sessionStorage;
        if (storage && typeof storage.removeItem === "function") {
          storage.removeItem(PENDING_ORDER_KEY);
        }
      } catch (_err) {
        // Best-effort cleanup after confirmed success or explicit reset
      }
      return { ok: true };
    }

    try {
      const storage = window.sessionStorage;
      if (
        !storage ||
        typeof storage.setItem !== "function" ||
        typeof storage.getItem !== "function"
      ) {
        pendingState = { status: "storage_error", record: null };
        pendingIdempotency = null;
        return { ok: false };
      }
      const serialized = JSON.stringify(record);
      storage.setItem(PENDING_ORDER_KEY, serialized);
      if (storage.getItem(PENDING_ORDER_KEY) !== serialized) {
        pendingState = { status: "storage_error", record: null };
        pendingIdempotency = null;
        return { ok: false };
      }
      pendingState = { status: "valid", record: record };
      pendingIdempotency = record;
      return { ok: true };
    } catch (_err) {
      pendingState = { status: "storage_error", record: null };
      pendingIdempotency = null;
      return { ok: false };
    }
  }

  function getOrCreateIdempotencyKey(digest) {
    const storageErrorMessage =
      "Browser session storage is unavailable, so your order cannot be submitted safely. Your cart is preserved — please enable browser storage or try again in a standard browser window.";
    const corruptedMessage =
      "A saved pending-order record in this browser could not be read. A previous order may already have been submitted, so creating another order could duplicate it. Please review the recovery notice before resetting.";

    // Always re-read storage dynamically (never permanently latch a transient failure).
    const current = loadPendingIdempotency();
    pendingState = current;
    pendingIdempotency = current.status === "valid" ? current.record : null;

    if (current.status === "storage_error") {
      return { ok: false, error: storageErrorMessage };
    }

    if (current.status === "corrupted") {
      return { ok: false, error: corruptedMessage };
    }

    if (current.status === "valid" && current.record.digest === digest) {
      const verified = savePendingIdempotency(current.record);
      if (!verified.ok) {
        return { ok: false, error: storageErrorMessage };
      }
      return { ok: true, key: current.record.key };
    }

    const nextKey = OrderApi ? OrderApi.generateIdempotencyKey() : null;
    if (!nextKey) {
      return {
        ok: false,
        error:
          "Could not prepare a secure order request in this browser. Your cart is preserved — please refresh and try again.",
      };
    }

    const persisted = savePendingIdempotency({ key: nextKey, digest: digest });
    if (!persisted.ok) {
      return { ok: false, error: storageErrorMessage };
    }
    return { ok: true, key: nextKey };
  }

  function serializeCartSnapshot(cart) {
    if (Cart && typeof Cart.serializeCartSnapshot === "function") {
      return Cart.serializeCartSnapshot(cart);
    }
    return JSON.stringify({ service: null, items: [] });
  }

  function shouldShowPendingRecoveryNotice() {
    return (
      pendingState.status === "corrupted" ||
      (hasPendingReloadRecovery && pendingState.status === "valid")
    );
  }

  function buildPendingRecoveryNotice() {
    const notice = document.createElement("div");

    if (pendingState.status === "corrupted") {
      notice.className = "order-alert";
      notice.setAttribute("role", "alert");

      const heading = document.createElement("strong");
      heading.textContent = "Pending order record needs attention: ";
      const msg = document.createElement("span");
      msg.textContent =
        "A previous order submission record in this browser could not be read. A previous order may already have been submitted, so creating another order could duplicate it. Ordering is paused until you explicitly reset this record.";
      notice.append(heading, msg);

      const controls = document.createElement("div");
      controls.style.marginTop = "0.75rem";
      controls.style.display = "flex";
      controls.style.flexWrap = "wrap";
      controls.style.gap = "0.5rem";

      if (!confirmingCorruptedReset) {
        const resetBtn = document.createElement("button");
        resetBtn.type = "button";
        resetBtn.id = "btn-reset-corrupted-pending";
        resetBtn.className = "btn btn-secondary btn-sm";
        resetBtn.textContent = "Reset Pending Record";
        resetBtn.addEventListener("click", function () {
          confirmingCorruptedReset = true;
          renderAll();
        });
        controls.appendChild(resetBtn);
      } else {
        const riskText = document.createElement("p");
        riskText.className = "form-hint";
        riskText.textContent =
          "Only continue if you understand a previous order may already have been submitted and you accept the risk of a duplicate order.";
        notice.appendChild(riskText);

        const confirmResetBtn = document.createElement("button");
        confirmResetBtn.type = "button";
        confirmResetBtn.id = "btn-confirm-reset-pending";
        confirmResetBtn.className = "btn btn-primary btn-sm";
        confirmResetBtn.textContent = "Confirm Reset (I Accept Duplicate Risk)";
        confirmResetBtn.addEventListener("click", function () {
          savePendingIdempotency(null);
          submitOrderError = "";
          renderAll();
        });

        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "btn btn-secondary btn-sm";
        cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", function () {
          confirmingCorruptedReset = false;
          renderAll();
        });

        controls.append(confirmResetBtn, cancelBtn);
      }

      notice.appendChild(controls);
      return notice;
    }

    notice.className = "demo-notice";
    notice.setAttribute("role", "status");
    notice.textContent =
      "A previous order submission may still be awaiting confirmation. If you submit the exact same customer details and cart items again, your previous submission key will be reused safely so a duplicate order is not created.";
    return notice;
  }

  function renderSafeFallbackConfirmation(order) {
    const refText =
      order && typeof order.orderReference === "string"
        ? order.orderReference
        : "";
    if (orderFlowBody) {
      try {
        orderFlowBody.textContent = "";
        const panel = document.createElement("div");
        panel.className = "order-panel";
        panel.setAttribute("role", "status");
        const heading = document.createElement("h3");
        heading.className = "confirm-banner-title";
        heading.textContent = "Order Received — Awaiting Confirmation";
        const refEl = document.createElement("p");
        refEl.className = "confirm-ref";
        refEl.textContent = refText;
        const msg = document.createElement("p");
        msg.className = "confirm-banner-text";
        msg.textContent =
          "Your order was successfully received by Champaran Kitchen. Please save this order reference and do NOT place a duplicate order. Payment has NOT been completed online.";
        panel.append(heading, refEl, msg);
        orderFlowBody.appendChild(panel);
      } catch (_err) {
        // Fall through to feedback banner below
      }
    }
    if (orderFeedback) {
      try {
        orderFeedback.textContent =
          "Order received — awaiting confirmation. Reference: " +
          refText +
          ". Please do not submit a duplicate order.";
        orderFeedback.setAttribute("role", "status");
        orderFeedback.hidden = false;
      } catch (_err) {
        // Nothing further we can safely touch
      }
    }
  }

  function buildOrderSubmissionInput() {
    return {
      name: checkoutDraft.name,
      mobile: checkoutDraft.mobile,
      orderType: checkoutDraft.orderType,
      address:
        checkoutDraft.orderType === "delivery" ? checkoutDraft.address : "",
      instructions: checkoutDraft.instructions,
      paymentPreference: checkoutDraft.paymentPreference,
      items: cartState.items.map(function (item) {
        return { thali_id: item.thaliId, quantity: item.quantity };
      }),
    };
  }

  function formatPlacedAtIST(isoString) {
    if (typeof isoString !== "string" || !isoString) return "";
    const parsed = new Date(isoString);
    if (!Number.isFinite(parsed.getTime())) return isoString;
    if (Store && typeof Store.getNowInKolkata === "function") {
      const ist = Store.getNowInKolkata(parsed);
      return ist.date + " " + ist.displayTime + " IST";
    }
    return isoString;
  }

  function scrollToOrderFlow() {
    if (!orderFlowSection) return;
    orderFlowSection.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function formatMoney(amount) {
    return Store.formatPriceINR(amount) || "₹0";
  }

  function renderServiceStatus(status) {
    if (!statusBox || !statusLabel || !statusDetail) return;

    statusBox.classList.toggle("is-open", status.isOpen);

    if (status.isOpen) {
      statusLabel.textContent = status.activeLabel + " Ordering Open";
      statusDetail.textContent =
        "Accepting " +
        status.activeLabel.toLowerCase() +
        " orders from " +
        Store.formatTime12h(status.openTime) +
        " to " +
        Store.formatTime12h(status.closeTime) +
        " IST.";
      return;
    }

    statusLabel.textContent = "Ordering Currently Closed";

    if (status.reason === "schedule_conflict") {
      statusDetail.textContent =
        "Service timings are being updated. Ordering is temporarily unavailable.";
    } else if (status.reason === "not_configured") {
      statusDetail.textContent = "Service timings will be updated here soon.";
    } else if (status.nextWindow) {
      statusDetail.textContent =
        "Next service: " +
        status.nextWindow.label +
        " (" +
        Store.formatTime12h(status.nextWindow.openTime) +
        " – " +
        Store.formatTime12h(status.nextWindow.closeTime) +
        " IST).";
    } else if (status.reason === "manually_closed") {
      statusDetail.textContent =
        "Temporarily closed. Ordering is currently paused.";
    } else {
      statusDetail.textContent =
        "Orders are accepted only during active Lunch or Dinner hours (IST).";
    }
  }

  function showMenuFeedback(message, includeCartLink) {
    if (!orderFeedback) return;
    orderFeedback.textContent = "";
    const msgSpan = document.createElement("span");
    msgSpan.textContent = message;
    orderFeedback.appendChild(msgSpan);

    if (includeCartLink) {
      const link = document.createElement("a");
      link.href = "#order-flow";
      link.className = "inline-action-link";
      link.textContent = "View Cart";
      link.addEventListener("click", function () {
        if (currentStep !== "cart") {
          currentStep = "cart";
          renderAll();
        }
      });
      orderFeedback.appendChild(link);
    }

    orderFeedback.hidden = false;
  }

  function showStaleRefreshWarning() {
    if (!orderFeedback) return;
    orderFeedback.textContent = "";
    orderFeedback.setAttribute("role", "alert");

    const msgSpan = document.createElement("span");
    msgSpan.textContent = refreshWarning + " ";
    orderFeedback.appendChild(msgSpan);

    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.id = "btn-retry-menu-refresh";
    retryBtn.className = "btn btn-secondary btn-sm";
    retryBtn.textContent = isFetchingMenu ? "Retrying…" : "Retry";
    retryBtn.disabled = isFetchingMenu;
    retryBtn.addEventListener("click", function () {
      fetchLiveMenu({ isBackground: true, isManualRetry: true });
    });
    orderFeedback.appendChild(retryBtn);

    orderFeedback.hidden = false;
  }

  function clearStaleRefreshWarningIfShown() {
    if (!orderFeedback) return;
    orderFeedback.setAttribute("role", "status");
    if (orderFeedback.querySelector("#btn-retry-menu-refresh")) {
      orderFeedback.hidden = true;
      orderFeedback.textContent = "";
    }
  }

  function syncStaleOrderControls(summary) {
    const isStale = Boolean(refreshWarning);
    const canProceed = summary ? Boolean(summary.canCheckout) : false;
    const checkoutBtn = document.getElementById("btn-proceed-checkout");
    if (checkoutBtn) {
      checkoutBtn.disabled = isStale || (summary ? !canProceed : checkoutBtn.disabled);
    }
    const confirmBtn = document.getElementById("btn-confirm-order");
    if (confirmBtn) {
      confirmBtn.disabled =
        isSubmittingOrder ||
        isStale ||
        pendingState.status === "corrupted" ||
        !turnstileToken ||
        Boolean(turnstileError) ||
        (summary ? !canProceed : confirmBtn.disabled);
      confirmBtn.textContent = isSubmittingOrder
        ? "Submitting Order…"
        : "Confirm Order";
    }
  }

  function updateCartBadges(summary) {
    if (headerCartCount) {
      if (summary.itemCount > 0) {
        headerCartCount.textContent = String(summary.itemCount);
        headerCartCount.hidden = false;
      } else {
        headerCartCount.textContent = "0";
        headerCartCount.hidden = true;
      }
    }

    if (menuCartBar && menuCartBarInfo) {
      if (summary.itemCount > 0 && currentStep !== "confirmation") {
        const noun = summary.itemCount === 1 ? "item" : "items";
        menuCartBarInfo.textContent =
          summary.itemCount +
          " " +
          noun +
          " in cart · " +
          formatMoney(summary.total);
        menuCartBar.hidden = false;
      } else {
        menuCartBar.hidden = true;
      }
    }
  }

  function buildQtyStepper(labelPrefix, value, onChange, disabled) {
    const wrap = document.createElement("div");
    wrap.className = "qty-stepper";

    const decBtn = document.createElement("button");
    decBtn.type = "button";
    decBtn.className = "qty-btn";
    decBtn.textContent = "−";
    decBtn.setAttribute("aria-label", "Decrease quantity for " + labelPrefix);
    decBtn.disabled = disabled || value <= Cart.MIN_QTY;

    const valSpan = document.createElement("span");
    valSpan.className = "qty-value";
    valSpan.setAttribute("aria-live", "polite");
    valSpan.textContent = String(value);

    const incBtn = document.createElement("button");
    incBtn.type = "button";
    incBtn.className = "qty-btn";
    incBtn.textContent = "+";
    incBtn.setAttribute("aria-label", "Increase quantity for " + labelPrefix);
    incBtn.disabled = disabled || value >= Cart.MAX_QTY;

    decBtn.addEventListener("click", function () {
      if (value > Cart.MIN_QTY) onChange(value - 1);
    });
    incBtn.addEventListener("click", function () {
      if (value < Cart.MAX_QTY) onChange(value + 1);
    });

    wrap.append(decBtn, valSpan, incBtn);
    return wrap;
  }

  function buildThaliCard(thali, status) {
    const serviceAvailability = Store.getThaliAvailability(
      thali,
      status.activeService
    );
    const isSoldOut = serviceAvailability === "sold_out";
    const addCheck = Cart
      ? Cart.canAddThali(thali, status, Store)
      : { ok: false, reason: "Cart unavailable." };

    if (!cardQuantities[thali.id]) {
      cardQuantities[thali.id] = 1;
    }

    const card = document.createElement("article");
    card.className = "thali-card";
    if (isSoldOut) {
      card.classList.add("is-sold-out");
    }
    card.setAttribute("data-category", thali.category);

    // Media frame
    const frame = document.createElement("div");
    frame.className = "photo-frame photo-frame-thali";

    if (thali.imageSrc) {
      const img = document.createElement("img");
      img.src = thali.imageSrc;
      img.alt = "Representative photograph of " + thali.name;
      img.loading = "lazy";
      frame.appendChild(img);
    } else {
      frame.setAttribute("role", "img");
      frame.setAttribute(
        "aria-label",
        "Representative photo placeholder for " + thali.name
      );

      const placeholder = document.createElement("div");
      placeholder.className = "photo-placeholder photo-placeholder-compact";

      const label = document.createElement("p");
      label.className = "placeholder-label";
      label.textContent = "Representative photo";

      const titleSm = document.createElement("p");
      titleSm.className = "placeholder-title-sm";
      titleSm.textContent = thali.name;

      const meta = document.createElement("p");
      meta.className = "placeholder-meta";
      const code = document.createElement("code");
      code.textContent = thali.imagePlaceholderPath;
      meta.appendChild(code);

      placeholder.append(label, titleSm, meta);
      frame.appendChild(placeholder);
    }

    // Body
    const body = document.createElement("div");
    body.className = "thali-body";

    const header = document.createElement("div");
    header.className = "thali-header";

    const title = document.createElement("h3");
    title.className = "thali-title";

    const dot = document.createElement("span");
    dot.className = "cat-dot cat-dot-" + thali.category;
    dot.setAttribute("aria-hidden", "true");

    const nameSpan = document.createElement("span");
    nameSpan.textContent = thali.name;

    title.append(dot, nameSpan);

    const availability = document.createElement("span");
    if (!status.isOpen) {
      availability.className = "availability-pill";
      availability.textContent = "Closed";
    } else if (isSoldOut) {
      availability.className = "availability-pill is-unavailable";
      availability.textContent = "Sold Out";
    } else {
      availability.className = "availability-pill is-available";
      availability.textContent = "Available";
    }

    header.append(title, availability);
    body.appendChild(header);

    if (thali.description) {
      const desc = document.createElement("p");
      desc.className = "thali-desc";
      desc.textContent = thali.description;
      body.appendChild(desc);
    }

    const contentInfo = Store.getThaliDisplayContents(
      thali,
      status.activeService
    );

    if (contentInfo.mode === "lunch" || contentInfo.mode === "dinner") {
      const tag = document.createElement("p");
      tag.className = "thali-service-tag";
      tag.textContent =
        contentInfo.mode === "lunch" ? "Lunch contents" : "Dinner contents";
      body.appendChild(tag);
    }

    if (contentInfo.items.length > 0) {
      const list = document.createElement("ul");
      list.className = "thali-contents";
      contentInfo.items.forEach(function (itemText) {
        const li = document.createElement("li");
        li.textContent = itemText;
        list.appendChild(li);
      });
      body.appendChild(list);
    } else if (contentInfo.mode === "service_specific_closed") {
      const emptyNote = document.createElement("p");
      emptyNote.className = "thali-desc";
      emptyNote.textContent =
        "Contents change between Lunch and Dinner and are displayed when ordering is open.";
      body.appendChild(emptyNote);
    } else {
      const emptyNote = document.createElement("p");
      emptyNote.className = "thali-desc";
      emptyNote.textContent = "Menu items will be updated by the kitchen.";
      body.appendChild(emptyNote);
    }

    // Footer: single shared price + qty selector / Add to Cart
    const footer = document.createElement("div");
    footer.className = "thali-footer";

    const price = document.createElement("span");
    const formattedPrice = Store.formatPriceINR(thali.price);
    if (formattedPrice) {
      price.className = "thali-price";
      price.textContent = formattedPrice;
    } else {
      price.className = "thali-price is-unset";
      price.textContent = "Price to be updated";
    }

    footer.appendChild(price);

    const isMenuStale = Boolean(refreshWarning);
    if (!addCheck.ok || isMenuStale) {
      const disabledBtn = document.createElement("button");
      disabledBtn.type = "button";
      disabledBtn.className = "btn-order";
      disabledBtn.disabled = true;
      if (isMenuStale && addCheck.ok) {
        disabledBtn.textContent = "Menu Unverified";
      } else if (!status.isOpen) {
        disabledBtn.textContent = "Ordering Closed";
      } else if (isSoldOut) {
        disabledBtn.textContent = "Sold Out";
      } else {
        disabledBtn.textContent = "Price Not Set";
      }
      footer.appendChild(disabledBtn);
    } else {
      const addRow = document.createElement("div");
      addRow.className = "thali-add-row";

      const stepper = buildQtyStepper(
        thali.name,
        cardQuantities[thali.id],
        function (nextQty) {
          cardQuantities[thali.id] = Cart.clampQuantity(nextQty);
          renderAll();
        },
        false
      );

      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "btn-order";
      addBtn.textContent = "Add to Cart";
      addBtn.addEventListener("click", async function () {
        if (menuLoadStatus !== "ready" || !liveState || Boolean(refreshWarning)) {
          if (refreshWarning) {
            showStaleRefreshWarning();
          } else {
            showMenuFeedback("Live menu is not available right now. Please try again.", false);
          }
          return;
        }
        const latestStatus = Store.getServiceStatus(
          liveState.schedule,
          new Date()
        );
        const latestThali = liveState.thalis.find(function (t) {
          return t.id === thali.id;
        });
        const qtyToAdd = cardQuantities[thali.id] || 1;
        addBtn.disabled = true;
        let result;
        try {
          result = await Cart.addItemLocked(
            latestThali,
            qtyToAdd,
            latestStatus,
            Store
          );
        } catch (_err) {
          result = {
            ok: false,
            error:
              "Could not safely update your cart right now. Your existing cart was preserved — please try again.",
          };
        } finally {
          addBtn.disabled = false;
        }
        if (!result || !result.ok) {
          if (result && result.cart) {
            cartState = result.cart;
          }
          showMenuFeedback(
            (result && result.error) ||
              "Could not safely update your cart right now. Your existing cart was preserved — please try again.",
            false
          );
          renderAll();
          return;
        }
        cartMutationError = "";
        cartState = result.cart;
        cardQuantities[thali.id] = 1;
        if (currentStep === "confirmation") {
          currentStep = "cart";
          confirmedOrder = null;
        }
        const resetNote = result.serviceReset
          ? " (Previous service items were cleared.)"
          : "";
        showMenuFeedback(
          "Added " + qtyToAdd + " × " + latestThali.name + " to your cart." + resetNote,
          true
        );
        renderAll();
      });

      addRow.append(stepper, addBtn);
      footer.appendChild(addRow);
    }

    body.appendChild(footer);
    card.append(frame, body);

    return card;
  }

  function updateStepIndicator() {
    if (!orderStepsEl) return;
    const order = ["cart", "checkout", "summary", "confirmation"];
    const activeIdx = order.indexOf(currentStep);
    Array.from(orderStepsEl.querySelectorAll(".order-step-item")).forEach(
      function (li) {
        const step = li.getAttribute("data-step");
        const idx = order.indexOf(step);
        li.classList.toggle("is-active", step === currentStep);
        li.classList.toggle("is-done", idx < activeIdx);
        if (step === currentStep) {
          li.setAttribute("aria-current", "step");
        } else {
          li.removeAttribute("aria-current");
        }
      }
    );
  }

  function buildTotalsPanel(summary, titleText) {
    const panel = document.createElement("aside");
    panel.className = "order-panel";

    const heading = document.createElement("h3");
    heading.className = "order-panel-title";
    heading.textContent = titleText;
    panel.appendChild(heading);

    const list = document.createElement("div");
    list.className = "totals-list";

    const subRow = document.createElement("div");
    subRow.className = "totals-row";
    const subL = document.createElement("span");
    subL.textContent = "Subtotal (" + summary.itemCount + (summary.itemCount === 1 ? " item)" : " items)");
    const subV = document.createElement("span");
    subV.textContent = formatMoney(summary.subtotal);
    subRow.append(subL, subV);

    const delRow = document.createElement("div");
    delRow.className = "totals-row";
    const delL = document.createElement("span");
    delL.textContent = "Delivery Charges";
    const delV = document.createElement("span");
    delV.className = "totals-free";
    delV.textContent = "Free (" + formatMoney(summary.deliveryCharge) + ")";
    delRow.append(delL, delV);

    const grandRow = document.createElement("div");
    grandRow.className = "totals-row is-grand";
    const grandL = document.createElement("span");
    grandL.textContent = "Final Total";
    const grandV = document.createElement("span");
    grandV.textContent = formatMoney(summary.total);
    grandRow.append(grandL, grandV);

    list.append(subRow, delRow, grandRow);
    panel.appendChild(list);

    return panel;
  }

  function renderCartView(summary, status) {
    if (summary.lines.length === 0) {
      const panel = document.createElement("div");
      panel.className = "order-panel cart-empty";

      if (shouldShowPendingRecoveryNotice()) {
        panel.appendChild(buildPendingRecoveryNotice());
      }

      const title = document.createElement("h3");
      title.className = "cart-empty-title";
      title.textContent = "Your cart is empty";

      const desc = document.createElement("p");
      desc.textContent = status.isOpen
        ? "Select quantities from the Daily Thali Menu above to start your " +
          status.activeLabel +
          " order."
        : "Ordering is currently closed. Once a service window is open, you can add available thalis here.";

      const backLink = document.createElement("a");
      backLink.href = "#menu";
      backLink.className = "btn btn-secondary";
      backLink.textContent = "Browse Menu";

      panel.append(title, desc, backLink);
      orderFlowBody.appendChild(panel);
      return;
    }

    const layout = document.createElement("div");
    layout.className = "order-layout";

    const itemsPanel = document.createElement("div");
    itemsPanel.className = "order-panel";

    if (shouldShowPendingRecoveryNotice()) {
      itemsPanel.appendChild(buildPendingRecoveryNotice());
    }

    if (cartMutationError) {
      const mutErr = document.createElement("div");
      mutErr.className = "order-alert";
      mutErr.setAttribute("role", "alert");
      mutErr.textContent = cartMutationError;
      itemsPanel.appendChild(mutErr);
    }

    const heading = document.createElement("h3");
    heading.className = "order-panel-title";
    heading.textContent =
      "Cart Items" +
      (summary.service
        ? " — " + (summary.service === "lunch" ? "Lunch" : "Dinner")
        : "");
    itemsPanel.appendChild(heading);

    const list = document.createElement("div");
    list.className = "cart-list";

    summary.lines.forEach(function (line) {
      const row = document.createElement("div");
      row.className = "cart-item";
      if (line.issue) row.classList.add("has-issue");

      const info = document.createElement("div");
      info.className = "cart-item-info";

      const name = document.createElement("span");
      name.className = "cart-item-name";
      const dot = document.createElement("span");
      dot.className = "cat-dot cat-dot-" + line.category;
      dot.setAttribute("aria-hidden", "true");
      const nameText = document.createElement("span");
      nameText.textContent = line.name;
      name.append(dot, nameText);

      const unit = document.createElement("span");
      unit.className = "cart-item-unit";
      unit.textContent = line.hasPrice
        ? formatMoney(line.unitPrice) + " each"
        : "Price not set";

      info.append(name, unit);

      if (line.issue) {
        const issueEl = document.createElement("span");
        issueEl.className = "cart-item-issue";
        issueEl.textContent = line.issue;
        info.appendChild(issueEl);
      }

      const controls = document.createElement("div");
      controls.className = "cart-item-controls";
      controls.appendChild(
        buildQtyStepper(
          line.name,
          line.quantity,
          async function (nextQty) {
            let result;
            try {
              result = await Cart.updateItemQuantityLocked(
                line.thaliId,
                nextQty
              );
            } catch (_err) {
              result = {
                ok: false,
                error:
                  "Could not safely update your cart right now. Your existing cart was preserved — please try again.",
              };
            }
            if (!result || !result.ok) {
              if (result && result.cart) {
                cartState = result.cart;
              }
              cartMutationError =
                (result && result.error) ||
                "Could not safely update your cart right now. Your existing cart was preserved — please try again.";
              renderAll();
              return;
            }
            cartMutationError = "";
            cartState = result.cart;
            renderAll();
          },
          Boolean(line.issue) || !status.isOpen
        )
      );

      const totalCol = document.createElement("div");
      totalCol.className = "cart-item-total-col";

      const lineTotal = document.createElement("span");
      lineTotal.className = "cart-item-total";
      lineTotal.textContent = formatMoney(line.lineTotal);

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "btn-remove-cart";
      removeBtn.textContent = "Remove";
      removeBtn.setAttribute("aria-label", "Remove " + line.name + " from cart");
      removeBtn.addEventListener("click", async function () {
        removeBtn.disabled = true;
        let result;
        try {
          result = await Cart.removeItemLocked(line.thaliId);
        } catch (_err) {
          result = {
            ok: false,
            error:
              "Could not safely remove the item right now. Your existing cart was preserved — please try again.",
          };
        } finally {
          removeBtn.disabled = false;
        }
        if (!result || !result.ok) {
          if (result && result.cart) {
            cartState = result.cart;
          }
          cartMutationError =
            (result && result.error) ||
            "Could not safely remove the item right now. Your existing cart was preserved — please try again.";
          renderAll();
          return;
        }
        cartMutationError = "";
        cartState = result.cart;
        renderAll();
      });

      totalCol.append(lineTotal, removeBtn);
      row.append(info, controls, totalCol);
      list.appendChild(row);
    });

    itemsPanel.appendChild(list);

    const totalsPanel = buildTotalsPanel(summary, "Price Summary");

    const isMenuStale = Boolean(refreshWarning);
    if (summary.blockingIssues.length > 0 || isMenuStale) {
      const alertBox = document.createElement("div");
      alertBox.className = "order-alert";
      alertBox.setAttribute("role", "alert");
      const strong = document.createElement("strong");
      strong.textContent = "Cannot proceed to checkout:";
      const ul = document.createElement("ul");
      if (isMenuStale) {
        const li = document.createElement("li");
        li.textContent =
          "Latest menu could not be verified from Supabase. Please retry refresh before checking out.";
        ul.appendChild(li);
      }
      summary.blockingIssues.forEach(function (issue) {
        const li = document.createElement("li");
        li.textContent = issue;
        ul.appendChild(li);
      });
      alertBox.append(strong, ul);
      totalsPanel.appendChild(alertBox);
    }

    const actions = document.createElement("div");
    actions.className = "order-panel-actions";

    const checkoutBtn = document.createElement("button");
    checkoutBtn.type = "button";
    checkoutBtn.id = "btn-proceed-checkout";
    checkoutBtn.className = "btn btn-primary";
    checkoutBtn.textContent = "Proceed to Checkout";
    checkoutBtn.disabled = !summary.canCheckout || isMenuStale;
    checkoutBtn.addEventListener("click", function () {
      if (!summary.canCheckout || Boolean(refreshWarning)) return;
      checkoutErrors = {};
      currentStep = "checkout";
      renderAll();
      scrollToOrderFlow();
    });

    const addMore = document.createElement("a");
    addMore.href = "#menu";
    addMore.className = "btn btn-secondary";
    addMore.textContent = "Add More Items";

    actions.append(checkoutBtn, addMore);
    totalsPanel.appendChild(actions);

    layout.append(itemsPanel, totalsPanel);
    orderFlowBody.appendChild(layout);
  }

  function renderCheckoutView(summary, status) {
    if (!summary.canCheckout) {
      currentStep = "cart";
      renderCartView(summary, status);
      return;
    }

    const layout = document.createElement("div");
    layout.className = "order-layout";

    const formPanel = document.createElement("div");
    formPanel.className = "order-panel";

    if (shouldShowPendingRecoveryNotice()) {
      formPanel.appendChild(buildPendingRecoveryNotice());
    }

    const heading = document.createElement("h3");
    heading.className = "order-panel-title";
    heading.textContent = "Customer Details";
    formPanel.appendChild(heading);

    const form = document.createElement("form");
    form.className = "checkout-form";
    form.noValidate = true;

    function addFieldError(container, fieldId, msg) {
      if (!msg) return;
      const err = document.createElement("span");
      err.className = "form-error";
      err.id = fieldId + "-error";
      err.setAttribute("role", "alert");
      err.textContent = msg;
      container.appendChild(err);
    }

    // Name
    const nameField = document.createElement("div");
    nameField.className = "form-field";
    const nameLabel = document.createElement("label");
    nameLabel.className = "form-label";
    nameLabel.setAttribute("for", "co-name");
    nameLabel.innerHTML = 'Full Name <span class="form-req" aria-hidden="true">*</span>';
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.id = "co-name";
    nameInput.className = "form-input";
    nameInput.required = true;
    nameInput.autocomplete = "name";
    nameInput.placeholder = "Your full name";
    nameInput.value = checkoutDraft.name;
    if (checkoutErrors.name) {
      nameInput.setAttribute("aria-invalid", "true");
      nameInput.setAttribute("aria-describedby", "co-name-error");
    }
    nameInput.addEventListener("input", function () {
      checkoutDraft.name = nameInput.value;
    });
    nameField.append(nameLabel, nameInput);
    addFieldError(nameField, "co-name", checkoutErrors.name);
    form.appendChild(nameField);

    // Mobile
    const mobileField = document.createElement("div");
    mobileField.className = "form-field";
    const mobileLabel = document.createElement("label");
    mobileLabel.className = "form-label";
    mobileLabel.setAttribute("for", "co-mobile");
    mobileLabel.innerHTML =
      'Mobile Number <span class="form-req" aria-hidden="true">*</span>';
    const mobileInput = document.createElement("input");
    mobileInput.type = "tel";
    mobileInput.inputMode = "numeric";
    mobileInput.id = "co-mobile";
    mobileInput.className = "form-input";
    mobileInput.required = true;
    mobileInput.autocomplete = "tel";
    mobileInput.placeholder = "10-digit Indian mobile number (e.g. 9876543210)";
    mobileInput.value = checkoutDraft.mobile;
    const mobileHint = document.createElement("span");
    mobileHint.className = "form-hint";
    mobileHint.textContent = "Accepts 10 digits starting with 6–9 (optional +91).";
    if (checkoutErrors.mobile) {
      mobileInput.setAttribute("aria-invalid", "true");
      mobileInput.setAttribute("aria-describedby", "co-mobile-error");
    }
    mobileInput.addEventListener("input", function () {
      checkoutDraft.mobile = mobileInput.value;
    });
    mobileField.append(mobileLabel, mobileInput, mobileHint);
    addFieldError(mobileField, "co-mobile", checkoutErrors.mobile);
    form.appendChild(mobileField);

    // Order type: Delivery or Pickup
    const typeFieldset = document.createElement("fieldset");
    typeFieldset.className = "radio-fieldset";
    const typeLegend = document.createElement("legend");
    typeLegend.className = "form-label";
    typeLegend.innerHTML =
      'Order Type <span class="form-req" aria-hidden="true">*</span>';
    typeFieldset.appendChild(typeLegend);

    const typeGrid = document.createElement("div");
    typeGrid.className = "radio-grid";

    [
      {
        value: "delivery",
        title: "Delivery",
        sub: "Free delivery (₹0) — address required",
      },
      {
        value: "pickup",
        title: "Pickup",
        sub: "Collect from kitchen — no address required",
      },
    ].forEach(function (opt) {
      const label = document.createElement("label");
      label.className = "radio-card";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "orderType";
      radio.value = opt.value;
      radio.checked = checkoutDraft.orderType === opt.value;
      radio.addEventListener("change", function () {
        checkoutDraft.orderType = opt.value;
        if (opt.value === "pickup") {
          delete checkoutErrors.address;
        }
        renderAll();
      });
      const textWrap = document.createElement("span");
      const t = document.createElement("span");
      t.className = "radio-card-title";
      t.textContent = opt.title;
      const s = document.createElement("span");
      s.className = "radio-card-sub";
      s.textContent = opt.sub;
      textWrap.append(t, s);
      label.append(radio, textWrap);
      typeGrid.appendChild(label);
    });
    typeFieldset.appendChild(typeGrid);
    addFieldError(typeFieldset, "co-type", checkoutErrors.orderType);
    form.appendChild(typeFieldset);

    // Address (required only for Delivery)
    const addrField = document.createElement("div");
    addrField.className = "form-field";
    const addrLabel = document.createElement("label");
    addrLabel.className = "form-label";
    addrLabel.setAttribute("for", "co-address");
    if (checkoutDraft.orderType === "delivery") {
      addrLabel.innerHTML =
        'Full Delivery Address <span class="form-req" aria-hidden="true">*</span>';
    } else {
      addrLabel.innerHTML =
        'Delivery Address <span class="form-opt">(not required for Pickup)</span>';
    }
    const addrInput = document.createElement("textarea");
    addrInput.id = "co-address";
    addrInput.className = "form-textarea";
    addrInput.autocomplete = "street-address";
    addrInput.placeholder =
      checkoutDraft.orderType === "delivery"
        ? "Flat/House no., building, street, area, landmark"
        : "Optional — not needed for Pickup";
    addrInput.required = checkoutDraft.orderType === "delivery";
    addrInput.value = checkoutDraft.address;
    if (checkoutErrors.address) {
      addrInput.setAttribute("aria-invalid", "true");
      addrInput.setAttribute("aria-describedby", "co-address-error");
    }
    addrInput.addEventListener("input", function () {
      checkoutDraft.address = addrInput.value;
    });
    addrField.append(addrLabel, addrInput);
    addFieldError(addrField, "co-address", checkoutErrors.address);
    form.appendChild(addrField);

    // Special instructions (optional)
    const instField = document.createElement("div");
    instField.className = "form-field";
    const instLabel = document.createElement("label");
    instLabel.className = "form-label";
    instLabel.setAttribute("for", "co-instructions");
    instLabel.innerHTML =
      'Special Instructions <span class="form-opt">(optional)</span>';
    const instInput = document.createElement("textarea");
    instInput.id = "co-instructions";
    instInput.className = "form-textarea";
    instInput.placeholder = "Any spice preference, cutlery request, or note...";
    instInput.value = checkoutDraft.instructions;
    instInput.addEventListener("input", function () {
      checkoutDraft.instructions = instInput.value;
    });
    if (checkoutErrors.instructions) {
      instInput.setAttribute("aria-invalid", "true");
      instInput.setAttribute("aria-describedby", "co-instructions-error");
    }
    instField.append(instLabel, instInput);
    addFieldError(instField, "co-instructions", checkoutErrors.instructions);
    form.appendChild(instField);

    // Payment preference (UPI or Cash on Delivery — no real payment!)
    const payFieldset = document.createElement("fieldset");
    payFieldset.className = "radio-fieldset";
    const payLegend = document.createElement("legend");
    payLegend.className = "form-label";
    payLegend.innerHTML =
      'Payment Preference <span class="form-req" aria-hidden="true">*</span>';
    payFieldset.appendChild(payLegend);

    const payGrid = document.createElement("div");
    payGrid.className = "radio-grid";

    [
      {
        value: "upi",
        title: "UPI",
        sub: "Preference only — no payment processed here",
      },
      {
        value: "cod",
        title: "Cash on Delivery",
        sub: "Pay in cash on delivery or pickup",
      },
    ].forEach(function (opt) {
      const label = document.createElement("label");
      label.className = "radio-card";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "paymentPreference";
      radio.value = opt.value;
      radio.checked = checkoutDraft.paymentPreference === opt.value;
      radio.addEventListener("change", function () {
        checkoutDraft.paymentPreference = opt.value;
      });
      const textWrap = document.createElement("span");
      const t = document.createElement("span");
      t.className = "radio-card-title";
      t.textContent = opt.title;
      const s = document.createElement("span");
      s.className = "radio-card-sub";
      s.textContent = opt.sub;
      textWrap.append(t, s);
      label.append(radio, textWrap);
      payGrid.appendChild(label);
    });
    payFieldset.appendChild(payGrid);
    addFieldError(payFieldset, "co-payment", checkoutErrors.paymentPreference);
    form.appendChild(payFieldset);

    const actions = document.createElement("div");
    actions.className = "order-panel-actions is-row";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "btn btn-secondary";
    backBtn.textContent = "Back to Cart";
    backBtn.addEventListener("click", function () {
      checkoutErrors = {};
      currentStep = "cart";
      renderAll();
      scrollToOrderFlow();
    });

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "btn btn-primary";
    submitBtn.textContent = "Review Order Summary";

    actions.append(backBtn, submitBtn);
    form.appendChild(actions);

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      const validation = Cart.validateCheckoutForm(checkoutDraft);
      if (!validation.valid) {
        checkoutErrors = validation.errors;
        renderAll();
        const firstInvalid = orderFlowBody.querySelector(
          '[aria-invalid="true"]'
        );
        if (firstInvalid) firstInvalid.focus();
        return;
      }
      checkoutErrors = {};
      checkoutDraft = validation.cleaned;
      currentStep = "summary";
      renderAll();
      scrollToOrderFlow();
    });

    formPanel.appendChild(form);

    const totalsPanel = buildTotalsPanel(summary, "Price Summary");
    const miniNote = document.createElement("div");
    miniNote.className = "demo-notice";
    miniNote.textContent =
      "No online payment gateway is connected. UPI and Cash on Delivery are recorded as payment preferences only.";
    totalsPanel.appendChild(miniNote);

    const privacyNote = document.createElement("p");
    privacyNote.className = "field-hint";
    privacyNote.id = "checkout-privacy-notice";
    privacyNote.textContent =
      "Your name, mobile number, and delivery address (when choosing Delivery) are collected only to prepare and fulfill your order and contact you about it.";
    totalsPanel.appendChild(privacyNote);

    layout.append(formPanel, totalsPanel);
    orderFlowBody.appendChild(layout);
  }

  function buildSummaryTable(lines) {
    const table = document.createElement("table");
    table.className = "summary-table";
    const thead = document.createElement("thead");
    const hrow = document.createElement("tr");
    ["Thali", "Qty", "Price", "Total"].forEach(function (label, idx) {
      const th = document.createElement("th");
      th.textContent = label;
      if (idx > 0) th.className = "col-num";
      hrow.appendChild(th);
    });
    thead.appendChild(hrow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    lines.forEach(function (line) {
      const tr = document.createElement("tr");
      const tdName = document.createElement("td");
      tdName.textContent = line.name;
      const tdQty = document.createElement("td");
      tdQty.className = "col-num";
      tdQty.textContent = String(line.quantity);
      const tdUnit = document.createElement("td");
      tdUnit.className = "col-num";
      tdUnit.textContent = formatMoney(line.unitPrice);
      const tdTot = document.createElement("td");
      tdTot.className = "col-num";
      tdTot.textContent = formatMoney(line.lineTotal);
      tr.append(tdName, tdQty, tdUnit, tdTot);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    return table;
  }

  function buildCustomerDetailsList(details) {
    const dl = document.createElement("dl");
    dl.className = "summary-dl";

    function addItem(dtText, ddText, wide) {
      const wrap = document.createElement("div");
      wrap.className = "summary-dl-item" + (wide ? " is-wide" : "");
      const dt = document.createElement("dt");
      dt.textContent = dtText;
      const dd = document.createElement("dd");
      dd.textContent = ddText;
      wrap.append(dt, dd);
      dl.appendChild(wrap);
    }

    addItem("Customer Name", details.name, false);
    addItem("Mobile Number", details.mobile, false);
    addItem(
      "Order Type",
      details.orderType === "pickup" ? "Pickup" : "Delivery (Free)",
      false
    );
    addItem(
      "Payment Preference",
      details.paymentPreference === "upi"
        ? "UPI (preference only)"
        : "Cash on Delivery",
      false
    );

    if (details.orderType === "delivery") {
      addItem("Delivery Address", details.address, true);
    }
    if (details.instructions) {
      addItem("Special Instructions", details.instructions, true);
    }

    return dl;
  }

  function clearTurnstileLoadTimer() {
    if (turnstileLoadTimer !== null) {
      window.clearTimeout(turnstileLoadTimer);
      turnstileLoadTimer = null;
    }
  }

  function removeTurnstileWidget() {
    clearTurnstileLoadTimer();
    if (
      turnstileWidgetId !== null &&
      window.turnstile &&
      typeof window.turnstile.remove === "function"
    ) {
      try {
        window.turnstile.remove(turnstileWidgetId);
      } catch (_err) {
        // Ignore teardown errors
      }
    }
    turnstileWidgetId = null;
    turnstileToken = "";
    turnstileError = "";
  }

  function resetTurnstileToken() {
    turnstileToken = "";
    if (
      turnstileWidgetId !== null &&
      window.turnstile &&
      typeof window.turnstile.reset === "function"
    ) {
      try {
        window.turnstile.reset(turnstileWidgetId);
      } catch (_err) {
        // Ignore reset error; token stays cleared
      }
    }
  }

  function syncConfirmButtonState() {
    const btn = document.getElementById("btn-confirm-order");
    if (!btn) return;
    btn.disabled =
      isSubmittingOrder ||
      Boolean(refreshWarning) ||
      pendingState.status === "corrupted" ||
      !turnstileToken ||
      Boolean(turnstileError);
  }

  function mountTurnstileWidget(container, statusEl) {
    removeTurnstileWidget();
    const siteKey =
      OrderApi && typeof OrderApi.getTurnstileSiteKey === "function"
        ? OrderApi.getTurnstileSiteKey()
        : "";
    if (!siteKey) {
      turnstileError =
        "Security verification is not configured for this site yet.";
      if (statusEl) {
        statusEl.textContent = turnstileError;
        statusEl.classList.add("is-error");
      }
      syncConfirmButtonState();
      return;
    }

    function attemptRender(attemptsLeft) {
      if (currentStep !== "summary") return;
      if (window.turnstile && typeof window.turnstile.render === "function") {
        try {
          turnstileWidgetId = window.turnstile.render(container, {
            sitekey: siteKey,
            action: "place_order",
            theme: "light",
            callback: function (token) {
              turnstileToken = typeof token === "string" ? token.trim() : "";
              turnstileError = "";
              if (statusEl) {
                statusEl.textContent = "Security check complete.";
                statusEl.classList.remove("is-error");
              }
              syncConfirmButtonState();
            },
            "expired-callback": function () {
              turnstileToken = "";
              turnstileError = "";
              if (statusEl) {
                statusEl.textContent =
                  "Security check expired. Please verify again before ordering.";
                statusEl.classList.add("is-error");
              }
              syncConfirmButtonState();
            },
            "error-callback": function () {
              turnstileToken = "";
              turnstileError =
                "Security verification failed to load. Please retry or disable content blockers.";
              if (statusEl) {
                statusEl.textContent = turnstileError;
                statusEl.classList.add("is-error");
              }
              syncConfirmButtonState();
            },
          });
          if (statusEl) {
            statusEl.textContent = "Please complete the security check above.";
            statusEl.classList.remove("is-error");
          }
          syncConfirmButtonState();
        } catch (_err) {
          turnstileToken = "";
          turnstileError =
            "Could not display security verification. Please reload the page.";
          if (statusEl) {
            statusEl.textContent = turnstileError;
            statusEl.classList.add("is-error");
          }
          syncConfirmButtonState();
        }
        return;
      }

      if (attemptsLeft <= 0) {
        turnstileToken = "";
        turnstileError =
          "Security verification could not load. Please disable content blockers and reload to place your order.";
        if (statusEl) {
          statusEl.textContent = turnstileError;
          statusEl.classList.add("is-error");
        }
        syncConfirmButtonState();
        return;
      }

      turnstileLoadTimer = window.setTimeout(function () {
        turnstileLoadTimer = null;
        attemptRender(attemptsLeft - 1);
      }, 250);
    }

    if (statusEl) {
      statusEl.textContent = "Loading security verification…";
      statusEl.classList.remove("is-error");
    }
    attemptRender(20);
  }

  function renderSummaryView(summary, status) {
    if (!summary.canCheckout) {
      currentStep = "cart";
      renderCartView(summary, status);
      return;
    }

    const layout = document.createElement("div");
    layout.className = "order-layout";

    const reviewPanel = document.createElement("div");
    reviewPanel.className = "order-panel";

    if (shouldShowPendingRecoveryNotice()) {
      reviewPanel.appendChild(buildPendingRecoveryNotice());
    }

    const heading = document.createElement("h3");
    heading.className = "order-panel-title";
    heading.textContent =
      "Order Summary — " + status.activeLabel + " Service";
    reviewPanel.appendChild(heading);

    reviewPanel.appendChild(buildSummaryTable(summary.lines));
    reviewPanel.appendChild(buildCustomerDetailsList(checkoutDraft));

    // Turnstile security verification widget (rendered explicitly on Summary step)
    const turnstileWrap = document.createElement("div");
    turnstileWrap.className = "turnstile-wrap";
    const turnstileLabel = document.createElement("span");
    turnstileLabel.className = "turnstile-label";
    turnstileLabel.textContent = "Security Verification";
    const turnstileWidgetEl = document.createElement("div");
    turnstileWidgetEl.id = "turnstile-widget";
    const turnstileStatusEl = document.createElement("p");
    turnstileStatusEl.id = "turnstile-status";
    turnstileStatusEl.className = "turnstile-status";
    turnstileStatusEl.setAttribute("role", "status");
    turnstileStatusEl.setAttribute("aria-live", "polite");
    turnstileWrap.append(turnstileLabel, turnstileWidgetEl, turnstileStatusEl);
    reviewPanel.appendChild(turnstileWrap);

    if (submitOrderError) {
      const errBox = document.createElement("div");
      errBox.className = "order-alert";
      errBox.setAttribute("role", "alert");
      const strong = document.createElement("strong");
      strong.textContent = "Could not place order: ";
      const msg = document.createElement("span");
      msg.textContent = submitOrderError;
      errBox.append(strong, msg);
      reviewPanel.appendChild(errBox);
    }

    const actions = document.createElement("div");
    actions.className = "order-panel-actions is-row";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "btn btn-secondary";
    backBtn.textContent = "Go Back & Edit";
    backBtn.disabled = isSubmittingOrder;
    backBtn.addEventListener("click", function () {
      if (isSubmittingOrder) return;
      submitOrderError = "";
      currentStep = "checkout";
      renderAll();
      scrollToOrderFlow();
    });

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.id = "btn-confirm-order";
    confirmBtn.className = "btn btn-primary";
    confirmBtn.textContent = isSubmittingOrder
      ? "Submitting Order…"
      : "Confirm Order";
    confirmBtn.disabled =
      isSubmittingOrder ||
      Boolean(refreshWarning) ||
      pendingState.status === "corrupted" ||
      !turnstileToken ||
      Boolean(turnstileError);
    confirmBtn.addEventListener("click", async function () {
      if (isSubmittingOrder) return;

      // Re-validate live state before submitting to Supabase
      if (menuLoadStatus !== "ready" || !liveState) {
        submitOrderError =
          "Live menu data is unavailable right now. Your cart is preserved — please retry loading the menu.";
        currentStep = "cart";
        renderAll();
        return;
      }
      if (refreshWarning) {
        submitOrderError =
          "Latest menu could not be verified. Please retry refreshing the menu before placing your order.";
        showStaleRefreshWarning();
        syncStaleOrderControls();
        return;
      }
      const liveStatus = Store.getServiceStatus(liveState.schedule, new Date());
      const liveSummary = Cart.computeCartSummary(
        cartState,
        liveState,
        liveStatus,
        Store
      );
      if (!liveSummary.canCheckout) {
        submitOrderError = "";
        currentStep = "cart";
        renderAll();
        return;
      }

      const validation = Cart.validateCheckoutForm(checkoutDraft);
      if (!validation.valid) {
        checkoutErrors = validation.errors;
        currentStep = "checkout";
        renderAll();
        return;
      }
      checkoutDraft = validation.cleaned;

      if (!OrderApi || typeof OrderApi.placeOrder !== "function") {
        submitOrderError =
          "Ordering service is currently unavailable. Your cart is preserved — please try again later.";
        renderAll();
        return;
      }

      const currentTurnstileToken = turnstileToken;
      if (!currentTurnstileToken || turnstileError) {
        submitOrderError =
          "Please complete the security verification before placing your order.";
        renderAll();
        return;
      }

      const submissionInput = buildOrderSubmissionInput();
      const digest = OrderApi.buildPayloadDigest(submissionInput);
      if (!digest) {
        submitOrderError =
          "Could not prepare your order details. Your cart is preserved — please review your cart and try again.";
        renderAll();
        return;
      }

      const keyResult = getOrCreateIdempotencyKey(digest);
      if (!keyResult || !keyResult.ok || !keyResult.key) {
        submitOrderError =
          (keyResult && keyResult.error) ||
          "Browser session storage is unavailable, so your order cannot be submitted safely. Your cart is preserved.";
        renderAll();
        return;
      }
      const idempotencyKey = keyResult.key;
      const submittedCartSnapshot = serializeCartSnapshot(cartState);
      cartChangedDuringSubmit = false;
      cartCleanupNotice = "";

      submitOrderError = "";
      isSubmittingOrder = true;
      confirmBtn.disabled = true;
      confirmBtn.textContent = "Submitting Order…";
      backBtn.disabled = true;

      let res;
      try {
        res = await OrderApi.placeOrder(
          submissionInput,
          idempotencyKey,
          currentTurnstileToken
        );
      } catch (_err) {
        res = {
          ok: false,
          code: "network",
          error:
            "Could not reach the server to confirm your order. Your cart is preserved — please retry without changing your order.",
        };
      } finally {
        isSubmittingOrder = false;
      }

      if (!res || !res.ok || !res.order) {
        // Turnstile tokens are single-use: always reset token on failed attempt
        // while keeping BOTH cart and idempotency key for safe retry.
        resetTurnstileToken();
        // If another tab updated the cart while submitting, preserve the newer cart.
        if (cartChangedDuringSubmit) {
          cartState = Cart.loadCart();
          cartChangedDuringSubmit = false;
        }
        // On explicit conflict (key reused for different payload), clear only the stale key.
        // On network/timeout/server/validation/bot-check/rate-limit errors, keep BOTH cart and idempotency key.
        if (res && res.code === "idempotency_conflict") {
          savePendingIdempotency(null);
        }
        submitOrderError =
          (res && res.error) ||
          "Could not complete your order right now. Your cart is preserved — please try again.";
        renderAll();
        return;
      }

      // Database commit is now confirmed. Treat as success regardless of later DOM/storage errors.
      removeTurnstileWidget();
      confirmedOrder = Object.assign({}, res.order);
      submitOrderError = "";
      currentStep = "confirmation";
      savePendingIdempotency(null);

      try {
        const clearResult = await Cart.clearCartIfMatchesLocked(
          submittedCartSnapshot
        );
        cartState = clearResult.cart;
        if (clearResult.cleared) {
          cartCleanupNotice = "";
        } else if (clearResult.reason === "no_web_locks") {
          cartCleanupNotice =
            "Your order is confirmed, but this browser cannot safely auto-clear your cart across tabs. Please review and clear your cart manually.";
        } else if (clearResult.reason === "lock_error") {
          cartCleanupNotice =
            "Your order is confirmed, but automatic cart cleanup could not acquire the cart lock. Please review and clear your cart manually.";
        } else {
          cartCleanupNotice =
            "Your newer cart changes from another tab were preserved.";
        }
      } catch (_err) {
        cartCleanupNotice =
          "Your order is confirmed, but automatic cart cleanup could not complete. Please review and clear your cart manually.";
      } finally {
        cartChangedDuringSubmit = false;
      }

      try {
        if (orderFeedback) {
          orderFeedback.hidden = true;
          orderFeedback.textContent = "";
        }
        renderAll();
      } catch (_err) {
        renderSafeFallbackConfirmation(confirmedOrder);
        return;
      }

      try {
        scrollToOrderFlow();
      } catch (_err) {
        // Scrolling failure must never affect confirmed order state
      }
    });

    actions.append(backBtn, confirmBtn);
    reviewPanel.appendChild(actions);

    const totalsPanel = buildTotalsPanel(summary, "Final Amount");
    const notice = document.createElement("div");
    notice.className = "demo-notice";
    notice.textContent =
      "Final prices and availability are verified by the server. Payment is not charged online — UPI and Cash on Delivery are preferences only.";
    totalsPanel.appendChild(notice);

    layout.append(reviewPanel, totalsPanel);
    orderFlowBody.appendChild(layout);
    mountTurnstileWidget(turnstileWidgetEl, turnstileStatusEl);
  }

  function renderConfirmationView() {
    if (!confirmedOrder) {
      currentStep = "cart";
      renderAll();
      return;
    }

    try {
      const panel = document.createElement("div");
      panel.className = "order-panel";

      const banner = document.createElement("div");
      banner.className = "confirm-banner";
      banner.setAttribute("role", "status");

      const title = document.createElement("h3");
      title.className = "confirm-banner-title";
      title.textContent = "Order Received — Awaiting Confirmation";

      const ref = document.createElement("p");
      ref.className = "confirm-ref";
      ref.textContent = confirmedOrder.orderReference;

      const note = document.createElement("p");
      note.className = "confirm-banner-text";
      note.textContent =
        "Your order has been received by Champaran Kitchen and is awaiting confirmation. Payment has NOT been completed online — " +
        (confirmedOrder.paymentPreference === "upi"
          ? "UPI is recorded as your payment preference only."
          : "you selected Cash on Delivery.") +
        (confirmedOrder.idempotentReplay
          ? " (Showing your previously confirmed order reference.)"
          : "") +
        (cartCleanupNotice ? " " + cartCleanupNotice : "");

      const meta = document.createElement("p");
      meta.className = "form-hint";
      meta.style.marginTop = "0.5rem";
      meta.textContent =
        "Service: " +
        confirmedOrder.serviceLabel +
        " · Order Type: " +
        (confirmedOrder.orderType === "pickup" ? "Pickup" : "Delivery (Free)") +
        " · Placed at " +
        formatPlacedAtIST(confirmedOrder.placedAt);

      banner.append(title, ref, note, meta);
      panel.appendChild(banner);

      panel.appendChild(buildSummaryTable(confirmedOrder.lines));

      // Privacy: do NOT display customer mobile number or delivery address unnecessarily.
      const orderInfoDl = document.createElement("dl");
      orderInfoDl.className = "summary-dl";
      [
        [
          "Order Type",
          confirmedOrder.orderType === "pickup" ? "Pickup" : "Delivery (Free)",
        ],
        [
          "Payment Preference",
          confirmedOrder.paymentPreference === "upi"
            ? "UPI (preference only)"
            : "Cash on Delivery",
        ],
        ["Order Status", confirmedOrder.orderStatus],
        ["Payment Status", confirmedOrder.paymentStatus + " (not charged online)"],
      ].forEach(function (pair) {
        const wrap = document.createElement("div");
        wrap.className = "summary-dl-item";
        const dt = document.createElement("dt");
        dt.textContent = pair[0];
        const dd = document.createElement("dd");
        dd.textContent = pair[1];
        wrap.append(dt, dd);
        orderInfoDl.appendChild(wrap);
      });
      panel.appendChild(orderInfoDl);

      const totalsWrap = document.createElement("div");
      totalsWrap.style.marginTop = "1.25rem";
      totalsWrap.appendChild(
        buildTotalsPanel(
          {
            itemCount: confirmedOrder.itemCount,
            subtotal: confirmedOrder.subtotal,
            deliveryCharge: confirmedOrder.deliveryCharge,
            total: confirmedOrder.total,
          },
          "Order Total"
        )
      );
      panel.appendChild(totalsWrap);

      const actions = document.createElement("div");
      actions.className = "order-panel-actions";
      const newBtn = document.createElement("button");
      newBtn.type = "button";
      newBtn.className = "btn btn-primary";
      newBtn.textContent = "Start New Order";
      newBtn.addEventListener("click", function () {
        confirmedOrder = null;
        cartCleanupNotice = "";
        checkoutDraft = {
          name: "",
          mobile: "",
          orderType: "delivery",
          address: "",
          instructions: "",
          paymentPreference: "cod",
        };
        checkoutErrors = {};
        currentStep = "cart";
        renderAll();
        const menuSection = document.getElementById("menu");
        if (menuSection) {
          menuSection.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      });
      actions.appendChild(newBtn);
      panel.appendChild(actions);

      orderFlowBody.appendChild(panel);
    } catch (_err) {
      renderSafeFallbackConfirmation(confirmedOrder);
    }
  }

  function getRawCartItemCount() {
    if (!cartState || !Array.isArray(cartState.items)) return 0;
    return cartState.items.reduce(function (sum, item) {
      const qty = Math.floor(Number(item && item.quantity));
      return sum + (Number.isFinite(qty) && qty > 0 ? qty : 0);
    }, 0);
  }

  function renderNonReadyServiceStatus() {
    if (!statusBox || !statusLabel || !statusDetail) return;
    statusBox.classList.remove("is-open");
    if (menuLoadStatus === "loading") {
      statusLabel.textContent = "Loading Live Menu…";
      statusDetail.textContent =
        "Fetching current menu and service timings from Supabase.";
    } else {
      statusLabel.textContent = "Menu Unavailable";
      statusDetail.textContent =
        "Could not load live menu from Supabase. Ordering is paused until the menu loads.";
    }
  }

  function renderMenuLoadingPanel() {
    const panel = document.createElement("div");
    panel.className = "order-panel cart-empty";
    panel.style.gridColumn = "1 / -1";
    panel.setAttribute("role", "status");
    panel.setAttribute("aria-live", "polite");

    const title = document.createElement("h3");
    title.className = "cart-empty-title";
    title.textContent = "Loading today’s live menu…";

    const desc = document.createElement("p");
    desc.textContent =
      "Checking the latest thalis, prices, availability, and Lunch/Dinner timings.";

    panel.append(title, desc);
    thaliGrid.appendChild(panel);
  }

  function renderMenuErrorPanel() {
    const panel = document.createElement("div");
    panel.className = "order-panel cart-empty";
    panel.style.gridColumn = "1 / -1";
    panel.setAttribute("role", "alert");

    const title = document.createElement("h3");
    title.className = "cart-empty-title";
    title.textContent = "Unable to load live menu";

    const desc = document.createElement("p");
    desc.textContent =
      menuLoadError ||
      "Supabase is currently unavailable. Please check your connection and try again.";

    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "btn btn-secondary btn-sm";
    retryBtn.textContent = "Retry Loading Menu";
    retryBtn.addEventListener("click", function () {
      fetchLiveMenu({ isBackground: false });
    });

    panel.append(title, desc, retryBtn);
    thaliGrid.appendChild(panel);
  }

  function renderOrderFlowWaitingPanel(rawItemCount) {
    if (!orderFlowBody) return;
    orderFlowBody.textContent = "";
    const panel = document.createElement("div");
    panel.className = "order-panel cart-empty";

    const title = document.createElement("h3");
    title.className = "cart-empty-title";
    title.textContent =
      menuLoadStatus === "loading"
        ? "Waiting for live menu…"
        : "Ordering paused until live menu loads";

    const desc = document.createElement("p");
    if (rawItemCount > 0) {
      const noun = rawItemCount === 1 ? "item" : "items";
      desc.textContent =
        "Your saved cart (" +
        rawItemCount +
        " " +
        noun +
        ") is preserved safely. Checkout will unlock once live prices and availability load from Supabase.";
    } else {
      desc.textContent =
        menuLoadStatus === "loading"
          ? "Live prices and availability are loading from Supabase."
          : "We could not verify live prices and availability right now. Please retry loading the menu above.";
    }

    panel.append(title, desc);
    if (menuLoadStatus === "error") {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-secondary btn-sm";
      retryBtn.textContent = "Retry Loading Menu";
      retryBtn.addEventListener("click", function () {
        fetchLiveMenu({ isBackground: false });
      });
      panel.appendChild(retryBtn);
    }
    orderFlowBody.appendChild(panel);
  }

  function isOrderFlowFocused() {
    if (!orderFlowBody || !document.activeElement) return false;
    const tag = document.activeElement.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
      return false;
    }
    return orderFlowBody.contains(document.activeElement);
  }

  function renderMenuSectionOnly(status) {
    renderServiceStatus(status);
    thaliGrid.textContent = "";
    liveState.thalis.forEach(function (thali) {
      thaliGrid.appendChild(buildThaliCard(thali, status));
    });
  }

  function renderAll(options) {
    if (!Store || !thaliGrid) return;
    const preserveActiveForm = Boolean(options && options.preserveActiveForm);

    if (menuLoadStatus !== "ready" || !liveState) {
      renderNonReadyServiceStatus();
      thaliGrid.textContent = "";
      if (menuLoadStatus === "loading") {
        renderMenuLoadingPanel();
      } else {
        renderMenuErrorPanel();
      }

      const rawCount = getRawCartItemCount();
      if (headerCartCount) {
        if (rawCount > 0) {
          headerCartCount.textContent = String(rawCount);
          headerCartCount.hidden = false;
        } else {
          headerCartCount.textContent = "0";
          headerCartCount.hidden = true;
        }
      }
      if (menuCartBar) {
        menuCartBar.hidden = true;
      }
      if (Cart && orderFlowBody) {
        updateStepIndicator();
        if (currentStep === "confirmation" && confirmedOrder) {
          orderFlowBody.textContent = "";
          renderConfirmationView();
        } else {
          renderOrderFlowWaitingPanel(rawCount);
        }
      }
      return;
    }

    const status = Store.getServiceStatus(liveState.schedule, new Date());
    const serviceKey =
      (status.isOpen ? "open" : "closed") + ":" + (status.activeService || "none");
    const serviceChanged =
      lastRenderedServiceKey !== "" && lastRenderedServiceKey !== serviceKey;
    lastRenderedServiceKey = serviceKey;

    renderMenuSectionOnly(status);

    if (Cart && orderFlowBody) {
      const summary = Cart.computeCartSummary(
        cartState,
        liveState,
        status,
        Store
      );
      updateCartBadges(summary);
      updateStepIndicator();

      const skipOrderFlowRerender =
        isSubmittingOrder ||
        (preserveActiveForm &&
          (currentStep === "checkout" ||
            currentStep === "summary" ||
            currentStep === "confirmation" ||
            (currentStep === "cart" && isOrderFlowFocused())) &&
          !serviceChanged);

      if (!skipOrderFlowRerender) {
        if (currentStep !== "summary") {
          removeTurnstileWidget();
        }
        orderFlowBody.textContent = "";

        if (currentStep === "confirmation") {
          renderConfirmationView();
        } else if (currentStep === "summary") {
          renderSummaryView(summary, status);
        } else if (currentStep === "checkout") {
          renderCheckoutView(summary, status);
        } else {
          renderCartView(summary, status);
        }
      } else {
        syncStaleOrderControls(summary);
      }
    }

    if (refreshWarning && orderFeedback) {
      showStaleRefreshWarning();
    } else if (!status.isOpen && orderFeedback && currentStep !== "confirmation") {
      // Keep error feedback hidden only if it wasn't triggered by a failed add
      if (orderFeedback.querySelector("a")) {
        orderFeedback.hidden = true;
        orderFeedback.textContent = "";
      }
    }
  }

  async function fetchLiveMenu(options) {
    const isBackground = Boolean(options && options.isBackground);
    const isManualRetry = Boolean(options && options.isManualRetry);
    if (isFetchingMenu) return;

    if (!MenuApi || typeof MenuApi.loadPublicMenu !== "function") {
      if (isBackground && menuLoadStatus === "ready" && liveState) {
        refreshWarning =
          "Could not verify the latest menu from Supabase. Ordering is paused until fresh data loads.";
        renderAll({ preserveActiveForm: true });
      } else {
        menuLoadStatus = "error";
        menuLoadError = "Live menu service is currently unavailable.";
        liveState = null;
        renderAll();
      }
      return;
    }

    const gen = ++menuLoadGeneration;
    isFetchingMenu = true;

    if (!isBackground || menuLoadStatus !== "ready") {
      menuLoadStatus = "loading";
      menuLoadError = "";
      refreshWarning = "";
      renderAll();
    } else if (isManualRetry && refreshWarning) {
      showStaleRefreshWarning();
    }

    let res;
    try {
      res = await MenuApi.loadPublicMenu();
    } catch (err) {
      res = {
        ok: false,
        error:
          (err && err.message) ||
          "Unable to connect to the live menu right now.",
      };
    } finally {
      if (gen === menuLoadGeneration) {
        isFetchingMenu = false;
      }
    }

    if (gen !== menuLoadGeneration) return;

    if (!res || !res.ok || !res.data) {
      if (isBackground && menuLoadStatus === "ready" && liveState) {
        refreshWarning =
          "Could not verify the latest menu from Supabase. Ordering is paused until fresh data loads.";
        renderAll({ preserveActiveForm: true });
      } else {
        menuLoadStatus = "error";
        menuLoadError =
          (res && res.error) ||
          "Unable to load the live menu from Supabase right now.";
        liveState = null;
        renderAll();
      }
      return;
    }

    lastFetchAt = Date.now();
    refreshWarning = "";
    liveState = res.data;
    menuLoadStatus = "ready";
    menuLoadError = "";

    clearStaleRefreshWarningIfShown();

    renderAll({ preserveActiveForm: isBackground });
  }

  // Initial load from live Supabase data (never from localStorage)
  fetchLiveMenu({ isBackground: false });

  // Re-evaluate active service window every 30 seconds so closing boundaries & Veg switches apply automatically
  window.setInterval(function () {
    if (menuLoadStatus === "ready" && liveState) {
      renderAll({ preserveActiveForm: true });
    }
  }, 30000);

  // Safely refresh live menu periodically without interrupting active checkout/cart input
  window.setInterval(function () {
    if (document.hidden) return;
    fetchLiveMenu({ isBackground: true });
  }, MENU_REFRESH_INTERVAL_MS);

  document.addEventListener("visibilitychange", function () {
    if (document.hidden) return;
    if (Date.now() - lastFetchAt >= VISIBILITY_REFRESH_MIN_GAP_MS) {
      fetchLiveMenu({ isBackground: true });
    }
  });

  // Sync customer cart across tabs without ever reading or modifying owner localStorage
  window.addEventListener("storage", function (event) {
    if (Cart && event.key === Cart.CART_STORAGE_KEY) {
      if (isSubmittingOrder) {
        cartChangedDuringSubmit = true;
        return;
      }
      cartState = Cart.loadCart();
      renderAll();
    }
  });

  // 3. Gentle highlight on the Order Now note when arriving from Order Now links
  const orderTriggers = document.querySelectorAll("[data-order-trigger]");
  const orderNote = document.getElementById("order-note");
  let highlightTimer = null;

  if (orderNote && orderTriggers.length > 0) {
    orderTriggers.forEach(function (trigger) {
      trigger.addEventListener("click", function () {
        if (highlightTimer) {
          window.clearTimeout(highlightTimer);
        }
        orderNote.classList.remove("is-highlighted");
        void orderNote.offsetWidth;
        orderNote.classList.add("is-highlighted");
        highlightTimer = window.setTimeout(function () {
          orderNote.classList.remove("is-highlighted");
        }, 2400);
      });
    });
  }
})();
