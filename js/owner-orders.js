(function (global) {
  "use strict";

  /* ==========================================================================
   * Champaran Kitchen — Owner Orders Dashboard UI (Phase 2E.4C-2)
   * --------------------------------------------------------------------------
   * Exposes window.ChamparanOwnerOrders:
   *   - init()
   *   - destroy()
   *   - refreshNow()
   *   - isInitialized()
   *
   * SECURITY & DESIGN GUARANTEES:
   *   - All data access goes strictly through window.ChamparanOwnerApi.
   *   - NEVER calls Supabase directly or reads idempotency/fingerprint fields.
   *   - NEVER uses innerHTML, outerHTML, insertAdjacentHTML, or window.confirm.
   *   - Renders all customer/order data via DOM APIs and textContent only.
   *   - Creates tel: links only after strict 10-digit Indian mobile validation.
   *   - NEVER accesses localStorage, sessionStorage, URLs, or console logging.
   *   - Payment status is strictly read-only.
   * ========================================================================== */

  var TIMEZONE = "Asia/Kolkata";
  var AUTO_REFRESH_MS = 30000;
  var INDIAN_MOBILE_RE = /^[6-9][0-9]{9}$/;

  var ORDER_STATUS_LABELS = Object.freeze({
    pending: "Pending",
    confirmed: "Confirmed",
    preparing: "Preparing",
    ready: "Ready",
    out_for_delivery: "Out for Delivery",
    completed: "Completed",
    cancelled: "Cancelled",
  });

  var ORDER_ACTION_LABELS = Object.freeze({
    confirmed: "Mark Confirmed",
    preparing: "Mark Preparing",
    ready: "Mark Ready",
    out_for_delivery: "Mark Out for Delivery",
    completed: "Mark Completed",
    cancelled: "Cancel Order",
  });

  var PAYMENT_PREF_LABELS = Object.freeze({
    upi: "UPI",
    cod: "Cash on Delivery (COD)",
  });

  var PAYMENT_STATUS_LABELS = Object.freeze({
    unpaid: "Unpaid",
    pending_verification: "Pending Verification",
    paid: "Paid",
    refunded: "Refunded",
  });

  var SERVICE_LABELS = Object.freeze({
    lunch: "Lunch",
    dinner: "Dinner",
  });

  var ORDER_TYPE_LABELS = Object.freeze({
    delivery: "Delivery",
    pickup: "Pickup",
  });

  var currencyFormatter = null;
  var istDateTimeFormatter = null;
  try {
    currencyFormatter = new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  } catch (_err) {
    currencyFormatter = null;
  }
  try {
    istDateTimeFormatter = new Intl.DateTimeFormat("en-IN", {
      timeZone: TIMEZONE,
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    });
  } catch (_err) {
    istDateTimeFormatter = null;
  }

  var initialized = false;
  var listenersBound = false;
  var lifecycleGen = 0;
  var requestGen = 0;
  var refreshTimer = null;

  var isLoadingOrders = false;
  var inFlightUpdateOrderId = null;
  var pendingCancelOrderId = null;
  var loadedOrders = [];
  var loadedFilterKey = null;
  var hasMore = false;
  var lastRefreshedAt = null;
  var activeFeedback = "";
  var activeError = "";
  var staleWarning = "";

  var currentStatusFilter = "active";
  var currentServiceFilter = "all";

  var statusFilterEl = null;
  var serviceFilterEl = null;
  var refreshBtnEl = null;
  var lastRefreshedEl = null;
  var ordersListEl = null;
  var ordersFeedbackEl = null;
  var ordersErrorEl = null;
  var ordersStaleEl = null;
  var ordersMoreNoteEl = null;

  function queryElements() {
    statusFilterEl = document.getElementById("orders-filter-status");
    serviceFilterEl = document.getElementById("orders-filter-service");
    refreshBtnEl = document.getElementById("btn-orders-refresh");
    lastRefreshedEl = document.getElementById("orders-last-refreshed");
    ordersListEl = document.getElementById("owner-orders-list");
    ordersFeedbackEl = document.getElementById("orders-feedback");
    ordersErrorEl = document.getElementById("orders-error-box");
    ordersStaleEl = document.getElementById("orders-stale-warning");
    ordersMoreNoteEl = document.getElementById("orders-more-note");
  }

  function getApi() {
    return global.ChamparanOwnerApi || null;
  }

  function getFilterKey(status, service) {
    return status + ":" + service;
  }

  function formatInr(amount) {
    if (typeof amount !== "number" || !Number.isFinite(amount)) {
      return "₹0.00";
    }
    if (currencyFormatter) {
      return currencyFormatter.format(amount);
    }
    return "₹" + amount.toFixed(2);
  }

  function formatIstTimestamp(value) {
    var dateObj = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(dateObj.getTime())) {
      return "Unknown time";
    }
    if (istDateTimeFormatter) {
      return istDateTimeFormatter.format(dateObj) + " IST";
    }
    return dateObj.toISOString();
  }

  function isValidMobile(mobile) {
    return typeof mobile === "string" && INDIAN_MOBILE_RE.test(mobile.trim());
  }

  function getStatusLabel(status) {
    return ORDER_STATUS_LABELS[status] || status || "Unknown";
  }

  function getActionLabel(status) {
    return ORDER_ACTION_LABELS[status] || getStatusLabel(status);
  }

  function setBannerText(el, message) {
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = "";
      return;
    }
    el.textContent = message;
    el.hidden = false;
  }

  function syncMessages() {
    setBannerText(ordersFeedbackEl, activeFeedback);
    setBannerText(ordersErrorEl, activeError);
    setBannerText(ordersStaleEl, staleWarning);
  }

  function syncHeaderMeta() {
    if (lastRefreshedEl) {
      if (lastRefreshedAt) {
        lastRefreshedEl.textContent =
          "Last refreshed: " + formatIstTimestamp(lastRefreshedAt);
      } else if (isLoadingOrders) {
        lastRefreshedEl.textContent = "Last refreshed: loading…";
      } else {
        lastRefreshedEl.textContent = "Last refreshed: not yet loaded";
      }
    }

    if (refreshBtnEl) {
      refreshBtnEl.disabled =
        !initialized || isLoadingOrders || inFlightUpdateOrderId !== null;
      refreshBtnEl.textContent = isLoadingOrders ? "Refreshing…" : "Refresh Orders";
    }

    var filtersDisabled = !initialized || inFlightUpdateOrderId !== null;
    if (statusFilterEl) {
      statusFilterEl.disabled = filtersDisabled;
    }
    if (serviceFilterEl) {
      serviceFilterEl.disabled = filtersDisabled;
    }

    if (ordersMoreNoteEl) {
      var api = getApi();
      var limitNum = api && api.MAX_ORDERS_LIMIT ? api.MAX_ORDERS_LIMIT : 50;
      if (hasMore && loadedOrders.length === limitNum) {
        ordersMoreNoteEl.textContent =
          "Showing the latest " +
          limitNum +
          " matching orders. More orders may exist.";
        ordersMoreNoteEl.hidden = false;
      } else {
        ordersMoreNoteEl.textContent = "";
        ordersMoreNoteEl.hidden = true;
      }
    }
  }

  function makeBadge(text, extraClass) {
    var badge = document.createElement("span");
    badge.className = "order-badge" + (extraClass ? " " + extraClass : "");
    badge.textContent = text;
    return badge;
  }

  function makeMetaRow(labelText, valueNodeOrText) {
    var row = document.createElement("div");
    row.className = "order-meta-row";

    var label = document.createElement("span");
    label.className = "order-meta-label";
    label.textContent = labelText;

    var val = document.createElement("span");
    val.className = "order-meta-value";
    if (typeof valueNodeOrText === "string") {
      val.textContent = valueNodeOrText;
    } else if (valueNodeOrText) {
      val.appendChild(valueNodeOrText);
    }

    row.appendChild(label);
    row.appendChild(val);
    return row;
  }

  function getAllowedNextStatuses(order) {
    var api = getApi();
    if (!api || typeof api.getAllowedNextOrderStatuses !== "function") {
      return [];
    }
    return api.getAllowedNextOrderStatuses(order.orderStatus, order.orderType);
  }

  function buildOrderCard(order) {
    var card = document.createElement("article");
    card.className = "owner-order-card";
    card.setAttribute("data-order-id", order.id);
    card.setAttribute("data-order-status", order.orderStatus);
    card.setAttribute("data-order-type", order.orderType);

    var isUpdatingThis = inFlightUpdateOrderId === order.id;
    var anyUpdateInFlight = inFlightUpdateOrderId !== null;
    if (isUpdatingThis) {
      card.classList.add("is-updating");
    }

    // Header: Reference, timestamp, badges
    var head = document.createElement("div");
    head.className = "order-card-head";

    var refWrap = document.createElement("div");
    refWrap.className = "order-ref-wrap";

    var refHeading = document.createElement("h2");
    refHeading.className = "order-ref-title";
    refHeading.textContent = order.orderReference;

    var placedEl = document.createElement("p");
    placedEl.className = "order-placed-at";
    placedEl.textContent = "Placed " + formatIstTimestamp(order.placedAt);

    refWrap.appendChild(refHeading);
    refWrap.appendChild(placedEl);

    var badges = document.createElement("div");
    badges.className = "order-badges";
    badges.appendChild(
      makeBadge(
        SERVICE_LABELS[order.serviceId] || order.serviceId,
        "order-badge-service"
      )
    );
    badges.appendChild(
      makeBadge(
        ORDER_TYPE_LABELS[order.orderType] || order.orderType,
        "order-badge-type order-badge-type-" + order.orderType
      )
    );
    badges.appendChild(
      makeBadge(
        getStatusLabel(order.orderStatus),
        "order-badge-status order-status-" + order.orderStatus
      )
    );

    head.appendChild(refWrap);
    head.appendChild(badges);
    card.appendChild(head);

    // Body grid: Customer details + Order items & totals
    var grid = document.createElement("div");
    grid.className = "order-card-grid";

    // Left: Customer details
    var customerBox = document.createElement("div");
    customerBox.className = "order-panel";

    var customerTitle = document.createElement("h3");
    customerTitle.className = "order-panel-title";
    customerTitle.textContent = "Customer";
    customerBox.appendChild(customerTitle);

    customerBox.appendChild(makeMetaRow("Name", order.customerName));

    var mobileTrimmed =
      typeof order.customerMobile === "string"
        ? order.customerMobile.trim()
        : "";
    if (isValidMobile(mobileTrimmed)) {
      var telLink = document.createElement("a");
      telLink.className = "order-tel-link";
      telLink.setAttribute("href", "tel:+91" + mobileTrimmed);
      telLink.textContent = mobileTrimmed;
      customerBox.appendChild(makeMetaRow("Mobile", telLink));
    } else {
      var mobileSpan = document.createElement("span");
      mobileSpan.textContent = mobileTrimmed || "Unavailable";
      customerBox.appendChild(makeMetaRow("Mobile", mobileSpan));
    }

    if (order.orderType === "delivery" && order.deliveryAddress) {
      customerBox.appendChild(
        makeMetaRow("Delivery address", order.deliveryAddress)
      );
    }

    if (
      typeof order.specialInstructions === "string" &&
      order.specialInstructions.trim()
    ) {
      customerBox.appendChild(
        makeMetaRow("Instructions", order.specialInstructions.trim())
      );
    }

    // Payment (strictly read-only)
    var paymentWrap = document.createElement("div");
    paymentWrap.className = "order-payment-box";

    var prefText =
      PAYMENT_PREF_LABELS[order.paymentPreference] || order.paymentPreference;
    var payStatusText =
      PAYMENT_STATUS_LABELS[order.paymentStatus] || order.paymentStatus;
    var payBadge = makeBadge(
      payStatusText,
      "order-badge-payment order-payment-" + order.paymentStatus
    );

    paymentWrap.appendChild(makeMetaRow("Payment preference", prefText));
    paymentWrap.appendChild(makeMetaRow("Payment status", payBadge));

    var payNote = document.createElement("p");
    payNote.className = "order-payment-note";
    payNote.textContent = "Payment status is read-only.";
    paymentWrap.appendChild(payNote);

    customerBox.appendChild(paymentWrap);

    // Right: Items snapshot & totals
    var itemsBox = document.createElement("div");
    itemsBox.className = "order-panel";

    var itemsTitle = document.createElement("h3");
    itemsTitle.className = "order-panel-title";
    itemsTitle.textContent = "Items";
    itemsBox.appendChild(itemsTitle);

    var itemList = document.createElement("ul");
    itemList.className = "order-items-list";

    (Array.isArray(order.items) ? order.items : []).forEach(function (item) {
      var li = document.createElement("li");
      li.className = "order-item-row";

      var info = document.createElement("div");
      info.className = "order-item-info";

      var nameEl = document.createElement("span");
      nameEl.className = "order-item-name";
      nameEl.textContent = item.quantity + " × " + item.thaliName;
      info.appendChild(nameEl);

      var unitEl = document.createElement("span");
      unitEl.className = "order-item-unit";
      unitEl.textContent = formatInr(item.unitPriceInr) + " each";
      info.appendChild(unitEl);

      var lineTotalEl = document.createElement("span");
      lineTotalEl.className = "order-item-total";
      lineTotalEl.textContent = formatInr(item.lineTotalInr);

      li.appendChild(info);
      li.appendChild(lineTotalEl);
      itemList.appendChild(li);
    });

    itemsBox.appendChild(itemList);

    var totals = document.createElement("div");
    totals.className = "order-totals";

    var subRow = document.createElement("div");
    subRow.className = "order-total-row";
    var subLbl = document.createElement("span");
    subLbl.textContent = "Subtotal";
    var subVal = document.createElement("span");
    subVal.textContent = formatInr(order.subtotalInr);
    subRow.appendChild(subLbl);
    subRow.appendChild(subVal);

    var delRow = document.createElement("div");
    delRow.className = "order-total-row";
    var delLbl = document.createElement("span");
    delLbl.textContent = "Delivery charge";
    var delVal = document.createElement("span");
    delVal.textContent = formatInr(order.deliveryChargeInr);
    delRow.appendChild(delLbl);
    delRow.appendChild(delVal);

    var grandRow = document.createElement("div");
    grandRow.className = "order-total-row order-total-grand";
    var grandLbl = document.createElement("span");
    grandLbl.textContent = "Total";
    var grandVal = document.createElement("span");
    grandVal.textContent = formatInr(order.totalInr);
    grandRow.appendChild(grandLbl);
    grandRow.appendChild(grandVal);

    totals.appendChild(subRow);
    totals.appendChild(delRow);
    totals.appendChild(grandRow);
    itemsBox.appendChild(totals);

    grid.appendChild(customerBox);
    grid.appendChild(itemsBox);
    card.appendChild(grid);

    // Footer: Order status lifecycle actions
    var actionsBar = document.createElement("div");
    actionsBar.className = "order-card-actions";

    var allowed = getAllowedNextStatuses(order);
    var isTerminal = allowed.length === 0;

    if (isTerminal) {
      var termNote = document.createElement("p");
      termNote.className = "order-terminal-note";
      termNote.textContent =
        order.orderStatus === "completed"
          ? "Order completed. No further status changes allowed."
          : "Order cancelled. No further status changes allowed.";
      actionsBar.appendChild(termNote);
    } else if (pendingCancelOrderId === order.id) {
      // Inline two-step cancellation confirmation (never window.confirm)
      var confirmBox = document.createElement("div");
      confirmBox.className = "order-cancel-confirm";
      confirmBox.setAttribute("role", "group");
      confirmBox.setAttribute(
        "aria-label",
        "Confirm cancellation for " + order.orderReference
      );

      var prompt = document.createElement("p");
      prompt.className = "order-cancel-prompt";
      prompt.textContent =
        "Cancel order " + order.orderReference + "? This cannot be undone.";

      var confirmBtns = document.createElement("div");
      confirmBtns.className = "order-cancel-buttons";

      var confirmCancelBtn = document.createElement("button");
      confirmCancelBtn.type = "button";
      confirmCancelBtn.className = "btn btn-sm order-btn-danger";
      confirmCancelBtn.setAttribute("data-action", "confirm-cancel");
      confirmCancelBtn.setAttribute("data-order-id", order.id);
      confirmCancelBtn.disabled = anyUpdateInFlight;
      confirmCancelBtn.textContent = isUpdatingThis
        ? "Cancelling…"
        : "Confirm Cancel";
      confirmCancelBtn.addEventListener("click", function () {
        performStatusUpdate(order, "cancelled");
      });

      var keepBtn = document.createElement("button");
      keepBtn.type = "button";
      keepBtn.className = "btn btn-secondary btn-sm";
      keepBtn.setAttribute("data-action", "keep-order");
      keepBtn.setAttribute("data-order-id", order.id);
      keepBtn.disabled = anyUpdateInFlight;
      keepBtn.textContent = "Keep Order";
      keepBtn.addEventListener("click", function () {
        if (inFlightUpdateOrderId !== null) return;
        pendingCancelOrderId = null;
        renderOrders();
      });

      confirmBtns.appendChild(confirmCancelBtn);
      confirmBtns.appendChild(keepBtn);
      confirmBox.appendChild(prompt);
      confirmBox.appendChild(confirmBtns);
      actionsBar.appendChild(confirmBox);
    } else {
      var btnGroup = document.createElement("div");
      btnGroup.className = "order-action-buttons";

      allowed.forEach(function (nextStatus) {
        if (nextStatus === "cancelled") return;
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-primary btn-sm";
        btn.setAttribute("data-action", "advance");
        btn.setAttribute("data-next-status", nextStatus);
        btn.setAttribute("data-order-id", order.id);
        btn.disabled = anyUpdateInFlight;
        btn.textContent = isUpdatingThis
          ? "Updating…"
          : getActionLabel(nextStatus);
        btn.addEventListener("click", function () {
          performStatusUpdate(order, nextStatus);
        });
        btnGroup.appendChild(btn);
      });

      if (allowed.indexOf("cancelled") !== -1) {
        var cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "btn btn-secondary btn-sm order-btn-cancel";
        cancelBtn.setAttribute("data-action", "request-cancel");
        cancelBtn.setAttribute("data-order-id", order.id);
        cancelBtn.disabled = anyUpdateInFlight;
        cancelBtn.textContent = "Cancel Order";
        cancelBtn.addEventListener("click", function () {
          if (inFlightUpdateOrderId !== null) return;
          pendingCancelOrderId = order.id;
          renderOrders();
        });
        btnGroup.appendChild(cancelBtn);
      }

      actionsBar.appendChild(btnGroup);
    }

    card.appendChild(actionsBar);
    return card;
  }

  function renderPlaceholder(message, isError) {
    if (!ordersListEl) return;
    ordersListEl.textContent = "";
    var p = document.createElement("p");
    p.className = isError
      ? "orders-state-message orders-state-error"
      : "orders-state-message";
    p.textContent = message;
    ordersListEl.appendChild(p);
  }

  function getEmptyMessage() {
    if (currentStatusFilter === "active" && currentServiceFilter === "all") {
      return "No active orders right now.";
    }
    var parts = [];
    if (currentStatusFilter !== "all") {
      parts.push(currentStatusFilter);
    }
    if (currentServiceFilter !== "all") {
      parts.push(currentServiceFilter);
    }
    return "No " + parts.join(" ") + " orders found.";
  }

  function renderOrders() {
    syncMessages();
    syncHeaderMeta();

    if (!ordersListEl) return;
    var currentKey = getFilterKey(currentStatusFilter, currentServiceFilter);

    if (isLoadingOrders && loadedFilterKey !== currentKey) {
      renderPlaceholder("Loading orders from Supabase…", false);
      return;
    }

    if (loadedFilterKey !== currentKey) {
      if (activeError) {
        renderPlaceholder("Unable to load orders for the selected filters.", true);
      } else {
        renderPlaceholder("Loading orders from Supabase…", false);
      }
      return;
    }

    if (loadedOrders.length === 0) {
      renderPlaceholder(getEmptyMessage(), false);
      return;
    }

    ordersListEl.textContent = "";
    loadedOrders.forEach(function (order) {
      ordersListEl.appendChild(buildOrderCard(order));
    });
  }

  async function fetchOrders(options) {
    var opts = options || {};
    var isBackground = Boolean(opts.background);
    var preserveFeedback = Boolean(opts.preserveFeedback);
    if (!initialized) return;

    // Never overlap requests or refresh during an in-flight status update
    if (isBackground && (isLoadingOrders || inFlightUpdateOrderId !== null)) {
      return;
    }
    if (inFlightUpdateOrderId !== null && !opts.allowAfterUpdate) {
      return;
    }

    var api = getApi();
    var targetStatus = currentStatusFilter;
    var targetService = currentServiceFilter;
    var targetKey = getFilterKey(targetStatus, targetService);

    if (!api || typeof api.loadOrders !== "function") {
      isLoadingOrders = false;
      hasMore = false;
      if (loadedFilterKey === targetKey && loadedOrders.length > 0) {
        staleWarning =
          "Could not refresh orders — showing last loaded data. Supabase owner API is unavailable.";
      } else {
        activeError = "Supabase owner API (ChamparanOwnerApi) is unavailable.";
        loadedOrders = [];
        loadedFilterKey = null;
      }
      renderOrders();
      return;
    }

    var gen = lifecycleGen;
    var reqId = ++requestGen;
    isLoadingOrders = true;
    if (!preserveFeedback && !isBackground) {
      activeFeedback = "";
    }
    if (!isBackground) {
      activeError = "";
    }
    syncHeaderMeta();
    if (loadedFilterKey !== targetKey) {
      renderOrders();
    }

    var res;
    try {
      res = await api.loadOrders({
        status: targetStatus,
        service: targetService,
        limit: api.MAX_ORDERS_LIMIT || 50,
      });
    } catch (err) {
      res = {
        ok: false,
        code: "network_error",
        error: (err && err.message) || "Failed to load orders from Supabase.",
      };
    }

    if (gen !== lifecycleGen || reqId !== requestGen) {
      return;
    }

    isLoadingOrders = false;

    if (!res || !res.ok) {
      var errMsg =
        (res && res.error) || "Failed to load orders from Supabase.";
      if (loadedFilterKey === targetKey && loadedOrders.length > 0) {
        // Preserve last good loaded data and warn honestly
        var whenText = lastRefreshedAt
          ? " from " + formatIstTimestamp(lastRefreshedAt)
          : "";
        staleWarning =
          "Could not refresh orders" +
          whenText +
          " — showing last loaded data. " +
          errMsg;
        if (!preserveFeedback) {
          activeError = "";
        }
      } else {
        loadedOrders = [];
        loadedFilterKey = null;
        hasMore = false;
        staleWarning = "";
        activeError = errMsg;
      }
      renderOrders();
      return;
    }

    loadedOrders = Array.isArray(res.orders) ? res.orders.slice() : [];
    loadedFilterKey = targetKey;
    hasMore = Boolean(res.hasMore);
    lastRefreshedAt = new Date();
    activeError = "";
    staleWarning = "";

    // Clear pending inline cancellation if the order is no longer visible or cancellable
    if (pendingCancelOrderId) {
      var stillCancellable = false;
      for (var i = 0; i < loadedOrders.length; i += 1) {
        var o = loadedOrders[i];
        if (o.id === pendingCancelOrderId) {
          stillCancellable =
            getAllowedNextStatuses(o).indexOf("cancelled") !== -1;
          break;
        }
      }
      if (!stillCancellable) {
        pendingCancelOrderId = null;
      }
    }

    renderOrders();
  }

  async function performStatusUpdate(order, nextStatus) {
    if (!initialized || !order || inFlightUpdateOrderId !== null) return;
    var api = getApi();
    if (!api || typeof api.updateOrderStatus !== "function") {
      activeError = "Order status updates are currently unavailable.";
      activeFeedback = "";
      renderOrders();
      return;
    }

    var expectedStatus = order.orderStatus;
    var allowed = getAllowedNextStatuses(order);
    if (allowed.indexOf(nextStatus) === -1) {
      activeError =
        "Invalid status transition: " +
        getStatusLabel(expectedStatus) +
        " to " +
        getStatusLabel(nextStatus) +
        ".";
      activeFeedback = "";
      renderOrders();
      return;
    }

    var gen = lifecycleGen;
    requestGen += 1;
    isLoadingOrders = false;
    inFlightUpdateOrderId = order.id;
    activeFeedback = "";
    activeError = "";
    staleWarning = "";
    renderOrders();

    var res;
    try {
      res = await api.updateOrderStatus(
        order.id,
        expectedStatus,
        nextStatus,
        order.orderType
      );
    } catch (err) {
      res = {
        ok: false,
        code: "network_error",
        error: (err && err.message) || "Failed to update order status.",
      };
    }

    if (gen !== lifecycleGen) {
      return;
    }

    inFlightUpdateOrderId = null;

    if (!res || !res.ok || !res.order) {
      pendingCancelOrderId = null;
      if (res && res.code === "stale_state") {
        activeError =
          res.error ||
          "This order was already updated or is no longer available. Please refresh orders and try again.";
      } else {
        activeError =
          (res && res.error) || "Failed to update order status.";
      }
      // Never auto-retry status updates and never optimistically mutate status
      renderOrders();
      return;
    }

    pendingCancelOrderId = null;
    activeFeedback =
      "Order " +
      res.order.orderReference +
      " updated to " +
      getStatusLabel(res.order.orderStatus) +
      ".";
    activeError = "";
    syncMessages();

    // Refresh authoritative orders after confirmed success
    await fetchOrders({
      background: false,
      preserveFeedback: true,
      allowAfterUpdate: true,
    });
  }

  function handleStatusFilterChange() {
    if (!initialized || !statusFilterEl) return;
    if (inFlightUpdateOrderId !== null) {
      statusFilterEl.value = currentStatusFilter;
      return;
    }
    var val = statusFilterEl.value;
    if (
      val !== "active" &&
      val !== "all" &&
      val !== "completed" &&
      val !== "cancelled"
    ) {
      return;
    }
    currentStatusFilter = val;
    pendingCancelOrderId = null;
    staleWarning = "";
    activeError = "";
    fetchOrders({ background: false });
  }

  function handleServiceFilterChange() {
    if (!initialized || !serviceFilterEl) return;
    if (inFlightUpdateOrderId !== null) {
      serviceFilterEl.value = currentServiceFilter;
      return;
    }
    var val = serviceFilterEl.value;
    if (val !== "all" && val !== "lunch" && val !== "dinner") {
      return;
    }
    currentServiceFilter = val;
    pendingCancelOrderId = null;
    staleWarning = "";
    activeError = "";
    fetchOrders({ background: false });
  }

  function handleRefreshClick() {
    if (!initialized || isLoadingOrders || inFlightUpdateOrderId !== null) {
      return;
    }
    fetchOrders({ background: false });
  }

  function handleAutoRefreshTick() {
    if (!initialized) return;
    if (
      global.document &&
      global.document.visibilityState === "hidden"
    ) {
      return;
    }
    if (isLoadingOrders || inFlightUpdateOrderId !== null) {
      return;
    }
    fetchOrders({ background: true });
  }

  function handleVisibilityChange() {
    // Visibility transitions are checked on the 30-second refresh tick;
    // listener kept bound for lifecycle completeness and cleanup verification.
  }

  function bindListeners() {
    if (listenersBound) return;
    listenersBound = true;
    if (statusFilterEl) {
      statusFilterEl.addEventListener("change", handleStatusFilterChange);
    }
    if (serviceFilterEl) {
      serviceFilterEl.addEventListener("change", handleServiceFilterChange);
    }
    if (refreshBtnEl) {
      refreshBtnEl.addEventListener("click", handleRefreshClick);
    }
    if (global.document && typeof global.document.addEventListener === "function") {
      global.document.addEventListener(
        "visibilitychange",
        handleVisibilityChange
      );
    }
  }

  function unbindListeners() {
    if (!listenersBound) return;
    listenersBound = false;
    if (statusFilterEl) {
      statusFilterEl.removeEventListener("change", handleStatusFilterChange);
    }
    if (serviceFilterEl) {
      serviceFilterEl.removeEventListener("change", handleServiceFilterChange);
    }
    if (refreshBtnEl) {
      refreshBtnEl.removeEventListener("click", handleRefreshClick);
    }
    if (
      global.document &&
      typeof global.document.removeEventListener === "function"
    ) {
      global.document.removeEventListener(
        "visibilitychange",
        handleVisibilityChange
      );
    }
  }

  function init() {
    lifecycleGen += 1;
    requestGen += 1;
    queryElements();

    initialized = true;
    isLoadingOrders = false;
    inFlightUpdateOrderId = null;
    pendingCancelOrderId = null;
    loadedOrders = [];
    loadedFilterKey = null;
    hasMore = false;
    lastRefreshedAt = null;
    activeFeedback = "";
    activeError = "";
    staleWarning = "";

    currentStatusFilter = "active";
    currentServiceFilter = "all";
    if (statusFilterEl) statusFilterEl.value = "active";
    if (serviceFilterEl) serviceFilterEl.value = "all";

    bindListeners();

    if (refreshTimer !== null) {
      global.clearInterval(refreshTimer);
      refreshTimer = null;
    }
    refreshTimer = global.setInterval(handleAutoRefreshTick, AUTO_REFRESH_MS);

    renderOrders();
    return fetchOrders({ background: false });
  }

  function destroy() {
    lifecycleGen += 1;
    requestGen += 1;
    initialized = false;
    isLoadingOrders = false;
    inFlightUpdateOrderId = null;
    pendingCancelOrderId = null;
    loadedOrders = [];
    loadedFilterKey = null;
    hasMore = false;
    lastRefreshedAt = null;
    activeFeedback = "";
    activeError = "";
    staleWarning = "";

    if (refreshTimer !== null) {
      global.clearInterval(refreshTimer);
      refreshTimer = null;
    }
    unbindListeners();

    syncMessages();
    syncHeaderMeta();
    if (ordersListEl) {
      ordersListEl.textContent = "";
    }
  }

  function refreshNow() {
    if (!initialized || isLoadingOrders || inFlightUpdateOrderId !== null) {
      return Promise.resolve();
    }
    return fetchOrders({ background: false });
  }

  global.ChamparanOwnerOrders = {
    AUTO_REFRESH_MS: AUTO_REFRESH_MS,
    init: init,
    destroy: destroy,
    refreshNow: refreshNow,
    isInitialized: function () {
      return initialized;
    },
  };
})(window);
