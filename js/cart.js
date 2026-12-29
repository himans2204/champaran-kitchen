(function (global) {
  "use strict";

  /* ========================================================================
     Champaran Kitchen — Customer Cart & Checkout Logic (Prototype)
     ------------------------------------------------------------------------
     Stores ONLY cart item references ({ thaliId, quantity }) and active
     service under a separate localStorage key so it never overwrites or
     duplicates owner menu/schedule data (`champaran_kitchen_state_v1`).
     ======================================================================== */

  const CART_STORAGE_KEY = "champaran_kitchen_cart_v1";
  const CART_LOCK_NAME = "champaran_kitchen_cart_lock";
  const DELIVERY_CHARGE = 0; // Business rule: Delivery is always free (₹0)
  const MIN_QTY = 1;
  const MAX_QTY = 25;
  const MIN_NAME_LENGTH = 2;
  const MAX_NAME_LENGTH = 120;
  const MIN_ADDRESS_LENGTH = 10;
  const MAX_ADDRESS_LENGTH = 500;
  const MAX_INSTRUCTIONS_LENGTH = 500;
  const MAX_ITEM_ENTRIES = 10;

  function createEmptyCart() {
    return {
      service: null, // "lunch" | "dinner" | null
      items: [], // [{ thaliId: string, quantity: number }]
    };
  }

  function clampQuantity(qty) {
    const num = Math.floor(Number(qty));
    if (!Number.isFinite(num) || num < MIN_QTY) return MIN_QTY;
    if (num > MAX_QTY) return MAX_QTY;
    return num;
  }

  function loadCart() {
    try {
      const raw = global.localStorage.getItem(CART_STORAGE_KEY);
      if (!raw) return createEmptyCart();
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return createEmptyCart();
      const service =
        parsed.service === "lunch" || parsed.service === "dinner"
          ? parsed.service
          : null;
      const items = Array.isArray(parsed.items)
        ? parsed.items
            .filter(function (item) {
              return (
                item &&
                typeof item.thaliId === "string" &&
                item.thaliId.trim() &&
                Number.isFinite(Number(item.quantity)) &&
                Number(item.quantity) >= MIN_QTY
              );
            })
            .map(function (item) {
              return {
                thaliId: item.thaliId.trim(),
                quantity: clampQuantity(item.quantity),
              };
            })
        : [];
      return { service: service, items: items };
    } catch (_err) {
      return createEmptyCart();
    }
  }

  function saveCart(cart) {
    try {
      global.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(cart));
    } catch (_err) {
      // Ignore storage errors safely in restricted contexts
    }
    return cart;
  }

  function clearCart() {
    const empty = createEmptyCart();
    try {
      global.localStorage.removeItem(CART_STORAGE_KEY);
    } catch (_err) {
      // Ignore
    }
    return empty;
  }

  function hasWebLocks() {
    return Boolean(
      global.navigator &&
        global.navigator.locks &&
        typeof global.navigator.locks.request === "function"
    );
  }

  function serializeCartSnapshot(cart) {
    if (!cart || !Array.isArray(cart.items)) {
      return JSON.stringify({ service: null, items: [] });
    }
    const items = cart.items
      .map(function (item) {
        return {
          thaliId: item && typeof item.thaliId === "string" ? item.thaliId : "",
          quantity: item ? Number(item.quantity) : 0,
        };
      })
      .sort(function (a, b) {
        return a.thaliId < b.thaliId ? -1 : a.thaliId > b.thaliId ? 1 : 0;
      });
    return JSON.stringify({
      service:
        cart.service === "lunch" || cart.service === "dinner"
          ? cart.service
          : null,
      items: items,
    });
  }

  const WEB_LOCKS_UNAVAILABLE_ERROR =
    "This browser does not support safe cart updates across tabs. Please use a modern version of Chrome, Edge, Safari, or Firefox.";
  const CART_LOCK_ERROR =
    "Could not safely update your cart right now. Your existing cart was preserved — please try again.";

  function safeLoadCart() {
    try {
      return loadCart();
    } catch (_err) {
      return createEmptyCart();
    }
  }

  function mapCartLockError(err) {
    const name = err && typeof err.name === "string" ? err.name : "";
    if (name === "AbortError") {
      return "Your cart update was interrupted. Your existing cart was preserved — please try again.";
    }
    if (name === "SecurityError") {
      return "Browser security settings blocked safe cart locking. Your existing cart was preserved — please try a standard browser tab.";
    }
    return CART_LOCK_ERROR;
  }

  async function runExclusiveCartLock(fn) {
    if (!hasWebLocks()) {
      return {
        ok: false,
        locked: false,
        code: "no_web_locks",
        error: WEB_LOCKS_UNAVAILABLE_ERROR,
        cart: safeLoadCart(),
      };
    }
    try {
      const value = await global.navigator.locks.request(
        CART_LOCK_NAME,
        { mode: "exclusive" },
        function () {
          return fn();
        }
      );
      return Object.assign({ locked: true }, value);
    } catch (err) {
      return {
        ok: false,
        locked: false,
        code: "lock_error",
        error: mapCartLockError(err),
        cart: safeLoadCart(),
      };
    }
  }

  async function addItemLocked(thali, quantity, status, Store) {
    return runExclusiveCartLock(function () {
      const current = loadCart();
      return addItem(current, thali, quantity, status, Store);
    });
  }

  async function updateItemQuantityLocked(thaliId, nextQuantity) {
    return runExclusiveCartLock(function () {
      const current = loadCart();
      const updated = updateItemQuantity(current, thaliId, nextQuantity);
      return { ok: true, cart: updated };
    });
  }

  async function removeItemLocked(thaliId) {
    return runExclusiveCartLock(function () {
      const current = loadCart();
      const updated = removeItem(current, thaliId);
      return { ok: true, cart: updated };
    });
  }

  async function clearCartIfMatchesLocked(expectedSnapshot) {
    if (!hasWebLocks()) {
      // Do NOT perform an unsafe non-atomic compare-then-delete across tabs.
      return {
        cleared: false,
        reason: "no_web_locks",
        locked: false,
        cart: safeLoadCart(),
      };
    }
    try {
      return await global.navigator.locks.request(
        CART_LOCK_NAME,
        { mode: "exclusive" },
        function () {
          const current = loadCart();
          if (serializeCartSnapshot(current) === expectedSnapshot) {
            return {
              cleared: true,
              reason: "cleared",
              locked: true,
              cart: clearCart(),
            };
          }
          return {
            cleared: false,
            reason: "changed",
            locked: true,
            cart: current,
          };
        }
      );
    } catch (err) {
      return {
        cleared: false,
        reason: "lock_error",
        locked: false,
        error: mapCartLockError(err),
        cart: safeLoadCart(),
      };
    }
  }

  function canAddThali(thali, status, Store) {
    if (!thali || !status || !status.isOpen) {
      return { ok: false, reason: "Ordering is currently closed." };
    }
    const avail = Store.getThaliAvailability(thali, status.activeService);
    if (avail === "sold_out") {
      return { ok: false, reason: thali.name + " is sold out for " + status.activeLabel + "." };
    }
    if (thali.price === null || thali.price === undefined || !Number.isFinite(Number(thali.price))) {
      return { ok: false, reason: thali.name + " price has not been set yet." };
    }
    return { ok: true, reason: null };
  }

  function addItem(cart, thali, quantity, status, Store) {
    const check = canAddThali(thali, status, Store);
    if (!check.ok) {
      return { ok: false, cart: cart, error: check.reason };
    }

    const addQty = clampQuantity(quantity);
    let nextItems = cart.items.map(function (item) {
      return { thaliId: item.thaliId, quantity: item.quantity };
    });
    let nextService = cart.service;
    let serviceReset = false;

    // Never mix Lunch items with Dinner orders
    if (nextService && nextService !== status.activeService && nextItems.length > 0) {
      nextItems = [];
      serviceReset = true;
    }
    nextService = status.activeService;

    const existing = nextItems.find(function (item) {
      return item.thaliId === thali.id;
    });
    if (existing) {
      existing.quantity = clampQuantity(existing.quantity + addQty);
    } else {
      nextItems.push({ thaliId: thali.id, quantity: addQty });
    }

    const updated = { service: nextService, items: nextItems };
    saveCart(updated);
    return { ok: true, cart: updated, serviceReset: serviceReset };
  }

  function updateItemQuantity(cart, thaliId, nextQuantity) {
    const parsedQty = Math.floor(Number(nextQuantity));
    let nextItems;
    if (!Number.isFinite(parsedQty) || parsedQty < MIN_QTY) {
      nextItems = cart.items.filter(function (item) {
        return item.thaliId !== thaliId;
      });
    } else {
      const clamped = Math.min(parsedQty, MAX_QTY);
      nextItems = cart.items.map(function (item) {
        if (item.thaliId === thaliId) {
          return { thaliId: item.thaliId, quantity: clamped };
        }
        return item;
      });
    }
    const updated = {
      service: nextItems.length > 0 ? cart.service : null,
      items: nextItems,
    };
    saveCart(updated);
    return updated;
  }

  function removeItem(cart, thaliId) {
    const nextItems = cart.items.filter(function (item) {
      return item.thaliId !== thaliId;
    });
    const updated = {
      service: nextItems.length > 0 ? cart.service : null,
      items: nextItems,
    };
    saveCart(updated);
    return updated;
  }

  function computeCartSummary(cart, state, status, Store) {
    const lines = [];
    let subtotal = 0;
    let itemCount = 0;
    const blockingIssues = [];

    if (!status.isOpen && cart.items.length > 0) {
      blockingIssues.push(
        "Ordering is currently closed. Checkout is unavailable right now."
      );
    }

    if (
      status.isOpen &&
      cart.service &&
      cart.service !== status.activeService &&
      cart.items.length > 0
    ) {
      blockingIssues.push(
        "Your cart was started during " +
          (cart.service === "lunch" ? "Lunch" : "Dinner") +
          ". Please remove old items before placing a " +
          status.activeLabel +
          " order."
      );
    }

    cart.items.forEach(function (entry) {
      const thali = state.thalis.find(function (t) {
        return t.id === entry.thaliId;
      });
      if (!thali) {
        blockingIssues.push("One item in your cart is no longer on the menu.");
        return;
      }

      const qty = clampQuantity(entry.quantity);
      const avail = Store.getThaliAvailability(thali, status.activeService);
      const hasPrice =
        thali.price !== null &&
        thali.price !== undefined &&
        Number.isFinite(Number(thali.price)) &&
        Number(thali.price) >= 0;
      const unitPrice = hasPrice ? Number(thali.price) : 0;
      const lineTotal = Math.max(0, Math.round(unitPrice * qty * 100) / 100);

      let issue = null;
      if (status.isOpen && avail === "sold_out") {
        issue = "Sold out for " + status.activeLabel + " — please remove.";
        blockingIssues.push(thali.name + " is sold out for " + status.activeLabel + ".");
      } else if (!hasPrice) {
        issue = "Price not set — please remove.";
        blockingIssues.push(thali.name + " has no price configured.");
      }

      subtotal += lineTotal;
      itemCount += qty;

      lines.push({
        thaliId: thali.id,
        category: thali.category,
        name: thali.name,
        quantity: qty,
        hasPrice: hasPrice,
        unitPrice: unitPrice,
        lineTotal: lineTotal,
        availability: avail,
        issue: issue,
      });
    });

    subtotal = Math.max(0, Math.round(subtotal * 100) / 100);
    const deliveryCharge = DELIVERY_CHARGE;
    const total = Math.max(0, Math.round((subtotal + deliveryCharge) * 100) / 100);

    const canCheckout =
      lines.length > 0 && status.isOpen && blockingIssues.length === 0;

    return {
      service: cart.service,
      lines: lines,
      itemCount: itemCount,
      subtotal: subtotal,
      deliveryCharge: deliveryCharge,
      total: total,
      blockingIssues: blockingIssues,
      canCheckout: canCheckout,
    };
  }

  /**
   * Normalizes and validates an Indian mobile number.
   * Accepts 10 digits starting with 6–9, optionally prefixed with +91, 91, or 0,
   * and ignores spaces or hyphens.
   */
  function normalizeIndianMobile(raw) {
    if (typeof raw !== "string") return "";
    let digits = raw.replace(/[\s\-()]/g, "");
    if (digits.startsWith("+91")) {
      digits = digits.slice(3);
    } else if (digits.length === 12 && digits.startsWith("91")) {
      digits = digits.slice(2);
    } else if (digits.length === 11 && digits.startsWith("0")) {
      digits = digits.slice(1);
    }
    return digits;
  }

  function isValidIndianMobile(raw) {
    const normalized = normalizeIndianMobile(raw);
    return /^[6-9]\d{9}$/.test(normalized);
  }

  function validateCheckoutForm(form) {
    const errors = {};
    const name = typeof form.name === "string" ? form.name.trim() : "";
    const mobileRaw = typeof form.mobile === "string" ? form.mobile.trim() : "";
    const orderTypeRaw =
      typeof form.orderType === "string" ? form.orderType.trim() : "";
    const orderType =
      orderTypeRaw === "delivery" || orderTypeRaw === "pickup"
        ? orderTypeRaw
        : "";
    const address = typeof form.address === "string" ? form.address.trim() : "";
    const instructions =
      typeof form.instructions === "string" ? form.instructions.trim() : "";
    const paymentPreference =
      form.paymentPreference === "upi" || form.paymentPreference === "cod"
        ? form.paymentPreference
        : "";

    const codePointLength = (value) => Array.from(value).length;

    if (!name) {
      errors.name = "Please enter your full name.";
    } else if (codePointLength(name) < MIN_NAME_LENGTH) {
      errors.name = "Name must be at least 2 characters.";
    } else if (codePointLength(name) > MAX_NAME_LENGTH) {
      errors.name = "Name must be 120 characters or fewer.";
    }

    if (!mobileRaw) {
      errors.mobile = "Please enter your mobile number.";
    } else if (!isValidIndianMobile(mobileRaw)) {
      errors.mobile =
        "Please enter a valid 10-digit Indian mobile number (starting with 6–9, optionally prefixed with +91).";
    }

    if (!orderType) {
      errors.orderType = "Please choose Delivery or Pickup.";
    }

    if (orderType === "delivery") {
      if (!address) {
        errors.address = "Please enter your full delivery address.";
      } else if (codePointLength(address) < MIN_ADDRESS_LENGTH) {
        errors.address =
          "Please provide a complete address (building/flat, street, area, landmark).";
      } else if (codePointLength(address) > MAX_ADDRESS_LENGTH) {
        errors.address = "Delivery address must be 500 characters or fewer.";
      }
    }

    if (codePointLength(instructions) > MAX_INSTRUCTIONS_LENGTH) {
      errors.instructions =
        "Special instructions must be 500 characters or fewer.";
    }

    if (!paymentPreference) {
      errors.paymentPreference = "Please select UPI or Cash on Delivery.";
    }

    return {
      valid: Object.keys(errors).length === 0,
      errors: errors,
      cleaned: {
        name: name,
        mobile: normalizeIndianMobile(mobileRaw),
        orderType: orderType,
        address: orderType === "delivery" ? address : "",
        instructions: instructions,
        paymentPreference: paymentPreference,
      },
    };
  }

  function generateDemoOrderRef(nowInfo) {
    const datePart =
      nowInfo && nowInfo.date
        ? nowInfo.date.replace(/-/g, "")
        : new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let suffix = "";
    for (let i = 0; i < 6; i++) {
      suffix += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return "CK-DEMO-" + datePart + "-" + suffix;
  }

  global.ChamparanCart = {
    CART_STORAGE_KEY: CART_STORAGE_KEY,
    CART_LOCK_NAME: CART_LOCK_NAME,
    DELIVERY_CHARGE: DELIVERY_CHARGE,
    MIN_QTY: MIN_QTY,
    MAX_QTY: MAX_QTY,
    MIN_NAME_LENGTH: MIN_NAME_LENGTH,
    MAX_NAME_LENGTH: MAX_NAME_LENGTH,
    MIN_ADDRESS_LENGTH: MIN_ADDRESS_LENGTH,
    MAX_ADDRESS_LENGTH: MAX_ADDRESS_LENGTH,
    MAX_INSTRUCTIONS_LENGTH: MAX_INSTRUCTIONS_LENGTH,
    MAX_ITEM_ENTRIES: MAX_ITEM_ENTRIES,
    createEmptyCart: createEmptyCart,
    clampQuantity: clampQuantity,
    loadCart: loadCart,
    saveCart: saveCart,
    clearCart: clearCart,
    hasWebLocks: hasWebLocks,
    serializeCartSnapshot: serializeCartSnapshot,
    addItemLocked: addItemLocked,
    updateItemQuantityLocked: updateItemQuantityLocked,
    removeItemLocked: removeItemLocked,
    clearCartIfMatchesLocked: clearCartIfMatchesLocked,
    canAddThali: canAddThali,
    addItem: addItem,
    updateItemQuantity: updateItemQuantity,
    removeItem: removeItem,
    computeCartSummary: computeCartSummary,
    normalizeIndianMobile: normalizeIndianMobile,
    isValidIndianMobile: isValidIndianMobile,
    validateCheckoutForm: validateCheckoutForm,
    generateDemoOrderRef: generateDemoOrderRef,
  };
})(window);
